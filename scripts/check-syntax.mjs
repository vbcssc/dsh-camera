/**
 * 语法自检：每个 src 与 test 下的 ESM 文件都过一遍 `node --check`。
 * 插件的安装发生在用户 profile 里，坏了不好回滚，所以发布前先自己兜一次。
 */

import { readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 逐个文件跑 node --check，失败即退出非零。
 * @returns {Promise<void>} 全部通过时无返回。
 */
async function main() {
  const files = [];
  for (const directory of ['src', 'test', 'scripts']) {
    for (const entry of await readdir(join(root, directory))) {
      if (entry.endsWith('.mjs') || entry.endsWith('.js')) files.push(join(root, directory, entry));
    }
  }
  for (const file of files) {
    await run(process.execPath, ['--check', file]);
    console.log(`ok ${file.slice(root.length + 1)}`);
  }
}

await main();
