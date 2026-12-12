import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatListOutput,
  formatRecordOutput,
  listToolSpec,
  recordToolSpec,
  validateRecordArgs,
  formatSnapshotOutput,
  imageRefFromValue,
  pickCamera,
  snapshotToolSpec,
  validateSnapshotArgs,
} from '../src/tool-spec.js';

test('拍照参数：宽高必须成对出现', () => {
  assert.deepEqual(validateSnapshotArgs({ width: 1280 }), ['width and height must be provided together']);
  assert.deepEqual(validateSnapshotArgs({ height: 720 }), ['width and height must be provided together']);
});

test('拍照参数：非整数或超范围的尺寸被拒绝', () => {
  assert.match(validateSnapshotArgs({ width: 12, height: 12 }).join(), /between 16 and 16384/);
  assert.match(validateSnapshotArgs({ width: 1280.5, height: 720 }).join(), /integer/);
  assert.match(validateSnapshotArgs({ width: 20000, height: 20000 }).join(), /between 16 and 16384/);
});

test('拍照参数：空设备名与空路径被拒绝，正常参数通过', () => {
  assert.deepEqual(validateSnapshotArgs({ camera: '   ' }), ['camera must be a non-empty string']);
  assert.deepEqual(validateSnapshotArgs({ path: '' }), ['path must be a non-empty string']);
  assert.deepEqual(validateSnapshotArgs({ camera: 'Cam', width: 640, height: 480, path: './a.jpg' }), []);
  assert.deepEqual(validateSnapshotArgs({}), []);
});

test('选摄像头：精确优先，其次子串，都匹配不到时列出可用清单', () => {
  const cameras = [
    { name: 'Integrated Camera', id: 'Integrated Camera' },
    { name: 'UGREEN Camera 1080P', id: 'UGREEN Camera 1080P' },
  ];
  assert.equal(pickCamera(cameras, undefined).name, 'Integrated Camera');
  assert.equal(pickCamera(cameras, 'ugreen').name, 'UGREEN Camera 1080P');
  assert.equal(pickCamera(cameras, 'Integrated Camera').name, 'Integrated Camera');
  assert.throws(() => pickCamera(cameras, 'usb'), /was not found\. Available cameras: Integrated Camera, UGREEN Camera 1080P/);
});

test('选摄像头：点名不可用名单里的设备时直接说清原因', () => {
  const cameras = [{ name: 'UGREEN Camera 1080P', id: 'UGREEN Camera 1080P' }];
  const excluded = [{ name: 'OBS Virtual Camera', id: 'OBS Virtual Camera' }];
  assert.throws(
    () => pickCamera(cameras, 'obs', excluded),
    /on the unavailable list[\s\S]*Available cameras: UGREEN Camera 1080P/,
  );
  assert.throws(() => pickCamera(cameras, 'nope', excluded), /was not found\. Available cameras/);
});

test('工具描述里写明内置与 OBS 虚拟摄像头不在候选内', () => {
  for (const spec of [listToolSpec(), snapshotToolSpec()]) {
    assert.match(spec.description, /Integrated Camera/);
    assert.match(spec.description, /OBS Virtual Camera/);
    assert.match(spec.description, /external USB camera/);
  }
  assert.match(snapshotToolSpec().parameters.camera.description, /Built-in and virtual cameras \(OBS\) are not selectable/);
});

test('选摄像头：没有设备时给出插上摄像头再重试的动作', () => {
  assert.throws(() => pickCamera([], undefined), /no camera is available/);
});

test('清单渲染带默认摄像头与提示', () => {
  const text = formatListOutput({
    platform: 'win32',
    defaultCamera: 'Integrated Camera',
    cameras: [{ name: 'Integrated Camera', id: 'Integrated Camera' }],
    notes: ['DirectShow reported no video devices: nothing here'],
  });
  assert.equal(text, [
    'platform: win32',
    'default_camera: Integrated Camera',
    'cameras:',
    '- Integrated Camera',
    'note: DirectShow reported no video devices: nothing here',
  ].join('\n'));
});

test('清单为空时说明 none detected', () => {
  assert.match(formatListOutput({ platform: 'linux', cameras: [] }), /cameras: none detected/);
});

test('拍照结果渲染出行宽高、大小与落盘路径', () => {
  const text = formatSnapshotOutput({
    camera: 'UGREEN Camera 1080P',
    path: 'C:\\tmp\\camera-20261105-163012.jpg',
    width: 1920,
    height: 1080,
    bytes: 187_392,
    capturedAt: '2026-11-05T08:30:12.482Z',
    settleMs: 700,
  });
  assert.match(text, /camera: UGREEN Camera 1080P/);
  assert.match(text, /image: 1920x1080 px, 183 KB jpeg/);
  assert.match(text, /captured_at: 2026-11-05T08:30:12.482Z/);
  assert.match(text, /file: C:\\tmp\\camera-20261105-163012\.jpg/);
});

