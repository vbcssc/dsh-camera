/**
 * 落盘：决定这张照片存哪里、叫什么、怎么避免覆盖同名文件。
 *
 * 默认目录放在 harness 自己的缓存区，而不是当前仓库：拍照是高频动作，
 * 不该往用户工程里丢文件；用户明确给 `path` 时才写到指定位置。
 */

import { mkdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

/**
 * 默认保存目录。
 * @param {NodeJS.ProcessEnv} [env] - 环境变量；`DSH_CAMERA_DIR` 可覆盖。
 * @returns {string} 绝对目录路径。
 */
export function defaultSaveDir(env = process.env) {
  const override = env.DSH_CAMERA_DIR?.trim();
  if (override !== undefined && override.length > 0) return override;
  const home = env.DSH_HOME?.trim();
  return join(home !== undefined && home.length > 0 ? home : join(homedir(), '.dsh'), 'cache', 'camera');
}

/**
 * 生成带时间戳的文件名，同一秒内多次拍照也能区分。
 * @param {Date} [now] - 拍摄时间。
 * @returns {string} 形如 `camera-20261105-163012.jpg` 的文件名。
 */
export function snapshotFileName(now = new Date()) {
  return `camera-${stamp(now)}.jpg`;
}

/**
 * 生成录像的带时间戳文件名。
 * @param {Date} [now] - 录制时间。
 * @returns {string} 形如 `clip-20261105-163012.mp4` 的文件名。
 */
export function clipFileName(now = new Date()) {
  return `clip-${stamp(now)}.mp4`;
}

/**
 * `YYYYMMDD-HHMMSS` 时间戳，秒级足够，同秒撞名由 {@link uniquePath} 处理。
 * @param {Date} now - 时间。
 * @returns {string} 时间戳。
 */
function stamp(now) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const clock = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${day}-${clock}`;
}

/**
 * 在目录里找一个未被占用的文件名：撞名就追加 `-2`、`-3`……
 * @param {string} directory - 目标目录。
 * @param {string} fileName - 期望的文件名。
 * @returns {Promise<string>} 可安全写入的绝对路径。
 */
export async function uniquePath(directory, fileName) {
  const match = /\.[A-Za-z0-9]+$/.exec(fileName);
  const extension = match === null ? '' : match[0];
  const stem = extension === '' ? fileName : fileName.slice(0, -extension.length);
  for (let index = 1; index < 1000; index += 1) {
    const candidate = join(directory, index === 1 ? fileName : `${stem}-${index}${extension}`);
    const exists = await stat(candidate).then(() => true, () => false);
    if (!exists) return candidate;
  }
  throw new Error(`cannot find a free file name for "${fileName}" in "${directory}"`);
}

/**
 * 解析本次拍照的落盘路径。
 *
 * 传了 `requested` 就尊重它（相对路径按会话当前目录解析，指向已存在目录时自动补文件名）；
 * 没传就用默认目录 + 时间戳文件名。
 * @param {{ requested?: string, cwd: string, now?: Date, env?: NodeJS.ProcessEnv, fileName?: (now: Date) => string }} options
 *   解析输入；`fileName` 决定默认文件名（照片 `camera-*.jpg`，录像 `clip-*.mp4`）。
 * @returns {Promise<string>} 绝对文件路径（父目录已创建）。
 */
export async function resolveSavePath(options) {
  const now = options.now ?? new Date();
  const nameFor = options.fileName ?? snapshotFileName;
  const requested = options.requested?.trim();
  if (requested === undefined || requested.length === 0) {
    const directory = defaultSaveDir(options.env ?? process.env);
    await mkdir(directory, { recursive: true });
    return await uniquePath(directory, nameFor(now));
  }
  const absolute = isAbsolute(requested) ? requested : join(options.cwd, requested);
  const isDirectory = await stat(absolute).then((info) => info.isDirectory(), () => false);
  if (isDirectory) return await uniquePath(absolute, nameFor(now));
  await mkdir(dirname(absolute), { recursive: true });
  return absolute;
}

/**
 * 写入 JPEG 字节。
 * @param {string} filePath - 目标路径（父目录必须已存在）。
 * @param {Uint8Array} bytes - JPEG 字节。
 * @returns {Promise<void>} 写入完成。
 */
export async function writeFrame(filePath, bytes) {
  await writeFile(filePath, bytes);
}

/**
 * 取会话当前目录，用于解析相对路径。
 * @param {any} ctx - 插件上下文，可选 `workingDirectory` 服务。
 * @param {any} exec - 工具执行上下文，提供调用方 Agent 与取消信号。
 * @returns {Promise<string>} 会话目录，取不到时退回进程目录。
 */
export async function sessionCwd(ctx, exec) {
  const workingDirectory = ctx.get('workingDirectory');
  if (workingDirectory === undefined || exec.agent === undefined) return process.cwd();
  try {
    return await workingDirectory.ensure(exec.agent, exec.signal) ?? process.cwd();
  } catch {
    // 取不到会话目录不该让拍照失败：退回进程目录比整条链路报错划算。
    return process.cwd();
  }
}
