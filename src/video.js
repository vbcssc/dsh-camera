/**
 * 录一小段视频：把「选好的摄像头」变成一段已编码的 MP4。
 *
 * 与拍照（capture.js）的分工：拍照是「看现在的样子」，录像记录的是**运动**——
 * 舵机转没转、指示灯在闪还是在常亮、板子上哪颗灯亮。所以这里不丢启动画面，
 * 而是直接录固定时长。
 *
 * 时长上限 10 秒是产品约束而不是调参项：更长的片段会拖垮附件、磁盘与后续分析，
 * 而模型看 10 秒足够判断动作。上限在 schema 与执行两处都查。
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TIMEOUT_MS, runFfmpeg, trimStderr } from './ffmpeg.js';

/** 单段录像的时长上限（秒）。 */
export const MAX_VIDEO_SECONDS = 10;

/**
 * 往采集端补的实时缓冲。
 *
 * 实测：4K/MJPEG 设备不设它时 ffmpeg 会打印
 * "real-time buffer ... too full or near too full (89% of size)" 并丢帧，
 * 丢帧直接吃掉录像里最想看的那个瞬间。100M 足够吸住 4K 30fps 的突发。
 */
const DS_BUFFER = '100M';

/**
 * 拼录像参数。输入选项在前、输出选项在后是 ffmpeg 的硬性位置语义。
 * @param {{ platform?: NodeJS.Platform, camera: string, width?: number, height?: number,
 *   seconds: number, encoder?: string, outPath: string }} options - 录像参数。
 * @returns {string[]} 可直接交给 spawn 的参数数组。
 */
export function buildRecordArgs(options) {
  const platform = options.platform ?? process.platform;
  const encoder = options.encoder ?? 'libx264';
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];

  if (platform === 'win32') args.push('-rtbufsize', DS_BUFFER, '-f', 'dshow');
  else if (platform === 'darwin') args.push('-f', 'avfoundation');
  else args.push('-f', 'v4l2');

  if (options.width !== undefined && options.height !== undefined) {
    args.push('-video_size', String(options.width) + 'x' + String(options.height));
  }
  args.push('-i', platform === 'win32' ? 'video=' + options.camera : options.camera);
  args.push('-t', String(options.seconds));

  if (encoder === 'libx264') {
    // ultrafast 是为「录得动」选的：实测 4K 下 veryfast 跟不上采集，会丢帧。
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-c:v', 'mpeg4', '-q:v', '5');
  }
  args.push('-movflags', '+faststart', options.outPath);
  return args;
}

/**
 * 从 ffmpeg 的 -i 输出里读出时长、帧率与像素尺寸。
 *
 * 不调 ffprobe：宿主只保证有 ffmpeg，多一个可执行文件就多一类失败。
 * @param {string} text - ffmpeg 打印的 stderr。
 * @returns {{ seconds?: number, fps?: number, width?: number, height?: number }} 解析到的元数据。
 */
export function parseVideoProbe(text) {
  const clean = String(text ?? '').replace(/\r/g, '');
  const result = {};
  const duration = /Duration:\s*(\d+):(\d{2}):(\d{2}\.\d+)/.exec(clean);
  if (duration !== null) {
    result.seconds = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
  }
  const stream = /Stream #\S+.*?: Video: .*?,\s*(\d{2,5})x(\d{2,5})/.exec(clean);
  if (stream !== null) {
    result.width = Number(stream[1]);
    result.height = Number(stream[2]);
  }
  const fps = /,\s*(\d+(?:\.\d+)?) fps/.exec(clean);
  if (fps !== null) result.fps = Number(fps[1]);
  return result;
}

/**
 * 单段录像的时间预算：录制时长 + 设备初始化与封装收尾。
 * @param {number} seconds - 计划录制时长。
 * @returns {number} 毫秒。
 */
export function defaultRecordTimeout(seconds) {
  return Math.max(DEFAULT_TIMEOUT_MS, Math.round(seconds * 1000) + 15000);
}

/**
 * 跑一次录像并按产物判定成败。
 * @param {object} options - 录像参数（含 encoder 与 outPath）。
 * @returns {Promise<{ ok: boolean, video?: object, stderr?: string, code?: number | null, timedOut?: boolean }>} 单次结果。
 */
