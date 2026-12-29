import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'scripts/package-plugin.mjs');
const { crc32, createUtf8Zip, extractUtf8Zip, listZipEntries } = await import(new URL('../scripts/zip.mjs', import.meta.url).href);
const { replaceBundle, verifyExistingBundle } = await import(new URL('../scripts/package-plugin.mjs', import.meta.url).href);
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const pkg = readJson(path.join(root, 'package.json'));
const tools = ['codex_ask', 'codex_cancel_task', 'codex_code', 'codex_status', 'codex_wait'];
const windows = { skip: process.platform !== 'win32' };

function temporaryOutput(t: TestContext): string {
  const temp = fs.realpathSync(tmpdir());
  const output = fs.mkdtempSync(path.join(temp, 'codex-for-agy 打包 '));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(output)), temp);
    fs.rmSync(output, { recursive: true, force: true, maxRetries: 3 });
  });
  return output;
}

function zipFixture(t: TestContext) {
  const output = temporaryOutput(t);
  const directory = path.join(output, 'pkg');
  const zip = path.join(output, 'stage.zip');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'file'), 'new');
  createUtf8Zip(output, 'pkg', zip);
  const bytes = fs.readFileSync(zip);
  const end = bytes.length - 22;
  const cdStart = bytes.readUInt32LE(end + 16);
  // 写入顺序固定为 pkg/ 和 pkg/file，跳过首条目录记录。
  const central = cdStart + 46 + bytes.readUInt16LE(cdStart + 28);
  const local = bytes.readUInt32LE(central + 42);
  const data = local + 30 + bytes.readUInt16LE(local + 26);
  const reject = (edit: (copy: Buffer) => void, reason: RegExp) => {
    const copy = Buffer.from(bytes);
    edit(copy);
    fs.writeFileSync(zip, copy);
    assert.throws(() => extractUtf8Zip(zip, path.join(output, 'unpack')), reason);
  };
  return { output, directory, zip, bytes, end, cdStart, central, local, data, reject };
}

test('ZIP 拒绝截断的 EOCD、越界的中心目录及本地头', t => {
  const { zip, bytes, end, central, local, reject } = zipFixture(t);
  assert.deepEqual(listZipEntries(zip), new Set(['pkg/', 'pkg/file']));
  for (const length of [0, 21, bytes.length - 1]) {
    fs.writeFileSync(zip, bytes.subarray(0, length));
    assert.throws(() => listZipEntries(zip), /ZIP/);
  }
  reject(b => b.writeUInt16LE(1, end + 20), /EOCD/);
  reject(b => b.writeUInt32LE(0xffffffff, end + 16), /中心目录/);
  reject(b => b.writeUInt32LE(1, end + 12), /中心目录/);
  reject(b => b.writeUInt16LE(0xffff, central + 30), /中心目录/);
  reject(b => b.writeUInt32LE(central - 1, central + 42), /本地/);
  reject(b => b.writeUInt16LE(0xffff, local + 28), /本地/);
});

test('ZIP 跳过注释内长度吻合但结构错误的伪 EOCD', t => {
  const { zip, bytes, end } = zipFixture(t);
  const fake = Buffer.alloc(22);
  fake.writeUInt32LE(0x06054b50);
  fake.writeUInt16LE(1, 8);
  fake.writeUInt16LE(1, 10);
  fake.writeUInt32LE(bytes.length, 12);
  bytes.writeUInt16LE(fake.length, end + 20);
  fs.writeFileSync(zip, Buffer.concat([bytes, fake]));
  assert.deepEqual(listZipEntries(zip), new Set(['pkg/', 'pkg/file']));
});

