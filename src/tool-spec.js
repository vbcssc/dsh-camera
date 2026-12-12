/**
 * 三个工具对模型呈现的一切：名字、描述、参数、输出 schema、渲染。
 * 执行逻辑放在 index.js —— 这里保持纯函数，便于单测和审阅。
 *
 * 描述文字是按「模型视角」写的：直接说什么时候该调用它，不出现 ffmpeg、DirectShow
 * 这类实现词汇，除非模型需要据此排查（例如需要指定设备名时）。
 */

import { MAX_VIDEO_SECONDS } from './video.js';

/** 录像的最短时长（秒）。 */
export const MIN_VIDEO_SECONDS = 1;

/** 录像的最长时长（秒）；唯一来源是 video.js 的 `MAX_VIDEO_SECONDS`。 */
export { MAX_VIDEO_SECONDS };

/**
 * 工具描述里对「哪些摄像头不算可选」的统一说法。
 *
 * 内置摄像头与虚拟摄像头（OBS 等）都不在本插件的候选清单里：前者拍不到机器面前的现场，
 * 后者拍的是别的软件合成的画面。名单的实现在 devices.js（`DEFAULT_UNAVAILABLE_CAMERAS`），
 * 这里只负责让模型在挑设备时就知道这件事，而不是等拍照失败才发现。
 */
export const UNAVAILABLE_CAMERA_NOTE = 'The laptop built-in camera ("Integrated Camera") and virtual cameras '
  + '("OBS Virtual Camera") are excluded on purpose and never listed: this plugin only uses a real external USB camera.';

/** `camera_snapshot` 输出里的图片元数据 schema，与附件引用字段一一对应。 */
const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
};

/**
 * `camera_list` 的工具定义（不含 execute）。
 * @returns {object} defineTool 能直接展开的定义。
 */
export function listToolSpec() {
  return {
    name: 'camera_list',
    description: 'List the video cameras attached to this machine. '
      + 'Call it before the first camera_snapshot when you do not know which camera to use, '
      + 'or when a snapshot failed because the named camera was not found. '
      + UNAVAILABLE_CAMERA_NOTE + ' '
      + 'Excluded devices are reported back as a note, with the reason. Do not try to select them by name.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          platform: { type: 'string', required: true },
          defaultCamera: { type: 'string' },
          cameras: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                id: { type: 'string', required: true },
              },
            },
          },
          notes: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatListOutput(value) }],
    },
    isConcurrencySafe: () => true,
  };
}

/**
 * `camera_snapshot` 的工具定义（不含 execute）。
 * @returns {object} defineTool 能直接展开的定义。
 */
export function snapshotToolSpec() {
  return {
    name: 'camera_snapshot',
    description: 'Take one photo with a camera attached to this machine and look at it. '
      + 'Use it whenever the answer depends on what is physically in front of the computer — '
      + 'verifying a device, reading text on a label or whiteboard, checking a person or object is present, '
      + 'or documenting the result of a physical change. '
      + 'The photo comes back as an image you can see, and the JPEG is also saved to disk. '
      + UNAVAILABLE_CAMERA_NOTE + ' '
      + 'A photo is always taken with the first available camera unless you name one.',
    parameters: {
      camera: {
        type: 'string',
        description: 'Camera name or part of it, as reported by camera_list. Omit to use the first available camera. '
          + 'Built-in and virtual cameras (OBS) are not selectable — name the external USB camera instead.',
      },
      width: {
        type: 'integer',
        description: 'Requested capture width in pixels (needs height). Omit to use the camera default mode.',
      },
      height: {
        type: 'integer',
        description: 'Requested capture height in pixels (needs width). Omit to use the camera default mode.',
      },
      path: {
        type: 'string',
        description: 'File path to save the JPEG to, absolute or relative to the current directory. '
          + 'Omit to save under the harness cache directory.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          camera: { type: 'string', required: true },
          path: { type: 'string', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          bytes: { type: 'integer', required: true },
          capturedAt: { type: 'string', required: true },
          settleMs: { type: 'integer', required: true },
          image: IMAGE_VALUE_SCHEMA,
        },
      },
      render: (_args, value) => [
        { type: 'text', text: formatSnapshotOutput(value) },
        { type: 'image', attachment: imageRefFromValue(value.image) },
      ],
      presentationMeta: (_args, value) => ({
        camera: value.camera,
        path: value.path,
        width: value.width,
        height: value.height,
      }),
    },
    // 同一台摄像头不能被两次采集同时打开，采集之间必须串行。
    isConcurrencySafe: () => false,
    timeoutMs: 60000,
  };
}