async function attempt(options) {
  const result = await runFfmpeg(options.command, buildRecordArgs(options), {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  if (result.timedOut) return { ok: false, timedOut: true, code: result.code, stderr: result.stderr };

  const written = await stat(options.outPath).then((info) => info.size, () => 0);
  if (written === 0) return { ok: false, code: result.code, stderr: result.stderr };

  const probe = await runFfmpeg(options.command, ['-hide_banner', '-i', options.outPath], {
    timeoutMs: 30000,
    signal: options.signal,
  });
  const meta = parseVideoProbe(probe.stderr);
  return {
    ok: true,
    video: {
      seconds: meta.seconds ?? options.seconds,
      fps: meta.fps,
      width: meta.width ?? options.width ?? 0,
      height: meta.height ?? options.height ?? 0,
      bytes: written,
      encoder: options.encoder ?? 'libx264',
    },
  };
}

/**
 * 录一段视频到 outPath。
 *
 * libx264 不一定编在用户的 ffmpeg 里（发行版或精简构建常缺），缺了就退回 mpeg4：
 * 画面差一点，但「有视频能看」远好过一上来就失败。
 * @param {{ command: string, camera: string, platform?: NodeJS.Platform, width?: number, height?: number,
 *   seconds: number, timeoutMs?: number, signal?: AbortSignal, outPath: string }} options - 录像参数。
 * @returns {Promise<object>} 结果元数据（文件已写好）。
 */
export async function recordVideo(options) {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? defaultRecordTimeout(options.seconds);
  const first = await attempt({ ...options, platform, encoder: 'libx264', timeoutMs });
  if (first.ok) return first.video;

  const missingEncoder = /Unknown encoder|Encoder .* not found|Invalid encoder/i.test(first.stderr ?? '');
  if (missingEncoder) {
    const second = await attempt({ ...options, platform, encoder: 'mpeg4', timeoutMs });
    if (second.ok) return second.video;
    throw recordError(second, options, timeoutMs);
  }
  throw recordError(first, options, timeoutMs);
}

/**
 * 把一次失败的录像翻译成「模型看了知道下一步做什么」的错误。
 * @param {{ stderr?: string, code?: number | null, timedOut?: boolean }} result - 失败结果。
 * @param {{ camera: string, seconds: number, width?: number, height?: number }} options - 该次录像的参数。
 * @param {number} timeoutMs - 使用的超时。
 * @returns {Error} 动作化错误。
 */
export function recordError(result, options, timeoutMs) {
  if (result.timedOut) {
    return new Error(
      'the camera produced no video: "' + options.camera + '" did not finish recording '
      + String(options.seconds) + 's within ' + String(timeoutMs) + 'ms. '
      + 'The device may be held by another application (video call, browser, OBS) — close it and retry.',
    );
  }
  const detail = trimStderr(result.stderr ?? '');
  const sizeHint = options.width !== undefined && options.height !== undefined
    ? ' If the camera rejected ' + String(options.width) + 'x' + String(options.height)
      + ', omit width and height to use its default mode.'
    : '';
  return new Error(
    'the camera produced no video. ffmpeg exited with ' + String(result.code ?? 'a signal')
    + (detail === '' ? '' : ': ' + detail) + '.' + sizeHint,
  );
}

/**
 * 从录好的视频里抽一帧当封面。
 *
 * 模型读不了视频字节，能看见的只有一张静态图；没有封面帧，camera_record 对模型就是
 * 「录了但什么都没看到」。取中点而不是首帧：首帧往往还是设备启动的那一瞬。
 * @param {{ command: string, videoPath: string, jpegPath: string, seconds: number, signal?: AbortSignal }} options - 抽帧参数。
 * @returns {Promise<Buffer | undefined>} JPEG 字节；抽不出来时返回 undefined（不因此让录像失败）。
 */
export async function extractPoster(options) {
  const at = Math.min(Math.max(options.seconds / 2, 0), Math.max(options.seconds - 0.1, 0));
  const result = await runFfmpeg(options.command, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-ss', at.toFixed(2), '-i', options.videoPath,
    '-frames:v', '1', '-q:v', '2', options.jpegPath,
  ], { timeoutMs: 30000, signal: options.signal }).catch(() => undefined);
  if (result === undefined || result.code !== 0) return undefined;
  return await readFile(options.jpegPath).catch(() => undefined);
}

/**
 * 录像并读出字节，交给调用方落盘与提交附件。
 * @param {object} options - {@link recordVideo} 的参数。
 * @returns {Promise<object>} 视频字节与元数据。
 */
export async function recordToBytes(options) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-camera-video-'));
  const outPath = join(directory, 'clip.mp4');
  try {
    const video = await recordVideo({ ...options, outPath });
    const poster = await extractPoster({
      command: options.command,
      videoPath: outPath,
      jpegPath: join(directory, 'poster.jpg'),
      seconds: video.seconds,
      signal: options.signal,
    });
    return { ...video, bytes: await readFile(outPath), poster };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
