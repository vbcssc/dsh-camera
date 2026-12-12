/**
 * ffmpeg 调用层：只做三件事 —— 找到 ffmpeg、跑一次子进程、把失败翻译成能照着做的错误。
 *
 * 摄像头驱动的事情（DirectShow / v4l2 / AVFoundation）全部交给 ffmpeg，
 * 插件本身不碰任何原生采集 API，所以在 Windows / macOS / Linux 上走同一套代码。
 */

import { spawn } from 'node:child_process';

/** 单次采集的默认超时：设备初始化通常 0.3-1s，给足余量但绝不无限等。 */
export const DEFAULT_TIMEOUT_MS = 15000;

/** 失败时回给模型的 stderr 上限，避免把 ffmpeg 的整段日志塞进上下文。 */
const MAX_STDERR_CHARS = 600;

/**
 * 解析要调用的 ffmpeg 可执行文件。
 * @param {NodeJS.ProcessEnv} [env] - 运行环境，读 `DSH_CAMERA_FFMPEG` 覆盖。
 * @returns {string} 可执行文件名或绝对路径。
 */
export function ffmpegCommand(env = process.env) {
  const override = env.DSH_CAMERA_FFMPEG?.trim();
  return override !== undefined && override.length > 0 ? override : 'ffmpeg';
}

/**
 * 截断 ffmpeg 的 stderr，只保留尾部（错误通常在最末）。
 * @param {string} text - 原始 stderr。
 * @returns {string} 可直接放进错误消息的一段文本。
 */
export function trimStderr(text) {
  const collapsed = String(text ?? '').replace(/\r/g, '').trim();
  if (collapsed.length <= MAX_STDERR_CHARS) return collapsed;
  return `…${collapsed.slice(-MAX_STDERR_CHARS)}`;
}

/**
 * 跑一次 ffmpeg 并收集输出。
 *
 * 采集设备的退出码不可靠（`-list_devices` 恒为非零），所以这里不抛退出码，
 * 由调用方按输出内容判断；只有「进程起不来」和「超时/取消」才是错误。
 * @param {string} command - ffmpeg 可执行文件。
 * @param {string[]} args - 参数数组；数组传参天然规避了 Windows 的引号地狱。
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options] - 超时与取消信号。
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean }>}
 *   进程结果；`code` 为 null 表示被信号终止。
 */
export async function runFfmpeg(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = options.signal;

  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(explainSpawnFailure(command, error));
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      reject(error);
    };
    const kill = () => {
      child.kill('SIGKILL');
    };
    const onAbort = () => {
      kill();
      fail(abortError(signal));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      fail(explainSpawnFailure(command, error));
    });
    child.on('close', (code) => {
      finish({ code, stdout, stderr, timedOut });
    });
  });
}

/**
 * 把 spawn 的失败翻译成可执行的建议。
 * @param {string} command - 尝试执行的命令。
 * @param {unknown} error - spawn 抛出的原始错误。
 * @returns {Error} 带修复指引的错误。
 */
export function explainSpawnFailure(command, error) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (code === 'ENOENT') {
    return new Error(
      `cannot run "${command}": ffmpeg was not found on PATH. Install ffmpeg (winget install Gyan.FFmpeg / brew install ffmpeg / apt install ffmpeg) `
      + 'or set DSH_CAMERA_FFMPEG to its absolute path.',
      { cause: error },
    );
  }
  if (code === 'EACCES') {
    return new Error(`cannot run "${command}": permission denied. Check the executable's permissions or set DSH_CAMERA_FFMPEG.`, { cause: error });
  }
  return new Error(`cannot run "${command}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

/**
 * 构造取消错误，保留调用方的取消原因。
 * @param {AbortSignal | undefined} signal - 已取消的信号。
 * @returns {Error} 取消错误。
 */
function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new Error('camera capture was cancelled');
}