for (const length of [12, 16]) {
  test('ZIP 严格核验 bit-3 的 ' + length + ' 字节数据描述符和本地头', t => {
    const { zip, output, bytes, cdStart, central, local, end } = zipFixture(t);
    const descriptor = Buffer.alloc(length);
    if (length === 16) descriptor.writeUInt32LE(0x08074b50);
    bytes.copy(descriptor, length - 12, central + 16, central + 28);
    bytes.writeUInt16LE(0x0808, local + 6);
    bytes.writeUInt16LE(0x0808, central + 8);
    bytes.writeUInt32LE(cdStart + length, end + 16);
    const archive = Buffer.concat([bytes.subarray(0, cdStart), descriptor, bytes.subarray(cdStart)]);
    for (const zero of [false, true]) {
      if (zero) archive.fill(0, local + 14, local + 26);
      fs.writeFileSync(zip, archive);
      const dest = path.join(output, 'unpack-' + zero);
      extractUtf8Zip(zip, dest);
      assert.equal(fs.readFileSync(path.join(dest, 'pkg/file'), 'utf8'), 'new');
    }
    for (const pos of [local + 22, ...Array.from({ length: length / 4 }, (_, i) => cdStart + i * 4)]) {
      const bad = Buffer.from(archive);
      bad[pos] ^= 1;
      fs.writeFileSync(zip, bad);
      assert.throws(() => listZipEntries(zip), /本地|描述符/);
    }
    const truncated = Buffer.concat([archive.subarray(0, cdStart + length - 1), bytes.subarray(cdStart)]);
    truncated.writeUInt32LE(cdStart + length - 1, truncated.length - 6);
    fs.writeFileSync(zip, truncated);
    assert.throws(() => listZipEntries(zip), /越界|描述符/);
  });
}

test('Windows tar.exe -acf 生成的旧版 bit-3 包能通过同版本覆盖预检', windows, t => {
  const { directory, output } = zipFixture(t);
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, main: pkg.main }));
  execFileSync('tar.exe', ['-acf', 'pkg.zip', 'pkg'], { cwd: output, windowsHide: true });
  const archive = directory + '.zip';
  const bytes = fs.readFileSync(archive);
  assert.ok(bytes.includes(Buffer.from([0x50, 0x4b, 0x07, 0x08])));
  assert.ok(listZipEntries(archive).has('pkg/file'));
  verifyExistingBundle(output, 'pkg', pkg);
});

test('ZIP 校验本地与中心目录的文件名、压缩方式、长度和实际内容 CRC32', t => {
  const { local, central, cdStart, data, reject } = zipFixture(t);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  reject(b => { b[local + 30] ^= 1; }, /文件名/);
  reject(b => b.writeUInt16LE(0, local + 8), /压缩方式/);
  reject(b => { b.writeUInt16LE(99, local + 8); b.writeUInt16LE(99, central + 10); }, /压缩方式/);
  reject(b => { b[local + 18] ^= 1; }, /长度/);
  reject(b => { b[local + 14] ^= 1; b[central + 16] ^= 1; }, /CRC32/);
  reject(b => { b.writeUInt32LE(4, local + 22); b.writeUInt32LE(4, central + 24); }, /长度/);
  for (const length of [cdStart - data - 1, cdStart - data + 1]) {
    reject(b => { b.writeUInt32LE(length, local + 18); b.writeUInt32LE(length, central + 20); }, /截断|长度|越界/);
  }
  // 空 deflate 流后仍有多余字节，解码器可正常结束，但没有消费全部声明的压缩数据。
  reject(b => b.writeUInt16LE(0x0003, data), /压缩长度/);
});

test('ZIP 支持 store 并拒绝截断的未压缩内容', t => {
  const { output, zip, bytes, local, central, cdStart, data, reject } = zipFixture(t);
  const raw = bytes.subarray(data, cdStart);
  for (const [method, crc, size] of [[local + 8, local + 14, local + 22], [central + 10, central + 16, central + 24]]) {
    bytes.writeUInt16LE(0, method);
    bytes.writeUInt32LE(crc32(raw), crc);
    bytes.writeUInt32LE(raw.length, size);
  }
  fs.writeFileSync(zip, bytes);
  extractUtf8Zip(zip, path.join(output, 'store'));
  assert.deepEqual(fs.readFileSync(path.join(output, 'store/pkg/file')), raw);
  reject(b => { b.writeUInt32LE(raw.length - 1, local + 18); b.writeUInt32LE(raw.length - 1, central + 20); }, /长度/);
});

