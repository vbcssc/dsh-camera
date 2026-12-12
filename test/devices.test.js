import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UNAVAILABLE_CAMERAS,
  isUnavailableCamera,
  parseAvfoundationDevices,
  parseDshowDevices,
  partitionCameras,
  parseV4l2CtlDevices,
} from '../src/devices.js';

const DSHOW_OUTPUT = [
  '[dshow @ 000002d3ffb87e80] "Integrated Camera" (video)',
  '[dshow @ 000002d3ffb87e80]   Alternative name "@device_pnp_\\\\?\\usb#vid_30c9&pid_00a9#{65e8773d}"',
  '[dshow @ 000002d3ffb87e80] "UGREEN Camera 1080P" (video)',
  '[dshow @ 000002d3ffb87e80]   Alternative name "@device_pnp_\\\\?\\usb#vid_0c45&pid_636b#{65e8773d}"',
  '[dshow @ 000002d3ffb87e80] "OBS Virtual Camera" (none)',
  '[dshow @ 000002d3ffb87e80] "麦克风 (UGREEN Camera 1080P Audio)" (audio)',
  'Error opening input file dummy.',
].join('\r\n');

test('DirectShow 清单只保留带 (video)/(audio) 的真设备名', () => {
  assert.deepEqual(parseDshowDevices(DSHOW_OUTPUT), [
    { name: 'Integrated Camera', id: 'Integrated Camera', kind: 'video' },
    { name: 'UGREEN Camera 1080P', id: 'UGREEN Camera 1080P', kind: 'video' },
    { name: '麦克风 (UGREEN Camera 1080P Audio)', id: '麦克风 (UGREEN Camera 1080P Audio)', kind: 'audio' },
  ]);
});

test('DirectShow 重复条目只出现一次', () => {
  const duplicated = [
    '[dshow @ 1] "Cam" (video)',
    '[dshow @ 1] "Cam" (video)',
  ].join('\n');
  assert.deepEqual(parseDshowDevices(duplicated), [{ name: 'Cam', id: 'Cam', kind: 'video' }]);
});

test('AVFoundation 清单按视频/音频分段识别', () => {
  const output = [
    '[AVFoundation indev @ 0x7f] AVFoundation video devices:',
    '[AVFoundation indev @ 0x7f] [0] FaceTime HD Camera',
    '[AVFoundation indev @ 0x7f] [1] Capture screen 0',
    '[AVFoundation indev @ 0x7f] AVFoundation audio devices:',
    '[AVFoundation indev @ 0x7f] [0] MacBook Pro Microphone',
  ].join('\n');
  assert.deepEqual(parseAvfoundationDevices(output), [
    { name: 'FaceTime HD Camera', id: '0', kind: 'video' },
    { name: 'Capture screen 0', id: '1', kind: 'video' },
    { name: 'MacBook Pro Microphone', id: '0', kind: 'audio' },
  ]);
});

test('v4l2-ctl 清单取每台设备第一个 /dev/videoN 节点', () => {
  const output = [
    'Integrated Camera (usb-0000:00:14.0-1):',
    '\t/dev/video0',
    '\t/dev/video1',
    '',
    'USB Camera (usb-0000:00:14.0-2):',
    '\t/dev/video2',
  ].join('\n');
  assert.deepEqual(parseV4l2CtlDevices(output), [
    { name: 'Integrated Camera (usb-0000:00:14.0-1)', id: '/dev/video0', kind: 'video' },
    { name: 'USB Camera (usb-0000:00:14.0-2)', id: '/dev/video2', kind: 'video' },
  ]);
});

test('空输出不抛错，只是没有设备', () => {
  assert.deepEqual(parseDshowDevices(''), []);
  assert.deepEqual(parseAvfoundationDevices(''), []);
  assert.deepEqual(parseV4l2CtlDevices(''), []);
});

test('不可用名单命中内置摄像头与 OBS 虚拟摄像头，不误伤 USB 摄像头', () => {
  assert.deepEqual(DEFAULT_UNAVAILABLE_CAMERAS, ['integrated camera', 'obs virtual camera']);
  assert.equal(isUnavailableCamera({ name: 'Integrated Camera' }), true);
  assert.equal(isUnavailableCamera({ name: 'OBS Virtual Camera' }), true);
  assert.equal(isUnavailableCamera({ name: 'obs virtual camera (2)' }), true);
  assert.equal(isUnavailableCamera({ name: 'UGREEN Camera 1080P' }), false);
  assert.equal(isUnavailableCamera({ name: 'USB2.0 HD UVC WebCam' }), false);
  assert.equal(isUnavailableCamera({ name: '' }), false);
});

test('不可用名单可按需覆盖，空名单表示全部保留', () => {
  assert.equal(isUnavailableCamera({ name: 'Integrated Camera' }, []), false);
  assert.equal(isUnavailableCamera({ name: 'FaceTime HD Camera' }, ['facetime']), true);
  assert.equal(isUnavailableCamera({ name: 'FaceTime HD Camera' }, [' ', '']), false);
});

test('拆分清单保持原顺序，并各自收集', () => {
  const cameras = [
    { name: 'Integrated Camera', id: 'Integrated Camera' },
    { name: 'UGREEN Camera 1080P', id: 'UGREEN Camera 1080P' },
    { name: 'OBS Virtual Camera', id: 'OBS Virtual Camera' },
  ];
  assert.deepEqual(partitionCameras(cameras), {
    usable: [{ name: 'UGREEN Camera 1080P', id: 'UGREEN Camera 1080P' }],
    excluded: [
      { name: 'Integrated Camera', id: 'Integrated Camera' },
      { name: 'OBS Virtual Camera', id: 'OBS Virtual Camera' },
    ],
  });
});
