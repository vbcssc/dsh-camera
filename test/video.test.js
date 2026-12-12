import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_VIDEO_SECONDS,
  buildRecordArgs,
  defaultRecordTimeout,
  parseVideoProbe,
  recordError,
} from '../src/video.js';

test('录像参数：Windows 走 dshow，带实时缓冲与时长上限', () => {
  const args = buildRecordArgs({ platform: 'win32', camera: 'UGREEN Camera 4K', seconds: 5, outPath: 'clip.mp4' });
  assert.deepEqual(args.slice(0, 5), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']);
  assert.equal(args[args.indexOf('-rtbufsize') + 1], '100M');
  assert.equal(args[args.indexOf('-f') + 1], 'dshow');
  assert.equal(args[args.indexOf('-i') + 1], 'video=UGREEN Camera 4K');
  assert.equal(args[args.indexOf('-t') + 1], '5');
  assert.equal(args[args.length - 1], 'clip.mp4');
});

test('录像参数：Linux 直接吃 /dev 节点，macOS 吃索引串', () => {
  const linux = buildRecordArgs({ platform: 'linux', camera: '/dev/video2', seconds: 2, outPath: 'a.mp4' });
  assert.equal(linux[linux.indexOf('-f') + 1], 'v4l2');
  assert.equal(linux[linux.indexOf('-i') + 1], '/dev/video2');
  assert.equal(linux.includes('-rtbufsize'), false);
  const mac = buildRecordArgs({ platform: 'darwin', camera: '0:none', seconds: 2, outPath: 'a.mp4' });
  assert.equal(mac[mac.indexOf('-f') + 1], 'avfoundation');
});

test('录像参数：默认 libx264 ultrafast，显式尺寸才传 video_size', () => {
  const args = buildRecordArgs({ platform: 'win32', camera: 'Cam', seconds: 3, outPath: 'b.mp4' });
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.equal(args[args.indexOf('-preset') + 1], 'ultrafast');
  assert.equal(args.includes('-video_size'), false);
  const sized = buildRecordArgs({ platform: 'win32', camera: 'Cam', seconds: 3, width: 1920, height: 1080, outPath: 'b.mp4' });
  assert.equal(sized[sized.indexOf('-video_size') + 1], '1920x1080');
});

test('录像参数：缺 libx264 时换 mpeg4 编码器', () => {
  const args = buildRecordArgs({ platform: 'win32', camera: 'Cam', seconds: 3, encoder: 'mpeg4', outPath: 'c.mp4' });
  assert.equal(args[args.indexOf('-c:v') + 1], 'mpeg4');
});

test('录像参数：时长上限是 10 秒', () => {
  assert.equal(MAX_VIDEO_SECONDS, 10);
});

test('时间预算按录制时长算，至少保留默认超时', () => {
  assert.equal(defaultRecordTimeout(1), 16000);
  assert.equal(defaultRecordTimeout(10), 25000);
});

test('解析 ffmpeg 输出里的时长/尺寸/帧率', () => {
  const text = [
    'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from \'clip.mp4\':',
    '  Duration: 00:00:05.02, start: 0.000000, bitrate: 6810 kb/s',
    '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080, 6810 kb/s, 60 fps, 60 tbr, 15360 tbn',
  ].join('\n');
  assert.deepEqual(parseVideoProbe(text), { seconds: 5.02, width: 1920, height: 1080, fps: 60 });
});

test('解析器对缺字段的输出不瞎猜，只返回能确定的部分', () => {
  assert.deepEqual(parseVideoProbe('no video here'), {});
  assert.deepEqual(parseVideoProbe(''), {});
  assert.deepEqual(parseVideoProbe('  Duration: 00:00:03.10, start: 0.0'), { seconds: 3.1 });
});

test('录像失败的错误说清是设备被占还是尺寸不支持', () => {
  const timeout = recordError({ timedOut: true }, { camera: 'Cam', seconds: 5 }, 25000);
  assert.match(timeout.message, /did not finish recording 5s within 25000ms/);
  assert.match(timeout.message, /another application/);
  const failed = recordError({ code: 1, stderr: 'Could not set video options' }, { camera: 'Cam', seconds: 5, width: 1920, height: 1080 }, 25000);
  assert.match(failed.message, /ffmpeg exited with 1: Could not set video options/);
  assert.match(failed.message, /rejected 1920x1080/);
});