test('ZIP 拒绝越界路径、内部回退和符号链接条目', t => {
  const { output, central, local, reject } = zipFixture(t);
  for (const name of ['../x.txt', '..\\x.txt', 'pkg/../x']) {
    reject(b => { b.write(name, local + 30); b.write(name, central + 46); }, /路径/);
  }
  reject(b => b.writeUInt32LE(0xa1ff0000, central + 38), /链接/);
  assert.equal(fs.existsSync(path.join(output, 'x.txt')), false);
});

test('ZIP 拒绝文件名与 DOS 或 Unix 目录属性矛盾的条目', t => {
  const { central, reject } = zipFixture(t);
  for (const attributes of [0x10, 0x41ed0000]) reject(b => b.writeUInt32LE(attributes, central + 38), /目录/);
});

test('ZIP 读取时拒绝同名、大小写、文件目录和两种顺序的父路径冲突', t => {
  const { output, directory, zip } = zipFixture(t);
  for (const folder of ['data', 'next']) fs.mkdirSync(path.join(directory, folder));
  fs.writeFileSync(path.join(directory, 'data/child'), 'child');
  fs.writeFileSync(path.join(directory, 'aaaa'), 'first');
  fs.writeFileSync(path.join(directory, 'zzzz'), 'end');
  createUtf8Zip(output, 'pkg', zip);
  const bytes = fs.readFileSync(zip);
  for (const [from, to] of [['pkg/next/', 'pkg/DATA/'], ['pkg/next/', 'pkg/data/'], ['pkg/zzzz', 'pkg/file'],
    ['pkg/file', 'pkg/data'], ['pkg/data/child', 'pkg/file/child'], ['pkg/zzzz', 'pkg/DATA'],
    ['pkg/data/child', 'pkg/DATA/child'], ['pkg/data/child', 'pkg/AAAA/child']]) {
    const bad = Buffer.from(bytes);
    assert.equal(from.length, to.length);
    assert.ok(bad.indexOf(from) >= 0 && bad.indexOf(from) !== bad.lastIndexOf(from));
    bad.write(to, bad.lastIndexOf(from));
    bad.write(to, bad.indexOf(from));
    fs.writeFileSync(zip, bad);
    assert.throws(() => listZipEntries(zip), /冲突|重复/, from + ' -> ' + to);
  }
});

test('ZIP 创建时同样拒绝重复或大小写冲突的条目，不覆盖原包', t => {
  const { output, directory, zip, bytes } = zipFixture(t);
  const [file] = fs.readdirSync(directory, { withFileTypes: true });
  const duplicate = Object.assign(Object.create(file), { name: process.platform === 'win32' ? 'FILE' : file.name });
  const readdir = t.mock.method(fs, 'readdirSync', () => [file, duplicate]);
  try { assert.throws(() => createUtf8Zip(output, 'pkg', zip), /冲突|重复/); }
  finally { readdir.mock.restore(); }
  assert.deepEqual(fs.readFileSync(zip), bytes);
});

test('ZIP 不经由现有目录链接写入或读取文件', t => {
  const { output, zip } = zipFixture(t);
  const target = path.join(output, 'target');
  const outside = path.join(output, 'outside');
  fs.mkdirSync(target);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(target, 'pkg'), 'junction');
  assert.throws(() => extractUtf8Zip(zip, target), /链接/);
  assert.throws(() => createUtf8Zip(target, 'pkg', zip), /链接/);
  assert.throws(() => createUtf8Zip(target, 'pkg/sub', zip), /链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

for (const failure of ['解压校验', '目录重命名', '压缩包重命名']) {
  test('打包在' + failure + '失败时保留原目录和 ZIP 并清理临时目录', t => {
    const { output, directory, zip, bytes, local, central } = zipFixture(t);
    const oldZip = directory + '.zip';
    fs.writeFileSync(path.join(directory, 'file'), 'old');
    createUtf8Zip(output, 'pkg', oldZip);
    const original = fs.readFileSync(oldZip);
    const before = fs.readdirSync(output);
    if (failure === '解压校验') {
      bytes[local + 14] ^= 1;
      bytes[central + 16] ^= 1;
      fs.writeFileSync(zip, bytes);
    } else {
      const rename = fs.renameSync;
      const destination = failure === '目录重命名' ? directory : oldZip;
      let injected = false;
      t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (!injected && to === destination) {
          injected = true;
          throw new Error('模拟重命名失败');
        }
        rename(from, to);
      });
    }
    assert.throws(() => replaceBundle(zip, directory), failure === '解压校验' ? /CRC32/ : /模拟重命名失败/);
    assert.equal(fs.readFileSync(path.join(directory, 'file'), 'utf8'), 'old');
    assert.deepEqual(fs.readFileSync(oldZip), original);
    assert.deepEqual(fs.readdirSync(output), before);
  });
}

