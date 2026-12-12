import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCaptureArgs, captureError, jpegSize } from '../src/capture.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 读回测试用 JPEG（48x32），避免单测依赖本机装了 ffmpeg。
 * @returns {Promise<Buffer>} JPEG 字节。
 */
async function fixtureJpeg() {
  const base64 = await readFile(join(here, 'fixture.jpg.b64'), 'utf8');
  return Buffer.from(base64.trim(), 'base64');
}

test('Windows 采集参数走 dshow，并把设备名包成 video=<name>', () => {
  assert.deepEqual(
    buildCaptureArgs({ platform: 'win32', camera: 'UGREEN Camera 1080P', settleMs: 700, outPath: 'C:\\tmp\\frame.jpg' }),
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'dshow',
      '-i', 'video=UGREEN Camera 1080P',
      '-vf', 'select=gte(t\\,0.700)', '-fps_mode', 'passthrough',
      '-frames:v', '1', '-q:v', '2', 'C:\\tmp\\frame.jpg',
    ],
  );
});

test('给了尺寸才传 video_size，settleMs 为 0 时不加丢弃滤镜', () => {
  const args = buildCaptureArgs({ platform: 'darwin', camera: '0:none', width: 1280, height: 720, outPath: '/tmp/f.jpg' });
  assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-i') + 2), [
    '-f', 'avfoundation', '-video_size', '1280x720', '-i', '0:none',
  ]);
  assert.equal(args.includes('-vf'), false);
  assert.deepEqual(args.slice(-5), ['-frames:v', '1', '-q:v', '2', '/tmp/f.jpg']);
});

test('Linux 采集参数走 v4l2，直接吃 /dev 节点', () => {
  const args = buildCaptureArgs({ platform: 'linux', camera: '/dev/video0', outPath: '/tmp/f.jpg' });
  assert.deepEqual(args.slice(5, 9), ['-f', 'v4l2', '-i', '/dev/video0']);
});

test('jpegSize 从 SOF 段读出真实像素尺寸', async () => {
  const size = jpegSize(await fixtureJpeg());
  assert.deepEqual(size, { width: 48, height: 32 });
});

test('jpegSize 对非 JPEG 字节返回 undefined 而不是瞎猜', () => {
  assert.equal(jpegSize(Buffer.from([0x00, 0x01, 0x02, 0x03])), undefined);
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff])), undefined);
});

test('超时错误提示「设备可能被别的程序占用」', () => {
  const error = captureError({ timedOut: true, code: null }, { camera: 'Cam' }, 15000, 'the camera produced no frame');
  assert.match(error.message, /did not deliver a frame within 15000ms/);
  assert.match(error.message, /another application/);
});

test('非超时错误带上 ffmpeg 尾部输出与尺寸提示', () => {
  const error = captureError(
    { timedOut: false, code: 1, stderr: 'Could not set video options' },
    { camera: 'Cam', width: 1920, height: 1080 },
    15000,
    'the camera produced no frame',
  );
  assert.match(error.message, /exit/i);
  assert.match(error.message, /Could not set video options/);
  assert.match(error.message, /omit width and height/);
});
