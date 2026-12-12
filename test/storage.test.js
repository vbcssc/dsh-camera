import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultSaveDir,
  resolveSavePath,
  snapshotFileName,
  uniquePath,
} from '../src/storage.js';

test('文件名带日期与时间，同一天不同时刻不撞名', () => {
  assert.equal(snapshotFileName(new Date(2026, 10, 5, 16, 30, 12)), 'camera-20261105-163012.jpg');
  assert.equal(snapshotFileName(new Date(2026, 0, 1, 0, 0, 3)), 'camera-20260101-000003.jpg');
});

test('默认目录优先 DSH_CAMERA_DIR，其次 $DSH_HOME/cache/camera', () => {
  assert.equal(defaultSaveDir({ DSH_CAMERA_DIR: 'D:\\shots' }), 'D:\\shots');
  assert.equal(defaultSaveDir({ DSH_HOME: 'D:\\dsh' }), join('D:\\dsh', 'cache', 'camera'));
  assert.match(defaultSaveDir({}), /camera$/);
});

test('撞名时自动追加序号，不覆盖已有照片', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-camera-test-'));
  try {
    const first = await uniquePath(directory, 'camera-20261105-163012.jpg');
    assert.equal(first, join(directory, 'camera-20261105-163012.jpg'));
    await writeFile(first, 'x');
    const second = await uniquePath(directory, 'camera-20261105-163012.jpg');
    assert.equal(second, join(directory, 'camera-20261105-163012-2.jpg'));
    await writeFile(second, 'x');
    const third = await uniquePath(directory, 'camera-20261105-163012.jpg');
    assert.equal(third, join(directory, 'camera-20261105-163012-3.jpg'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('没给路径时落到默认目录，并创建目录', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-camera-default-'));
  try {
    const target = await resolveSavePath({
      cwd: directory,
      now: new Date(2026, 10, 5, 16, 30, 12),
      env: { DSH_CAMERA_DIR: join(directory, 'shots') },
    });
    assert.equal(target, join(directory, 'shots', 'camera-20261105-163012.jpg'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('相对路径按会话目录解析，指向目录时补文件名', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-camera-rel-'));
  try {
    const now = new Date(2026, 10, 5, 16, 30, 12);
    assert.equal(
      await resolveSavePath({ requested: './shots/frame.jpg', cwd: directory, now }),
      join(directory, 'shots', 'frame.jpg'),
    );
    assert.equal(
      await resolveSavePath({ requested: './shots', cwd: directory, now }),
      join(directory, 'shots', 'camera-20261105-163012.jpg'),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('录像文件名是 clip-*.mp4，且沿用同一套重名避让', async () => {
  const { mkdtemp, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { writeFile } = await import('node:fs/promises');
  const { clipFileName, resolveSavePath } = await import('../src/storage.js');

  assert.equal(clipFileName(new Date(2026, 10, 11, 12, 0, 0)), 'clip-20261111-120000.mp4');

  const dir = await mkdtemp(join(tmpdir(), 'dsh-camera-clip-'));
  const now = new Date(2026, 10, 11, 12, 0, 0);
  // 指向已存在的目录时自动补文件名，并沿用同一套 -2/-3 重名避让。
  const first = await resolveSavePath({ requested: dir, cwd: dir, now, fileName: clipFileName });
  await writeFile(first, 'x');
  const second = await resolveSavePath({ requested: dir, cwd: dir, now, fileName: clipFileName });
  await writeFile(second, 'x');
  const third = await resolveSavePath({ requested: dir, cwd: dir, now, fileName: clipFileName });
  assert.match(first, /clip-20261111-120000\.mp4$/);
  assert.match(second, /clip-20261111-120000-2\.mp4$/);
  assert.match(third, /clip-20261111-120000-3\.mp4$/);
  assert.deepEqual((await readdir(dir)).sort(), ['clip-20261111-120000-2.mp4', 'clip-20261111-120000.mp4']);
});