test('交错替换只允许锁持有者切换目录，失败者不删除其他进程的锁', t => {
  const { output, directory, zip } = zipFixture(t);
  const lock = path.join(output, '.pkg.lock');
  const other = path.join(output, 'other.zip');
  fs.copyFileSync(zip, other);
  let checked = false;
  replaceBundle(zip, directory, () => {
    assert.ok(fs.existsSync(lock));
    assert.throws(() => replaceBundle(other, directory), (e: Error) => e.message.includes(lock));
    assert.ok(fs.existsSync(lock));
    checked = true;
  });
  assert.equal(checked, true);
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readFileSync(directory + '.zip'), fs.readFileSync(other));
});

for (const change of ['额外文件', '替换目录']) {
  test('打包预检后出现' + change + '时锁内复检拒绝覆盖', t => {
    const { output, directory, zip } = zipFixture(t);
    const metadata = path.join(directory, 'package.json');
    fs.writeFileSync(metadata, JSON.stringify({ name: pkg.name, version: pkg.version, main: pkg.main }));
    const archive = directory + '.zip';
    createUtf8Zip(output, 'pkg', archive);
    const original = fs.readFileSync(archive);
    verifyExistingBundle(output, 'pkg', pkg);
    if (change === '替换目录') {
      fs.renameSync(directory, path.join(output, 'previous'));
      fs.mkdirSync(directory);
      fs.writeFileSync(metadata, JSON.stringify({ name: 'user-project' }));
    }
    const keep = path.join(directory, 'keep');
    fs.writeFileSync(keep, 'user');
    const lock = path.join(output, '.pkg.lock');
    assert.throws(() => replaceBundle(zip, directory, () => {
      assert.ok(fs.existsSync(lock));
      verifyExistingBundle(output, 'pkg', pkg);
    }), change === '额外文件' ? /额外文件/ : /已有目录不是本版本/);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'user');
    assert.deepEqual(fs.readFileSync(archive), original);
    assert.equal(fs.existsSync(lock), false);
  });
}

test('锁内拒绝目录和 ZIP 位置的链接，保留原目标', t => {
  const { output, directory, zip } = zipFixture(t);
  const target = path.join(output, 'target');
  fs.mkdirSync(target);
  for (const dest of [directory + '.zip', path.join(output, 'pkg-link')]) {
    fs.symlinkSync(target, dest, 'junction');
  }
  assert.throws(() => replaceBundle(zip, directory), /拒绝覆盖/);
  assert.equal(fs.lstatSync(directory + '.zip').isSymbolicLink(), true);
  const linked = path.join(output, 'pkg-link');
  const original = path.join(output, 'original');
  fs.renameSync(directory, original);
  fs.renameSync(linked, directory);
  assert.throws(() => replaceBundle(zip, directory), /拒绝覆盖.*目录/);
  assert.equal(fs.lstatSync(directory).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('新目录切换和旧目录恢复均失败时保留同级备份并报告路径', t => {
  const { output, directory, zip } = zipFixture(t);
  fs.writeFileSync(path.join(directory, 'file'), 'old');
  createUtf8Zip(output, 'pkg', directory + '.zip');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === directory) throw new Error('目标持续被占用');
    rename(from, to);
  });
  assert.throws(() => replaceBundle(zip, directory), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    const backups = fs.readdirSync(output).filter(name => name.endsWith('.backup'));
    assert.equal(backups.length, 1);
    const backup = path.join(output, backups[0]);
    assert.ok(error.message.includes(backup));
    assert.equal(fs.readFileSync(path.join(backup, 'file'), 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(output).sort(), [backups[0], 'pkg.zip', 'stage.zip'].sort());
    return true;
  });
});

