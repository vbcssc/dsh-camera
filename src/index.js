/**
 * dsh-camera — 让 Agent 真的能「看见」面前的东西。
 *
 * 三个工具：
 *   camera_list      列出本机的摄像头
 *   camera_snapshot  拍一张照片，把 JPEG 作为原生图片块放进工具结果
 *   camera_record    录一段不超过 10 秒的视频，把封面帧作为图片块、MP4 落盘
 *
 * 契约要点（对着 @deepseek-ai/dsh-tools 的类型核过）：
 *  - `execute` 只返回规范值（要过 output.schema），内容渲染交给 `output.render`
 *  - 图片块形如 `{ type: 'image', attachment: ImageAttachmentRef }`，
 *    而 ref 必须由 `ctx.attachments.saveImage()` 先提交才能拿到
 *  - `saveImage` 收的是真正编码过的字节（这里就是 ffmpeg 写出的 JPEG），它会解码校验
 */

import { basename } from 'node:path';
import { DEFAULT_TIMEOUT_MS } from './ffmpeg.js';
import { ffmpegCommand } from './ffmpeg.js';
import { DEFAULT_UNAVAILABLE_CAMERAS, listCameras } from './devices.js';
import { DEFAULT_SETTLE_MS, captureFrame } from './capture.js';
import {
  listToolSpec,
  pickCamera,
  recordToolSpec,
  snapshotToolSpec,
  validateRecordArgs,
  validateSnapshotArgs,
} from './tool-spec.js';
import { clipFileName, resolveSavePath, sessionCwd, writeFrame } from './storage.js';
import { MAX_VIDEO_SECONDS, defaultRecordTimeout, recordToBytes } from './video.js';

export const name = 'dsh-camera';

/** 没给 `seconds` 时的默认录像时长（秒）：够看清一个动作，又不至于让 4K 片段过大。 */
const DEFAULT_VIDEO_SECONDS = 5;

/** 没有附件服务就没有图片块，因此两个服务都是硬依赖。 */
export const inject = ['tools', 'attachments'];

/**
 * 解析宿主的 @deepseek-ai/dsh-tools。正常安装时裸包名由宿主的解析层接管；
 * 宿主目录里开发调试时可用 DSH_TOOLS_PATH 指到安装中的 lib/index.js。
 * @returns {Promise<Function>} 宿主的 defineTool。
 */
async function loadDefineTool() {
  try {
    const module = await import('@deepseek-ai/dsh-tools');
    if (typeof module?.defineTool === 'function') return module.defineTool;
  } catch {
    // 落到下面的显式覆盖 / 明确报错，不吞掉结论。
  }
  const override = process.env.DSH_TOOLS_PATH;
  if (override !== undefined && override.length > 0) {
    const { pathToFileURL } = await import('node:url');
    const module = await import(pathToFileURL(override).href);
    if (typeof module?.defineTool === 'function') return module.defineTool;
  }
  throw new Error(
    'dsh-camera cannot resolve @deepseek-ai/dsh-tools. Install it as a profile bundle so the harness resolver supplies it, '
    + 'or set DSH_TOOLS_PATH to the installed lib/index.js.',
  );
}

/**
 * 插件入口。任何加载期异常都不允许拖垮宿主启动。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @returns {Promise<() => void>} 注销本次注册的 disposer。
 */
export async function apply(ctx) {
  try {
    return await registerAll(ctx);
  } catch (error) {
    try {
      ctx?.logger?.error?.(`[dsh-camera] failed to load: ${error?.stack ?? error}`);
    } catch {
      // 连日志都写不了时只能放弃，但不能因此让宿主起不来。
    }
    if (process.env.DSH_CAMERA_DEBUG) throw error;
    return () => {};
  }
}

/**
 * 注册两个工具并返回它们的合并 disposer。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @returns {Promise<() => void>} disposer。
 */