/**
 * `camera_record` 的工具定义（不含 execute）。
 * @returns {object} defineTool 能直接展开的定义。
 */
export function recordToolSpec() {
  return {
    name: 'camera_record',
    description: 'Record a short video (up to 10 seconds) with a camera attached to this machine. '
      + 'Use it when a photo cannot answer the question because the answer is a CHANGE over time — '
      + 'is the servo turning, is that LED blinking or solid, which LED came on when you pressed the button, '
      + 'does the fan spin up. '
      + 'You get a poster frame (one still image you can actually see) plus a saved MP4 path; '
      + 'the video bytes themselves are not in your context. '
      + UNAVAILABLE_CAMERA_NOTE + ' '
      + 'Recording always uses the first available camera unless you name one.',
    parameters: {
      camera: {
        type: 'string',
        description: 'Camera name or part of it, as reported by camera_list. Omit to use the first available camera. '
          + 'Built-in and virtual cameras (OBS) are not selectable — name the external USB camera instead.',
      },
      seconds: {
        type: 'number',
        description: 'Clip length in seconds, from 1 to 10 (default 5). Keep it as short as the motion allows: '
          + 'longer clips mean bigger files and no extra insight.',
      },
      width: {
        type: 'integer',
        description: 'Requested capture width in pixels (needs height). Omit to use the camera default mode.',
      },
      height: {
        type: 'integer',
        description: 'Requested capture height in pixels (needs width). Omit to use the camera default mode.',
      },
      path: {
        type: 'string',
        description: 'File path to save the MP4 to, absolute or relative to the current directory. '
          + 'Omit to save under the harness cache directory.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          camera: { type: 'string', required: true },
          path: { type: 'string', required: true },
          seconds: { type: 'number', required: true },
          fps: { type: 'number' },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          bytes: { type: 'integer', required: true },
          encoder: { type: 'string', required: true },
          capturedAt: { type: 'string', required: true },
          posterPath: { type: 'string' },
          image: IMAGE_VALUE_SCHEMA,
        },
      },
      render: (_args, value) => [
        { type: 'text', text: formatRecordOutput(value) },
        ...value.image === undefined ? [] : [{ type: 'image', attachment: imageRefFromValue(value.image) }],
      ],
      presentationMeta: (_args, value) => ({
        camera: value.camera,
        path: value.path,
        seconds: value.seconds,
        width: value.width,
        height: value.height,
      }),
    },
    // 同一台摄像头不能被两次采集同时打开，录像与拍照之间必须串行。
    isConcurrencySafe: () => false,
    timeoutMs: 60000,
  };
}

/**
 * 校验模型给的采集参数，返回可读的问题列表（空数组表示通过）。
 * @param {{ camera?: unknown, width?: unknown, height?: unknown, path?: unknown }} args - 模型参数。
 * @returns {string[]} 问题描述。
 */
export function validateSnapshotArgs(args) {
  const problems = [];
  const value = args ?? {};
  if (value.camera !== undefined && (typeof value.camera !== 'string' || value.camera.trim().length === 0)) {
    problems.push('camera must be a non-empty string');
  }
  const widthGiven = value.width !== undefined && value.width !== null;
  const heightGiven = value.height !== undefined && value.height !== null;
  if (widthGiven !== heightGiven) problems.push('width and height must be provided together');
  for (const [key, given, number] of [['width', widthGiven, value.width], ['height', heightGiven, value.height]]) {
    if (!given) continue;
    if (!Number.isInteger(number) || number < 16 || number > 16384) {
      problems.push(`${key} must be an integer between 16 and 16384`);
    }
  }
  if (value.path !== undefined && (typeof value.path !== 'string' || value.path.trim().length === 0)) {
    problems.push('path must be a non-empty string');
  }
  return problems;
}

/**
 * 校验 model 给的录像参数，返回可读的问题列表（空数组表示通过）。
 * @param {{ camera?: unknown, seconds?: unknown, width?: unknown, height?: unknown, path?: unknown }} args - 模型参数。
 * @returns {string[]} 问题描述。
 */
export function validateRecordArgs(args) {
  const problems = validateSnapshotArgs({ camera: args?.camera, width: args?.width, height: args?.height, path: args?.path });
  const seconds = args?.seconds;
  if (seconds === undefined || seconds === null) return problems;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < MIN_VIDEO_SECONDS || seconds > MAX_VIDEO_SECONDS) {
    problems.push('seconds must be a number between ' + String(MIN_VIDEO_SECONDS) + ' and ' + String(MAX_VIDEO_SECONDS));
  }
  return problems;
}