test('恢复和清理同时失败仍报告两类错误、可恢复备份路径并释放锁', t => {
  const { output, directory, zip } = zipFixture(t);
  fs.writeFileSync(path.join(directory, 'file'), 'old');
  const rename = fs.renameSync, remove = fs.rmSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === directory) throw new Error('rename failed');
    rename(from, to);
  });
  const cleanup = t.mock.method(fs, 'rmSync', (...args: Parameters<typeof remove>) => {
    if (path.basename(String(args[0])).startsWith('.unpack-')) throw new Error('cleanup failed');
    remove(...args);
  });
  try {
    assert.throws(() => replaceBundle(zip, directory), (e: unknown) => {
      assert.ok(e instanceof AggregateError);
      const backup = fs.readdirSync(output).find(name => name.endsWith('.backup'))!;
      assert.ok(e.message.includes(path.join(output, backup)));
      assert.match(e.message, /恢复发布目录失败/);
      assert.ok(e.errors.some(error => String(error).includes('cleanup failed')));
      assert.equal(fs.readFileSync(path.join(output, backup, 'file'), 'utf8'), 'old');
      return true;
    });
    assert.equal(fs.existsSync(path.join(output, '.pkg.lock')), false);
  } finally { cleanup.mock.restore(); }
});

test('复检失败且锁已被替换时保留新锁和主错误', t => {
  const { output, directory, zip } = zipFixture(t);
  const lock = path.join(output, '.pkg.lock');
  assert.throws(() => replaceBundle(zip, directory, () => {
    fs.renameSync(lock, lock + '.old');
    fs.writeFileSync(lock, 'other');
    throw new Error('复检失败');
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /复检失败/);
    assert.ok(error.message.includes(lock));
    return true;
  });
  assert.equal(fs.readFileSync(lock, 'utf8'), 'other');
});

test('目录及 ZIP 切换完成后备份清理失败只警告残留路径', t => {
  const { output, directory, zip, bytes } = zipFixture(t);
  fs.writeFileSync(path.join(directory, 'file'), 'old');
  const remove = fs.rmSync;
  const cleanup = t.mock.method(fs, 'rmSync', (...args: Parameters<typeof remove>) => {
    if (String(args[0]).endsWith('.backup')) throw new Error('backup busy');
    remove(...args);
  });
  const warning = t.mock.method(console, 'error', () => {});
  try { replaceBundle(zip, directory); }
  finally { cleanup.mock.restore(); }
  const backup = fs.readdirSync(output).find(name => name.endsWith('.backup'))!;
  assert.ok(warning.mock.calls.some(call => call.arguments.join(' ').includes(path.join(output, backup))));
  assert.equal(fs.readFileSync(path.join(output, backup, 'file'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(directory, 'file'), 'utf8'), 'new');
  assert.deepEqual(fs.readFileSync(directory + '.zip'), bytes);
  assert.equal(fs.existsSync(path.join(output, '.pkg.lock')), false);
});

test('通过 Junction 调用打包脚本仍进入参数校验', windows, t => {
  const output = temporaryOutput(t);
  const linked = path.join(output, 'scripts');
  fs.symlinkSync(path.dirname(script), linked, 'junction');
  const result = spawnSync(process.execPath, [path.join(linked, path.basename(script)), '--invalid'],
    { encoding: 'utf8', windowsHide: true, cwd: output });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /用法：node scripts/);
});

