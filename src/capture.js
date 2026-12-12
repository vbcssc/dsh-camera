/**
 * 抓帧：把「选好的摄像头」变成一段真正编码过的 JPEG 字节。
 *
 * 关键取舍 —— 打开设备后先丢弃一小段画面（`settleMs`），再取第一帧：
 * 摄像头刚上电时自动曝光/自动白平衡可能还没收敛，第一帧偶尔是全黑或惨白的。
 *
 * 这段等待按**时间**而不是帧数计量：同一台设备实测帧率会在 11-29fps 之间浮动
 * （标称 30fps 的 USB 摄像头只跑到 ~17fps），「跳过 10 帧」在慢设备上会变成 2 秒。
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TIMEOUT_MS, runFfmpeg, trimStderr } from './ffmpeg.js';

/**
 * 默认丢弃的启动画面时长（毫秒）。
 *
 * 收敛速度取决于场景，实测同一个 USB 摄像头：
 * - 暗、静止、几乎无色 → 第 0 帧就已稳定（帧间 PSNR 38.5dB，噪声级），等待毫无收益；
 * - 明亮、有色彩 → 曝光从 Y≈117 爬到 ≈129、边缘能量 1.32→2.09，通常 0.3s 收敛，
 *   但「设备刚空闲过」的冷启动会观察到白平衡继续漂到 0.67s（V 132.6→127.6）。
 *
 * 每次调用都是重新打开设备，所以按最坏情况取 700ms：比 400ms 只多 0.15 秒，
 * 却能盖住观察到的冷启动漂移。
 */
export const DEFAULT_SETTLE_MS = 700;

/**
 * 拼采集参数。输入选项在前、输出选项在后是 ffmpeg 的硬性位置语义。
 * @param {{ platform?: NodeJS.Platform, camera: string, width?: number, height?: number, settleMs?: number, outPath: string }} options
 *   `camera` 是 Windows 的设备名、macOS 的 `<index>:none`、或 Linux 的 /dev/videoN；
 *   `settleMs` 是打开设备后丢弃的启动画面时长，0 表示直接取第一帧。
 * @returns {string[]} 可直接交给 spawn 的参数数组。
 */
export function buildCaptureArgs(options) {
  const platform = options.platform ?? process.platform;
  const settleMs = options.settleMs ?? 0;
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];

  if (platform === 'win32') args.push('-f', 'dshow');
  else if (platform === 'darwin') args.push('-f', 'avfoundation');
  else args.push('-f', 'v4l2');

  if (options.width !== undefined && options.height !== undefined) {
    args.push('-video_size', `${options.width}x${options.height}`);
  }
  args.push('-i', platform === 'win32' ? `video=${options.camera}` : options.camera);

  if (settleMs > 0) {
    // 用时间戳而不是帧号筛选：设备帧率不可控，只有秒数是可复现的。
    args.push('-vf', `select=gte(t\\,${(settleMs / 1000).toFixed(3)})`, '-fps_mode', 'passthrough');
  }
  args.push('-frames:v', '1', '-q:v', '2', options.outPath);
  return args;
}

/**
 * 从 JPEG 字节里读出像素尺寸（SOFn 段），不引入任何图像库。
 * @param {Uint8Array} bytes - 完整 JPEG 字节。
 * @returns {{ width: number, height: number } | undefined} 尺寸；不是可解析的 JPEG 时返回 undefined。
 */
export function jpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    if (length < 2) return undefined;
    offset += 2 + length;
  }
  return undefined;
}

/**
 * 拍一帧。
 *
 * 第一次先丢弃 settleMs 的启动画面再取帧；若设备在超时前根本没跑到那个时间点
 * （老摄像头、极低帧率模式），自动退回「直接取第一帧」再试一次 ——
 * 宁可画面差一点，也不要回一个空结果。
 * @param {{ command: string, camera: string, platform?: NodeJS.Platform, width?: number, height?: number,
 *   settleMs?: number, timeoutMs?: number, signal?: AbortSignal }} options - 采集参数。
 * @returns {Promise<{ bytes: Buffer, width: number, height: number, settleMs: number }>} 帧字节与尺寸。
 */
export async function captureFrame(options) {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const directory = await mkdtemp(join(tmpdir(), 'dsh-camera-'));
  const outPath = join(directory, 'frame.jpg');

  try {
    const first = await shoot({ ...options, platform, settleMs, timeoutMs, outPath });
    if (first.ok) return first.frame;
    if (settleMs > 0 && first.recoverable) {
      const second = await shoot({ ...options, platform, settleMs: 0, timeoutMs, outPath });
      if (second.ok) return second.frame;
      throw captureError(second, options, timeoutMs, 'the camera produced no frame');
    }
    throw captureError(first, options, timeoutMs, 'the camera produced no frame');
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 跑一次采集并读回结果。
 * @param {object} options - 采集参数加 `outPath`。
 * @returns {Promise<{ ok: boolean, recoverable?: boolean, frame?: { bytes: Buffer, width: number, height: number, settleMs: number },
 *   stderr?: string, code?: number | null, timedOut?: boolean }>} 单次采集结果。
 */
async function shoot(options) {
  const args = buildCaptureArgs(options);
  const result = await runFfmpeg(options.command, args, { timeoutMs: options.timeoutMs, signal: options.signal });
  if (result.timedOut) {
    return { ok: false, recoverable: false, timedOut: true, code: result.code, stderr: result.stderr };
  }
  const written = await stat(options.outPath).then((info) => info.size, () => 0);
  if (written === 0) {
    // 设备在超时内没跑到 settleMs 那个时间点时会走到这里，退回单帧采集通常还能成。
    return { ok: false, recoverable: true, code: result.code, stderr: result.stderr };
  }
  const bytes = await readFile(options.outPath);
  const size = jpegSize(bytes);
  if (size === undefined) {
    return { ok: false, recoverable: false, code: result.code, stderr: 'ffmpeg wrote no decodable JPEG' };
  }
  return { ok: true, frame: { bytes, width: size.width, height: size.height, settleMs: options.settleMs ?? 0 } };
}

/**
 * 把一次失败的采集翻译成「模型看了知道下一步做什么」的错误。
 * @param {{ stderr?: string, code?: number | null, timedOut?: boolean }} result - 失败结果。
 * @param {{ camera: string, width?: number, height?: number, signal?: AbortSignal }} options - 该次采集的参数。
 * @param {number} timeoutMs - 使用的超时。
 * @param {string} headline - 结论前缀。
 * @returns {Error} 动作化错误。
 */
export function captureError(result, options, timeoutMs, headline) {
  if (result.timedOut) {
    return new Error(
      `${headline}: "${options.camera}" did not deliver a frame within ${timeoutMs}ms. `
      + 'The device may be held by another application (video call, browser, OBS) — close it and retry, '
      + 'or raise DSH_CAMERA_TIMEOUT_MS.',
    );
  }
  const detail = trimStderr(result.stderr ?? '');
  const sizeHint = options.width !== undefined && options.height !== undefined
    ? ` If the camera rejected ${options.width}x${options.height}, omit width and height to use its default mode.`
    : '';
  return new Error(
    `${headline}. ffmpeg exited with ${result.code ?? 'a signal'}`
    + (detail === '' ? '' : `: ${detail}`)
    + `.${sizeHint}`,
  );
}