async function registerAll(ctx) {
  const defineTool = await loadDefineTool();

  const listDisposer = ctx.tools.register(defineTool({
    ...listToolSpec(),
    execute: (_args, exec) => runList(exec),
  }));

  const snapshotDisposer = ctx.tools.register(defineTool({
    ...snapshotToolSpec(),
    execute: (args, exec) => runSnapshot(ctx, args, exec),
  }));

  const recordDisposer = ctx.tools.register(defineTool({
    ...recordToolSpec(),
    execute: (args, exec) => runRecord(ctx, args, exec),
  }));

  return () => {
    recordDisposer();
    snapshotDisposer();
    listDisposer();
  };
}

/**
 * 列出摄像头。
 * @param {any} exec - 工具执行上下文（提供取消信号）。
 * @returns {Promise<object>} camera_list 的规范值。
 */
async function runList(exec) {
  const listed = await listCameras({ command: ffmpegCommand(), signal: exec.signal, exclude: excludeFromEnv() });
  return {
    platform: listed.platform,
    ...listed.cameras.length === 0 ? {} : { defaultCamera: listed.cameras[0].name },
    cameras: listed.cameras,
    notes: listed.notes,
  };
}

/**
 * 拍一张照片并提交为附件。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {{ camera?: string, width?: number, height?: number, path?: string }} args - 模型参数。
 * @param {any} exec - 工具执行上下文。
 * @returns {Promise<object>} camera_snapshot 的规范值。
 */
async function runSnapshot(ctx, args, exec) {
  const problems = validateSnapshotArgs(args);
  if (problems.length > 0) throw new Error(`invalid arguments: ${problems.join('; ')}`);
  await assertImageCapableRoute(ctx, exec);

  const command = ffmpegCommand();
  const listed = await listCameras({ command, signal: exec.signal, exclude: excludeFromEnv() });
  const camera = pickCamera(listed.cameras, args.camera?.trim(), listed.excluded);
  const frame = await captureFrame({
    command,
    platform: listed.platform,
    camera: camera.id,
    width: args.width,
    height: args.height,
    settleMs: settleMsFromEnv(),
    timeoutMs: timeoutMsFromEnv(),
    signal: exec.signal,
  });

  const now = new Date();
  const target = await resolveSavePath({
    requested: args.path,
    cwd: await sessionCwd(ctx, exec),
    now,
  });
  await writeFrame(target, frame.bytes);

  // 先提交附件再返回：tool/result 事件落盘时，图片块引用的对象必须已经存在。
  const ref = await ctx.attachments.saveImage({
    data: frame.bytes,
    mediaType: 'image/jpeg',
    name: basename(target),
  });

  return {
    camera: camera.name,
    path: target,
    width: frame.width,
    height: frame.height,
    bytes: frame.bytes.length,
    capturedAt: now.toISOString(),
    settleMs: frame.settleMs,
    image: {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...ref.name === undefined ? {} : { name: ref.name },
      ...ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } },
    },
  };
}

/**
 * 录一小段视频，把封面帧作为图片块交给模型。
 *
 * 视频字节不进上下文（模型读不了），能看的只有封面那一帧；MP4 落盘并把路径回给模型，
 * 需要看全片时由用户或后续工具（dsh-video-storyboard）去读那个文件。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {{ camera?: string, seconds?: number, width?: number, height?: number, path?: string }} args - 模型参数。
 * @param {any} exec - 工具执行上下文。
 * @returns {Promise<object>} camera_record 的规范值。
 */
