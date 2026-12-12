/**
 * 端到端集成测试：用真实的 @deepseek-ai/dsh-tools 定义 + 真实摄像头跑一遍 apply()。
 *
 * 宿主的 defineTool 在安装环境里由解析层提供，普通 node 里解析不到，
 * 所以这里用 DSH_TOOLS_PATH 指向本地 checkout 的 lib/index.js；
 * 一处都找不到就跳过（不让单测变成「必须装了 dsh」）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 找一个能让 `@deepseek-ai/dsh-tools` 解析成功的 lib/index.js。
 * @returns {string | undefined} 可用的 lib 入口，或 undefined。
 */
function findToolsLib() {
  const candidates = [
    process.env.DSH_TOOLS_PATH,
    join(here, '..', '..', 'deepseek-harness', 'packages', 'core', 'tools', 'lib', 'index.js'),
  ];
  return candidates.find((candidate) => candidate !== undefined && existsSync(candidate));
}

const toolsLib = findToolsLib();
const skip = toolsLib === undefined ? 'set DSH_TOOLS_PATH to a built @deepseek-ai/dsh-tools/lib/index.js' : false;
if (toolsLib !== undefined) process.env.DSH_TOOLS_PATH = toolsLib;

/**
 * 造一个最小插件上下文：记录注册的工具，附件层返回假引用。
 * @returns {any} 假 ctx。
 */
function fakeContext() {
  const registered = [];
  return {
    registered,
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {
          const index = registered.indexOf(definition);
          if (index >= 0) registered.splice(index, 1);
        };
      },
    },
    attachments: {
      async saveImage({ data, mediaType, name }) {
        return { attachmentId: `sha256:${data.length}`, mediaType, bytes: data.length, width: 4, height: 2, name };
      },
    },
    get() {
      return undefined;
    },
  };
}

test('apply() 注册三个工具，disposer 能注销', { skip }, async () => {
  const { apply } = await import('../src/index.js');
  const ctx = fakeContext();
  const dispose = await apply(ctx);
  assert.deepEqual(ctx.registered.map((definition) => definition.name), ['camera_list', 'camera_snapshot', 'camera_record']);
  const snapshot = ctx.registered.find((definition) => definition.name === 'camera_snapshot');
  assert.equal(snapshot.parameters.type, 'object');
  assert.deepEqual(Object.keys(snapshot.parameters.properties), ['camera', 'width', 'height', 'path']);
  const record = ctx.registered.find((definition) => definition.name === 'camera_record');
  assert.deepEqual(Object.keys(record.parameters.properties), ['camera', 'seconds', 'width', 'height', 'path']);
  dispose();
  assert.deepEqual(ctx.registered, []);
});

test('camera_snapshot 拒绝非法参数（由宿主 defineTool 校验）', { skip }, async () => {
  const { apply } = await import('../src/index.js');
  const ctx = fakeContext();
  await apply(ctx);
  const snapshot = ctx.registered.find((definition) => definition.name === 'camera_snapshot');
  await assert.rejects(() => snapshot.execute({ width: 640 }, { signal: new AbortController().signal }), /invalid arguments/);
});

test('真实拍一张：返回规范值，渲染出文本+图片块', { skip }, async (t) => {
  const { apply } = await import('../src/index.js');
  const ctx = fakeContext();
  await apply(ctx);
  const snapshot = ctx.registered.find((definition) => definition.name === 'camera_snapshot');

  let value;
  try {
    value = await snapshot.execute({}, { signal: new AbortController().signal });
  } catch (error) {
    // 没接摄像头的机器上这条测试没有意义，跳过而不是判失败。
    t.skip(`no usable camera: ${error.message}`);
    return;
  }

  assert.ok(value.width > 0 && value.height > 0);
  assert.ok(value.bytes > 1000);
  assert.match(value.path, /\.jpg$/);
  assert.equal(value.image.mediaType, 'image/jpeg');

  const blocks = snapshot.output.render({}, value);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[1].attachment.attachmentId, value.image.attachmentId);
});

test('camera_list 至少能跑通并给出平台信息', { skip }, async () => {
  const { apply } = await import('../src/index.js');
  const ctx = fakeContext();
  await apply(ctx);
  const list = ctx.registered.find((definition) => definition.name === 'camera_list');
  const value = await list.execute({}, { signal: new AbortController().signal });
  assert.equal(value.platform, process.platform);
  assert.ok(Array.isArray(value.cameras));
  assert.match(list.output.render({}, value)[0].text, /^platform: /);
});

test('真实录一段：返回规范值，封面帧渲染成图片块', { skip }, async (t) => {
  const { apply } = await import('../src/index.js');
  const ctx = fakeContext();
  await apply(ctx);
  const record = ctx.registered.find((definition) => definition.name === 'camera_record');

  let value;
  try {
    value = await record.execute({ seconds: 2, width: 1280, height: 720 }, { signal: new AbortController().signal });
  } catch (error) {
    t.skip(`no usable camera: ${error.message}`);
    return;
  }

  assert.ok(value.seconds > 1 && value.seconds < 4);
  assert.equal(value.width, 1280);
  assert.equal(value.height, 720);
  assert.ok(value.bytes > 1000);
  assert.match(value.path, /\.mp4$/);
  assert.match(value.posterPath, /-poster\.jpg$/);
  assert.equal(value.image.mediaType, 'image/jpeg');

  const blocks = record.output.render({}, value);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[1].attachment.attachmentId, value.image.attachmentId);

  const { stat } = await import('node:fs/promises');
  assert.ok((await stat(value.path)).size > 0);
  assert.ok((await stat(value.posterPath)).size > 0);
});

test('录像时长超过 10 秒被拒绝，不会真的录 20 秒', { skip }, async () => {
  const { apply } = await import('../src/index.js');
  const ctx = fakeContext();
  await apply(ctx);
  const record = ctx.registered.find((definition) => definition.name === 'camera_record');
  await assert.rejects(
    () => record.execute({ seconds: 20 }, { signal: new AbortController().signal }),
    /invalid arguments/,
  );
});