test('图片块引用只带附件字段，收紧掉的字段不会漏出去', () => {
  assert.deepEqual(
    imageRefFromValue({ attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 10, width: 4, height: 2, name: 'f.jpg' }),
    { attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 10, width: 4, height: 2, name: 'f.jpg' },
  );
  assert.deepEqual(
    imageRefFromValue({
      attachmentId: 'a1',
      mediaType: 'image/jpeg',
      bytes: 10,
      width: 4,
      height: 2,
      originalDimensions: { width: 8, height: 4 },
    }),
    { attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 10, width: 4, height: 2, originalDimensions: { width: 8, height: 4 } },
  );
});

test('渲染器给出一个文本块加一个图片块，顺序固定', () => {
  const spec = snapshotToolSpec();
  const blocks = spec.output.render({}, {
    camera: 'Cam',
    path: '/tmp/f.jpg',
    width: 8,
    height: 4,
    bytes: 1024,
    capturedAt: '2026-11-05T08:30:12.482Z',
    settleMs: 0,
    image: { attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 1024, width: 8, height: 4 },
  });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[1].attachment.attachmentId, 'a1');
});

test('同一次拍照不会被并行调度', () => {
  assert.equal(snapshotToolSpec().isConcurrencySafe(), false);
});

test('录像参数：秒数必须在 1 到 10 之间', () => {
  assert.deepEqual(validateRecordArgs({ seconds: 10 }), []);
  assert.deepEqual(validateRecordArgs({ seconds: 1 }), []);
  assert.deepEqual(validateRecordArgs({}), []);
  assert.match(validateRecordArgs({ seconds: 11 }).join(), /between 1 and 10/);
  assert.match(validateRecordArgs({ seconds: 0 }).join(), /between 1 and 10/);
  assert.match(validateRecordArgs({ seconds: '5' }).join(), /between 1 and 10/);
  assert.match(validateRecordArgs({ seconds: Number.NaN }).join(), /between 1 and 10/);
});

test('录像参数：与拍照共用 camera/width/height/path 的校验规则', () => {
  assert.deepEqual(validateRecordArgs({ width: 1920 }), ['width and height must be provided together']);
  assert.deepEqual(validateRecordArgs({ path: '' }), ['path must be a non-empty string']);
  assert.deepEqual(validateRecordArgs({ camera: '  ' }), ['camera must be a non-empty string']);
});

test('录像工具描述写明时长上限与「只看得见封面帧」', () => {
  const spec = recordToolSpec();
  assert.match(spec.description, /up to 10 seconds/);
  assert.match(spec.description, /change over time/i);
  assert.match(spec.description, /poster frame/);
  assert.match(spec.description, /Integrated Camera/);
  assert.match(spec.parameters.seconds.description, /from 1 to 10/);
});

test('录像结果渲染出时长、帧率、编码器与落盘路径', () => {
  const text = formatRecordOutput({
    camera: 'UGREEN Camera 4K',
    path: 'C:\\tmp\\clip-20261111-120000.mp4',
    seconds: 5.02,
    fps: 60,
    width: 1920,
    height: 1080,
    bytes: 4287 * 1024,
    encoder: 'libx264',
    capturedAt: '2026-11-11T04:00:00.000Z',
    posterPath: 'C:\\tmp\\clip-20261111-120000-poster.jpg',
  });
  assert.match(text, /camera: UGREEN Camera 4K/);
  assert.match(text, /video: 5\.02s, 1920x1080 @60fps, 4287 KB mp4 \(libx264\)/);
  assert.match(text, /file: C:\\tmp\\clip-20261111-120000\.mp4/);
  assert.match(text, /poster: C:\\tmp\\clip-20261111-120000-poster\.jpg/);
});

test('没有封面帧时渲染不编造 poster 行', () => {
  const text = formatRecordOutput({
    camera: 'Cam', path: '/tmp/a.mp4', seconds: 2, width: 640, height: 480, bytes: 2048,
    encoder: 'mpeg4', capturedAt: '2026-11-11T04:00:00.000Z',
  });
  assert.equal(text.includes('poster'), false);
  assert.match(text, /video: 2\.00s, 640x480, 2 KB mp4 \(mpeg4\)/);
});

test('录像结果渲染器：有封面帧时给出文本+图片两块，顺序固定', () => {
  const spec = recordToolSpec();
  const value = {
    camera: 'Cam', path: '/tmp/a.mp4', seconds: 1, width: 640, height: 480, bytes: 1024,
    encoder: 'libx264', capturedAt: '2026-11-11T04:00:00.000Z',
    image: { attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 512, width: 640, height: 480 },
  };
  const blocks = spec.output.render({}, value);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[1].type, 'image');
});

test('录像没有封面帧时渲染器只给文本块', () => {
  const spec = recordToolSpec();
  const blocks = spec.output.render({}, {
    camera: 'Cam', path: '/tmp/a.mp4', seconds: 1, width: 640, height: 480, bytes: 1024,
    encoder: 'mpeg4', capturedAt: '2026-11-11T04:00:00.000Z',
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
});

test('录像不会被并行调度（同一台摄像头不能同时被拍照和录像）', () => {
  assert.equal(recordToolSpec().isConcurrencySafe(), false);
});