async function runRecord(ctx, args, exec) {
  const problems = validateRecordArgs(args);
  if (problems.length > 0) throw new Error('invalid arguments: ' + problems.join('; '));
  await assertImageCapableRoute(ctx, exec);

  const seconds = Math.min(Math.max(args.seconds ?? DEFAULT_VIDEO_SECONDS, 1), MAX_VIDEO_SECONDS);
  const command = ffmpegCommand();
  const listed = await listCameras({ command, signal: exec.signal, exclude: excludeFromEnv() });
  const camera = pickCamera(listed.cameras, args.camera?.trim(), listed.excluded);

  const timeouts = { timeoutMs: defaultRecordTimeout(seconds), signal: exec.signal };
  const clip = await recordToBytes({
    command,
    platform: listed.platform,
    camera: camera.id,
    width: args.width,
    height: args.height,
    seconds,
    ...timeouts,
  });

  const now = new Date();
  const target = await resolveSavePath({
    requested: args.path,
    cwd: await sessionCwd(ctx, exec),
    now,
    fileName: clipFileName,
  });
  await writeFrame(target, clip.bytes);

  let poster;
  if (clip.poster !== undefined) {
    poster = { path: target.replace(/\.mp4$/i, '-poster.jpg'), image: clip.poster };
    await writeFrame(poster.path, poster.image);
  }

  // 先提交附件再返回：tool/result 事件落盘时，图片块引用的对象必须已经存在。
  const ref = poster === undefined ? undefined : await ctx.attachments.saveImage({
    data: poster.image,
    mediaType: 'image/jpeg',
    name: basename(poster.path),
  });

  return {
    camera: camera.name,
    path: target,
    seconds: clip.seconds,
    fps: clip.fps,
    width: clip.width,
    height: clip.height,
    bytes: clip.bytes.length,
    encoder: clip.encoder,
    capturedAt: new Date().toISOString(),
    ...poster === undefined || ref === undefined ? {} : { posterPath: poster.path },
    ...ref === undefined ? {} : { image: {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...ref.name === undefined ? {} : { name: ref.name },
      ...ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } },
    } },
  };
}

/**
 * 读 `DSH_CAMERA_EXCLUDE`：摄像头名字子串黑名单，逗号分隔。
 *
 * 未设置时用 {@link DEFAULT_UNAVAILABLE_CAMERAS}（内置摄像头 + OBS 虚拟摄像头）；
 * 设成 `none` 表示不排除任何设备。设了但全空则退回默认，避免手滑让内置摄像头重新冒出来。
 * @returns {string[]} 名字子串列表。
 */
function excludeFromEnv() {
  const raw = process.env.DSH_CAMERA_EXCLUDE?.trim();
  if (raw === undefined || raw.length === 0) return DEFAULT_UNAVAILABLE_CAMERAS;
  if (raw.toLowerCase() === 'none') return [];
  const patterns = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  return patterns.length === 0 ? DEFAULT_UNAVAILABLE_CAMERAS : patterns;
}

/**
 * 读 `DSH_CAMERA_SETTLE_MS`，非法值退回默认。
 * @returns {number} 打开设备后丢弃的启动画面时长（毫秒）。
 */
function settleMsFromEnv() {
  const raw = process.env.DSH_CAMERA_SETTLE_MS?.trim();
  if (raw === undefined || raw.length === 0) return DEFAULT_SETTLE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 10000 ? parsed : DEFAULT_SETTLE_MS;
}

/**
 * 读 `DSH_CAMERA_TIMEOUT_MS`，非法值退回默认。
 * @returns {number} 单次采集超时。
 */
function timeoutMsFromEnv() {
  const raw = process.env.DSH_CAMERA_TIMEOUT_MS?.trim();
  if (raw === undefined || raw.length === 0) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1000 && parsed <= 120000 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * 确认当前路由的模型能看图。
 *
 * 纯文本模型收到图片块既浪费拍照时间也浪费上下文，所以在采集之前就明确拒绝，
 * 并把「换成能看图的模型」作为下一步告诉模型。能力未知（无 llm 服务或模型不在目录里）时不拦，
 * 那时宿主会按自己的规则处理图片块。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {any} exec - 工具执行上下文。
 * @returns {Promise<void>} 通过时无返回。
 */
async function assertImageCapableRoute(ctx, exec) {
  const llm = ctx.get('llm');
  if (llm === undefined) return;
  const routed = exec.agent?.session?.requestHeader?.()?.config;
  const provider = routed?.provider ?? exec.agent?.options?.provider;
  const model = routed?.model ?? exec.agent?.options?.model;
  if (provider === undefined || model === undefined) return;

  let info;
  try {
    info = await llm.resolveModelInfo(provider, model, exec.signal);
  } catch {
    // 模型信息取不到时按「未知」处理：拦下来会让拍照在无关故障上失败。
    return;
  }
  const modalities = info?.inputModalities;
  if (Array.isArray(modalities) && !modalities.includes('image')) {
    throw new Error(
      `camera_snapshot returns a photo, but model "${model}" does not declare image input; `
      + 'switch to an image-capable model and retry',
    );
  }
}
