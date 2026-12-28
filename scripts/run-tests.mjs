import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testDir = path.join(root, 'test');
const files = fs.readdirSync(testDir)
  .filter(name => name.endsWith('.test.ts'))
  .sort()
  .map(name => path.join('test', name));
if (!files.length) throw new Error('未找到测试文件');

const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', '--test-concurrency=1', ...files, ...process.argv.slice(2)],
  { stdio: 'inherit', cwd: root, windowsHide: true }
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