/**
 * 在摄像头清单里按名字挑一台：先精确匹配，再子串匹配。
 * @param {{ name: string, id: string }[]} cameras - 可用摄像头。
 * @param {string} [wanted] - 模型给的设备名（可省略）。
 * @param {{ name: string, id: string }[]} [excluded] - 被不可用名单剔除的设备，只用于把错误说清楚。
 * @returns {{ name: string, id: string }} 选中的摄像头。
 * @throws 当没有摄像头，或名字匹配不到任何一台时，错误里带上可用清单。
 */
export function pickCamera(cameras, wanted, excluded = []) {
  if (cameras.length === 0) {
    throw new Error('no camera is available on this machine; plug a USB camera in, then call camera_list again');
  }
  if (wanted === undefined) return cameras[0];
  const needle = wanted.trim().toLowerCase();
  const exact = cameras.find((camera) => camera.name.toLowerCase() === needle);
  if (exact !== undefined) return exact;
  const partial = cameras.find((camera) => camera.name.toLowerCase().includes(needle));
  if (partial !== undefined) return partial;
  const blocked = excluded.find((camera) => camera.name.toLowerCase().includes(needle));
  if (blocked !== undefined) {
    throw new Error(
      `camera "${wanted}" is on the unavailable list (built-in / virtual cameras are excluded on purpose); `
      + `use a real USB camera instead. Available cameras: ${cameras.map((camera) => camera.name).join(', ')}`,
    );
  }
  throw new Error(
    `camera "${wanted}" was not found. Available cameras: ${cameras.map((camera) => camera.name).join(', ')}`,
  );
}

/**
 * 渲染一次录像结果。
 * @param {{ camera: string, path: string, seconds: number, fps?: number, width: number, height: number, bytes: number, encoder: string, capturedAt: string, posterPath?: string }} value - 录像结果。
 * @returns {string} 模型可读的文本。
 */
export function formatRecordOutput(value) {
  const kilobyte = Math.max(1, Math.round(value.bytes / 1024));
  const lines = [
    '<camera_record>',
    'camera: ' + value.camera,
    'video: ' + value.seconds.toFixed(2) + 's, ' + String(value.width) + 'x' + String(value.height)
      + (value.fps === undefined ? '' : ' @' + String(value.fps) + 'fps')
      + ', ' + String(kilobyte) + ' KB mp4 (' + value.encoder + ')',
    'captured_at: ' + value.capturedAt,
    'file: ' + value.path,
    ...value.posterPath === undefined ? [] : ['poster: ' + value.posterPath],
    '</camera_record>',
  ];
  return lines.join('\n');
}

/**
 * 把结构化结果里的图片元数据重建成图片块需要的附件引用。
 * @param {object} image - 输出 schema 里的 image 字段。
 * @returns {object} `{ type: 'image', attachment }` 所需的 attachment 值。
 */
export function imageRefFromValue(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...image.name === undefined ? {} : { name: image.name },
    ...image.originalDimensions === undefined ? {} : { originalDimensions: { ...image.originalDimensions } },
  };
}

/**
 * 渲染摄像头清单。
 * @param {{ platform: string, defaultCamera?: string, cameras: { name: string, id: string }[], notes?: string[] }} value - 清单结果。
 * @returns {string} 模型可读的文本。
 */
export function formatListOutput(value) {
  const lines = [`platform: ${value.platform}`];
  if (value.cameras.length === 0) {
    lines.push('cameras: none detected');
  } else {
    lines.push(`default_camera: ${value.defaultCamera ?? value.cameras[0].name}`);
    lines.push('cameras:');
    for (const camera of value.cameras) lines.push(`- ${camera.name}`);
  }
  for (const note of value.notes ?? []) lines.push(`note: ${note}`);
  return lines.join('\n');
}

/**
 * 渲染一次拍照结果（图片本身由相邻的图片块承载）。
 * @param {{ camera: string, path: string, width: number, height: number, bytes: number, capturedAt: string }} value - 拍照结果。
 * @returns {string} 模型可读的文本。
 */
export function formatSnapshotOutput(value) {
  const kilobytes = Math.max(1, Math.round(value.bytes / 1024));
  return `<camera_snapshot>
camera: ${value.camera}
image: ${value.width}x${value.height} px, ${kilobytes} KB jpeg
captured_at: ${value.capturedAt}
file: ${value.path}
</camera_snapshot>`;
}