test('原生插件与服务版本一致，技能覆盖五个工具并配置后台主动唤醒，运行入口相对插件根目录', () => {
  const plugin = path.join(root, 'plugin');
  const manifest = readJson(path.join(plugin, 'plugin.json'));
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(readJson(path.join(plugin, 'mcp_config.json')), {
    mcpServers: {
      codex: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/dist/index.js'],
        timeoutSeconds: -1,
        tools: { codex_wait: { background: 'always' } }
      }
    }
  });
  const skill = fs.readFileSync(path.join(plugin, 'skills/codex/SKILL.md'), 'utf8');
  assert.match(skill, /^name: codex$/m);
  for (const name of tools) assert.ok(skill.includes(name), name);
  const collab = fs.readFileSync(path.join(plugin, 'skills/codex-完美协作/SKILL.md'), 'utf8');
  assert.match(collab, /^name: codex-完美协作$/m);
  assert.ok(collab.includes('codex_wait'));
  assert.ok(collab.includes('BLOCKED_PRECONDITION'));
  const templates = fs.readFileSync(path.join(plugin, 'skills/codex-完美协作/references/templates.md'), 'utf8');
  assert.ok(templates.includes('Codex Brief'));
});

test('打包遇到同名用户目录时保留原文件', windows, t => {
  const output = temporaryOutput(t);
  const old = path.join(output, `${pkg.name}-plugin-${pkg.version}`);
  fs.mkdirSync(old);
  const file = path.join(old, 'package.json');
  fs.writeFileSync(file, '{"name":"other-project"}');
  const result = spawnSync(process.execPath, [script, '--output-dir', output], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /已有目录不是本版本发布产物/);
  assert.equal(readJson(file).name, 'other-project');
});

