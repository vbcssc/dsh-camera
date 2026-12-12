/**
 * 摄像头枚举：把三套操作系统的采集后端都收敛成 { name, id } 列表。
 *
 * 解析函数全是纯函数（喂一段 ffmpeg 输出，出一组设备），因此可以脱离硬件单测；
 * 枚举函数只做「跑命令 + 交给解析函数」。
 */

import { readdir } from 'node:fs/promises';
import { runFfmpeg, trimStderr } from './ffmpeg.js';

/** 枚举超时：只列设备，不该比采集更久。 */
const LIST_TIMEOUT_MS = 10000;

/**
 * 解析 Windows DirectShow 的设备清单。
 *
 * ffmpeg 会同时打印直连名和 `Alternative name`，模型只该看到人读得懂的那个名字。
 * @param {string} text - `-list_devices` 的输出（stdout 与 stderr 拼接）。
 * @returns {{ name: string, id: string, kind: 'video' | 'audio' }[]} 解析出的设备。
 */
export function parseDshowDevices(text) {
  const devices = [];
  const seen = new Set();
  const pattern = /^\[[^\]]*\]\s+"([^"]+)"\s+\((video|audio)\)\s*$/;
  for (const rawLine of String(text ?? '').split('\n')) {
    const match = pattern.exec(rawLine.replace(/\r$/, ''));
    if (match === null) continue;
    const [, name, kind] = match;
    const key = `${kind}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    devices.push({ name, id: name, kind });
  }
  return devices;
}

/**
 * 解析 macOS AVFoundation 的设备清单，只取视频段。
 *
 * AVFoundation 用序号而非名字定位设备，所以 `id` 是序号字符串，
 * 采集时拼成 `<index>:none`（none 表示不要麦克风）。
 * @param {string} text - `-list_devices` 的输出。
 * @returns {{ name: string, id: string, kind: 'video' | 'audio' }[]} 解析出的设备。
 */
export function parseAvfoundationDevices(text) {
  const devices = [];
  let section = null;
  const header = /AVFoundation (video|audio) devices?/;
  const entry = /^\[[^\]]*\]\s+\[(\d+)\]\s+(.+?)\s*$/;
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const head = header.exec(line);
    if (head !== null) {
      section = head[1];
      continue;
    }
    if (section === null) continue;
    const match = entry.exec(line);
    if (match === null) continue;
    devices.push({ name: match[2], id: match[1], kind: section });
  }
  return devices;
}

/**
 * 解析 Linux `v4l2-ctl --list-devices` 的输出。
 *
 * 每台设备占一行 `名称 (总线):`，其后缩进的行是它的 /dev/videoN 节点；
 * 取每个节点的第一个作为采集入口（后续节点常是元数据流）。
 * @param {string} text - `v4l2-ctl --list-devices` 的输出。
 * @returns {{ name: string, id: string, kind: 'video' | 'audio' }[]} 解析出的设备。
 */
export function parseV4l2CtlDevices(text) {
  const devices = [];
  let current = null;
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim().length === 0) {
      current = null;
      continue;
    }
    if (!line.startsWith('\t') && !line.startsWith(' ')) {
      current = { name: line.replace(/:\s*$/, '').trim(), id: null };
      continue;
    }
    const node = line.trim();
    if (current === null || !/^\/dev\/video\d+$/.test(node)) continue;
    if (current.id === null) devices.push({ name: current.name, id: node, kind: 'video' });
    current.id = node;
  }
  return devices;
}

/**
 * 插件默认当作「不可用」的摄像头，按名字的不区分大小写子串匹配。
 *
 * 两类都不该出现在模型的候选清单里：
 * - 笔记本内置摄像头（DirectShow 里通常叫 `Integrated Camera`）—— 拍不到用户真正想拍的东西，
 *   而且常常是系统默认设备，会让 `camera_snapshot` 默默拍到屏幕正对着的那面墙；
 * - 虚拟摄像头（`OBS Virtual Camera` 等）—— 拍到的是别的软件合成出来的画面，不是物理现场。
 *
 * 这份名单只影响枚举结果，用户可以覆盖：见 index.js 的 `DSH_CAMERA_EXCLUDE`。
 */
export const DEFAULT_UNAVAILABLE_CAMERAS = ['integrated camera', 'obs virtual camera'];

/**
 * 判断一台摄像头是否命中不可用名单。
 * @param {{ name: string }} camera - 待判断的摄像头。
 * @param {string[]} [patterns] - 名字子串列表，不区分大小写；默认用 {@link DEFAULT_UNAVAILABLE_CAMERAS}。
 * @returns {boolean} 命中返回 true。
 */
export function isUnavailableCamera(camera, patterns = DEFAULT_UNAVAILABLE_CAMERAS) {
  const name = String(camera?.name ?? '').toLowerCase();
  if (name === '') return false;
  return patterns.some((pattern) => {
    const needle = String(pattern ?? '').trim().toLowerCase();
    return needle !== '' && name.includes(needle);
  });
}

/**
 * 按不可用名单把清单拆成「可用」与「被排除」两组，顺序保持原样。
 * @param {{ name: string, id: string }[]} cameras - 枚举到的全部摄像头。
 * @param {string[]} [patterns] - 名字子串列表；默认用 {@link DEFAULT_UNAVAILABLE_CAMERAS}。
 * @returns {{ usable: { name: string, id: string }[], excluded: { name: string, id: string }[] }} 拆分结果。
 */
export function partitionCameras(cameras, patterns = DEFAULT_UNAVAILABLE_CAMERAS) {
  const usable = [];
  const excluded = [];
  for (const camera of cameras) {
    (isUnavailableCamera(camera, patterns) ? excluded : usable).push(camera);
  }
  return { usable, excluded };
}

/**
 * 列出当前系统的视频采集设备，并剔除不可用名单里的设备。
 *
 * 只返回视频设备：音频设备对本插件没有意义，混进来只会让模型选错。
 * 被剔除的设备会以 note 形式回给模型，否则「清单里少了一台」看起来像枚举出错。
 * @param {{ command?: string, platform?: NodeJS.Platform, signal?: AbortSignal, timeoutMs?: number, exclude?: string[] }} [options]
 *   `command` 默认 ffmpeg；`platform` 默认当前平台（测试用）；
 *   `exclude` 是摄像头名字子串黑名单，默认 {@link DEFAULT_UNAVAILABLE_CAMERAS}，传空数组表示全部保留。
 * @returns {Promise<{ platform: string, command: string, cameras: { name: string, id: string }[], excluded: { name: string, id: string }[], notes: string[] }>}
 *   可用摄像头清单、被剔除的摄像头清单；`notes` 收集非致命问题（例如 v4l2-ctl 不存在时退回 /dev 扫描）。
 */
export async function listCameras(options = {}) {
  const listed = await enumerateCameras(options);
  const patterns = options.exclude ?? DEFAULT_UNAVAILABLE_CAMERAS;
  const { usable, excluded } = partitionCameras(listed.cameras, patterns);
  const notes = excluded.length === 0
    ? listed.notes
    : [...listed.notes, `ignored unavailable cameras: ${excluded.map((camera) => camera.name).join(', ')}`];
  return { ...listed, cameras: usable, excluded, notes };
}

/**
 * 跑平台命令拿到原始清单，不做任何过滤。
 * @param {object} options - 与 {@link listCameras} 相同的采集参数。
 * @returns {Promise<{ platform: string, command: string, cameras: { name: string, id: string }[], notes: string[] }>} 原始清单。
 */
async function enumerateCameras(options = {}) {
  const platform = options.platform ?? process.platform;
  const command = options.command ?? 'ffmpeg';
  const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS;
  const signal = options.signal;

  if (platform === 'win32') {
    const result = await runFfmpeg(command, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeoutMs, signal });
    if (result.timedOut) throw new Error(`listing cameras timed out after ${timeoutMs}ms`);
    const cameras = parseDshowDevices(result.stdout + result.stderr)
      .filter((device) => device.kind === 'video')
      .map(({ name, id }) => ({ name, id }));
    return { platform, command, cameras, notes: cameras.length === 0 ? [dshowEmptyNote(result)] : [] };
  }

  if (platform === 'darwin') {
    const result = await runFfmpeg(command, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { timeoutMs, signal });
    if (result.timedOut) throw new Error(`listing cameras timed out after ${timeoutMs}ms`);
    const cameras = parseAvfoundationDevices(result.stdout + result.stderr)
      .filter((device) => device.kind === 'video')
      .map(({ name, id }) => ({ name, id: `${id}:none` }));
    return { platform, command, cameras, notes: [] };
  }

  const notes = [];
  try {
    const result = await runFfmpeg('v4l2-ctl', ['--list-devices'], { timeoutMs, signal });
    const cameras = parseV4l2CtlDevices(result.stdout).map(({ name, id }) => ({ name, id }));
    if (cameras.length > 0) return { platform, command, cameras, notes };
    notes.push('v4l2-ctl reported no capture devices; scanned /dev instead');
  } catch (error) {
    notes.push(`v4l2-ctl is unavailable (${error instanceof Error ? error.message : String(error)}); scanned /dev instead`);
  }
  return { platform, command, cameras: await scanDevVideoNodes(), notes };
}

/**
 * 没有 v4l2-ctl 时扫描 /dev/videoN 节点。
 * @returns {Promise<{ name: string, id: string }[]>} 以节点路径同时充当名字。
 */
export async function scanDevVideoNodes() {
  let entries;
  try {
    entries = await readdir('/dev');
  } catch (error) {
    throw new Error(`cannot list video devices: /dev is unreadable (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
  return entries
    .filter((entry) => /^video\d+$/.test(entry))
    .sort((left, right) => Number(left.slice(5)) - Number(right.slice(5)))
    .map((entry) => ({ name: `/dev/${entry}`, id: `/dev/${entry}` }));
}

/**
 * 空清单时给出定位建议，而不是抛一个「没有摄像头」的死胡同。
 * @param {{ stdout: string, stderr: string }} result - 枚举命令的输出。
 * @returns {string} 提示文本。
 */
function dshowEmptyNote(result) {
  const detail = trimStderr(result.stderr !== '' ? result.stderr : result.stdout);
  return detail === ''
    ? 'DirectShow reported no video devices; check the camera is plugged in and not disabled in Windows device manager'
    : `DirectShow reported no video devices: ${detail}`;
}