test('原生插件 ZIP 脱离仓库启动，列出五个工具并通过模拟 Codex 执行只读、编码、后台等待和状态查询', windows, async t => {
  const output = temporaryOutput(t);
  if ([pkg.main, 'dist/tasks/worker.js', 'dist/shared/env.js'].some(file => !fs.existsSync(path.join(root, file)))) {
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'],
      { cwd: root, windowsHide: true });
  }
  const result = JSON.parse(execFileSync(process.execPath, [script, '--output-dir', output], {
    cwd: output, windowsHide: true, encoding: 'utf8'
  }));
  assert.equal(result.bundles.length, 1);
  // 验证包含中文技能目录的 UTF-8 ZIP 支持同版本重复打包覆盖校验。
  const repacked = JSON.parse(execFileSync(process.execPath, [script, '--output-dir', output], {
    cwd: output, windowsHide: true, encoding: 'utf8'
  }));
  assert.equal(repacked.bundles.length, 1);
  const plugin = path.join(output, `${pkg.name}-plugin-${pkg.version}`);
  assert.deepEqual(repacked.bundles[0], { directory: plugin, zip: plugin + '.zip', bytes: fs.statSync(plugin + '.zip').size });
  assert.deepEqual(fs.readdirSync(output).sort(), [path.basename(plugin), path.basename(plugin) + '.zip']);
  assert.ok(fs.statSync(path.join(plugin, 'dist/shared/env.js')).size > 0);
  const standalone = path.join(output, `${pkg.name}-mcp-${pkg.version}`);
  assert.equal(fs.existsSync(standalone), false);
  assert.equal(fs.existsSync(standalone + '.zip'), false);
  const config = readJson(path.join(plugin, 'mcp_config.json')).mcpServers.codex;
  const mock = path.join(output, 'mock-codex.mjs');
  fs.copyFileSync(path.join(root, 'test/fixtures/mock-codex.mjs'), mock);
  const workspace_dir = path.join(output, '测试工作区');
  fs.mkdirSync(workspace_dir);
  const locked: Record<string, { dev?: boolean; optional?: boolean; version: string }> =
    readJson(path.join(root, 'package-lock.json')).packages;
  assert.ok(fs.statSync(plugin + '.zip').size > 0);
  for (const file of ['plugin.json', 'install.ps1', 'USAGE.md', 'LICENSE', 'NOTICE', 'README.md', 'config.example.json', 'dist/tasks/worker.js', 'skills/codex-完美协作/SKILL.md', 'skills/codex-完美协作/references/templates.md']) {
    assert.ok(fs.statSync(path.join(plugin, file)).size > 0, file);
  }
  for (const [dependency, details] of Object.entries(locked)) {
    if (!dependency || details.dev || details.optional) continue;
    const folder = path.join(plugin, dependency);
    assert.equal(readJson(path.join(folder, 'package.json')).version, details.version, dependency);
    assert.ok(fs.readdirSync(folder).some(file => /^licen[sc]e/i.test(file)), dependency);
  }
  for (const file of ['config.json', 'src', '.env', '.work', 'node_modules/tsx', 'node_modules/typescript']) {
    assert.equal(fs.existsSync(path.join(plugin, file)), false, file);
  }
  const client = new Client({ name: 'package-test', version: '1' });
  const transport = new StdioClientTransport({
    command: config.command,
    args: [config.args[0].replace('${PLUGIN_ROOT}', plugin)],
    cwd: output,
    env: {
      CODEX_FOR_AGY_CONFIG: path.join(plugin, 'config.example.json'),
      CODEX_FOR_AGY_STATE_DIR: path.join(output, 'state'),
      CODEX_FOR_AGY_CODEX_PATH: mock,
      MOCK_CODEX_SCENARIO: 'empty-writable-roots'
    }
  });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.version, pkg.version);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), tools);
    const reply = CallToolResultSchema.parse(await client.callTool({
      name: 'codex_ask', arguments: { workspace_dir, prompt: '只读检查' }
    }));
    assert.equal(reply.structuredContent?.status, 'SUCCESS', JSON.stringify(reply));
    assert.match(String(reply.structuredContent?.response), /mock response readOnly\/never/);
    const code = CallToolResultSchema.parse(await client.callTool({
      name: 'codex_code', arguments: { workspace_dir, prompt: '[tools][write]' }
    })).structuredContent;
    assert.equal(code?.schemaVersion, 3);
    assert.equal(code?.status, 'SUCCESS', JSON.stringify(code));
    assert.equal(code.executionStarted, true);
    assert.equal(code.managedProcess, 'EXITED');
    assert.equal(fs.readFileSync(path.join(workspace_dir, 'mock-change.txt'), 'utf8'), 'changed');
    assert.doesNotMatch(JSON.stringify(code), /fixture-secret/);
    const waited = CallToolResultSchema.parse(await client.callTool({
      name: 'codex_wait', arguments: { task_id: code.taskId }
    })).structuredContent as { schemaVersion: number; kind: string; data: Record<string, unknown> };
    assert.equal(waited.schemaVersion, 3);
    assert.equal(waited.kind, 'task');
    assert.equal(waited.data.summary, true);
    assert.equal(waited.data.status, 'SUCCESS');
    const status = CallToolResultSchema.parse(await client.callTool({
      name: 'codex_status', arguments: { task_id: code.taskId }
    })).structuredContent;
    assert.deepEqual(status, { schemaVersion: 3, kind: 'task', data: code });
  } finally {
    await client.close();
  }

  assert.equal(fs.readFileSync(path.join(plugin, 'install.ps1')).subarray(0, 4).toString('hex'), 'efbbbf3c');
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const extra of [[], ['-Upgrade']]) {
    const dry = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(plugin, 'install.ps1'),
      '-DryRun', '-AgyPath', process.execPath, ...extra], { encoding: 'utf8', windowsHide: true });
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /plugin validate --strict --json/);
    assert.match(dry.stdout, /plugin install/);
    if (extra.length) assert.match(dry.stdout, /plugin uninstall codex-for-agy/);
  }

  const installed = spawnSync('where.exe', ['agy.exe'], { windowsHide: true }).status === 0;
  await t.test('agy 严格校验解包后的原生插件', { skip: !installed }, () => {
    const report = JSON.parse(execFileSync('agy.exe', ['plugin', 'validate', '--strict', '--json', plugin],
      { windowsHide: true, encoding: 'utf8' }));
    assert.equal(report.name, pkg.name);
    assert.equal(report.components.mcpServers, 1);
    assert.equal(report.components.skills, 2);
    assert.equal(report.components.rules, 1);
  });
});
