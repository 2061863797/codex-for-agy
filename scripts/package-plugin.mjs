import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUtf8Zip, extractUtf8Zip, listZipEntries } from './zip.mjs';

const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function replaceBundle(sourceZip, directory, beforeReplace) {
  const temp = fs.mkdtempSync(path.join(path.dirname(directory), '.unpack-'));
  const prepared = path.join(temp, path.basename(directory));
  const lock = path.join(path.dirname(directory), '.' + path.basename(directory) + '.lock');
  let owner, primary;
  // 备份必须在临时目录之外，恢复失败时留给用户找回。
  const backup = temp + '.backup';
  try {
    extractUtf8Zip(sourceZip, temp);
    if (fs.readdirSync(temp).length !== 1 || !fs.lstatSync(prepared, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('ZIP 顶层目录与发布目标不符。');
    }
    let fd;
    try { fd = fs.openSync(lock, 'wx'); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('发布锁已存在，请核实是否仍在打包：' + lock, { cause: error });
      throw error;
    }
    try { owner = fs.fstatSync(fd, { bigint: true }); }
    finally { fs.closeSync(fd); }

    beforeReplace?.();
    const old = fs.lstatSync(directory, { throwIfNoEntry: false });
    const archive = fs.lstatSync(directory + '.zip', { throwIfNoEntry: false });
    if (old && (!old.isDirectory() || old.isSymbolicLink())) throw new Error('拒绝覆盖非目录或链接：' + directory);
    if (archive && (!archive.isFile() || archive.isSymbolicLink())) throw new Error('拒绝覆盖非文件或链接：' + directory + '.zip');
    if (old) fs.renameSync(directory, backup);
    let switched = false;
    try {
      fs.renameSync(prepared, directory);
      switched = true;
      // 临时 ZIP 与输出在同一卷，最后才替换原 ZIP。
      fs.renameSync(sourceZip, directory + '.zip');
    } catch (error) {
      try {
        if (switched) fs.renameSync(directory, prepared);
        if (old) fs.renameSync(backup, directory);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], '恢复发布目录失败，请检查：' + (old ? backup : directory));
      }
      throw error;
    }
    if (old) {
      try { fs.rmSync(backup, { recursive: true, maxRetries: 2 }); }
      catch (error) { console.error('发布已完成，旧备份清理失败：' + backup, error); }
    }
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    const failures = [];
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 2 }); }
    catch (error) { failures.push(new Error('清理临时目录失败：' + temp + ' ' + error, { cause: error })); }
    if (owner) {
      try {
        const current = fs.lstatSync(lock, { bigint: true });
        if (current.dev !== owner.dev || current.ino !== owner.ino) throw new Error('发布锁已被替换');
        fs.unlinkSync(lock);
      } catch (error) { failures.push(new Error('清理发布锁失败：' + lock + ' ' + error, { cause: error })); }
    }
    if (failures.length) {
      if (primary) failures.unshift(primary);
      throw new AggregateError(failures, failures.map(String).join('\n'));
    }
  }
}

// 只替换同一版本的已生成目录和对应 ZIP，避免清空整个输出目录。
export function verifyExistingBundle(output, name, pkg) {
  const directory = path.join(output, name);
  const archive = directory + '.zip';
  const previous = fs.lstatSync(directory, { throwIfNoEntry: false });
  const previousZip = fs.lstatSync(archive, { throwIfNoEntry: false });
  if (previous) {
    const metadata = path.join(directory, 'package.json');
    if (!previous.isDirectory() || !fs.lstatSync(metadata).isFile()) throw new Error(`拒绝覆盖 ${directory}`);
    const old = json(metadata);
    if (old.name !== pkg.name || old.version !== pkg.version || old.main !== pkg.main || old.scripts) {
      throw new Error(`已有目录不是本版本发布产物：${directory}`);
    }
  }
  if (previousZip && (!previous || !previousZip.isFile())) {
    throw new Error(`拒绝覆盖来源不明的压缩包：${archive}`);
  }
  if (previous) {
    if (!previousZip) throw new Error(`缺少原压缩包，无法核对已有目录：${directory}`);
    const entries = listZipEntries(archive);
    const folders = [name];
    for (const folder of folders) {
      for (const item of fs.readdirSync(path.join(output, folder), { withFileTypes: true })) {
        const file = folder + '/' + item.name;
        if (item.isSymbolicLink() || !entries.has(file + (item.isDirectory() ? '/' : ''))) {
          throw new Error(`已有目录包含额外文件或链接，停止打包：${file}`);
        }
        if (item.isDirectory()) folders.push(file);
      }
    }
  }
}

function main(args) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const pkg = json(path.join(root, 'package.json'));
  const manifest = json(path.join(root, 'plugin/plugin.json'));
  if (args.length && (args.length !== 2 || args[0] !== '--output-dir' || !args[1])) {
    throw new Error('用法：node scripts/package-plugin.mjs [--output-dir 目录]');
  }
  if (process.platform !== 'win32') throw new Error('此打包脚本使用 Windows 自带的 tar.exe。');
  if (pkg.name !== 'codex-for-agy' || !/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(pkg.version)
      || pkg.name !== manifest.name || pkg.version !== manifest.version) {
    throw new Error('检查 package.json 与 plugin.json 的名称和版本。');
  }
  const tar = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR || 'C:\\Windows', 'System32', 'tar.exe');
  const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (!fs.existsSync(npm)) throw new Error('未找到 npm，请使用 npm run package:plugin。');
  const run = (exe, argv, cwd) => execFileSync(exe, argv, {
    cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });

  const target = path.resolve(args[1] ?? path.join(root, 'release'));
  fs.mkdirSync(target, { recursive: true });
  const output = fs.realpathSync(target);
  const names = [`${pkg.name}-plugin-${pkg.version}`];

  for (const name of names) verifyExistingBundle(output, name, pkg);

  const required = ['dist/index.js', 'dist/tasks/worker.js', 'dist/shared/env.js', 'LICENSE', 'NOTICE', 'README.md', 'config.example.json'];
  for (const file of required) {
    if (!fs.existsSync(path.join(root, file))) throw new Error(`缺少 ${file}，请先构建完整项目。`);
  }
  const stage = fs.mkdtempSync(path.join(output, '.package-'));
  try {
    // npm 根据 bundledDependencies 解析生产依赖，保留嵌套版本及第三方许可证。
    const [packed] = JSON.parse(run(process.execPath, [npm, 'pack', '--offline', '--ignore-scripts',
      '--json', '--no-update-notifier', '--cache', path.join(stage, 'npm-cache'), '--pack-destination', stage], root));
    if (Object.keys(pkg.dependencies).some(key => !packed.bundled.includes(key))) {
      throw new Error('生产依赖不完整，请使用 npm ci 安装锁文件中的版本。');
    }
    for (const { path: file } of packed.files) {
      if (file.startsWith('dist/') && !(file.endsWith('.js') && fs.existsSync(path.join(root, 'src', file.slice(5, -3) + '.ts')))) {
        throw new Error(`构建目录包含过期或意外文件：${file}`);
      }
    }
    const { name, version, type, description, main, bin, engines, license, dependencies } = pkg;
    const runtime = { name, version, type, description, main, bin, engines, license, dependencies };
    function copyEntry(source, dest) {
      const stat = fs.lstatSync(source);
      if (stat.isSymbolicLink()) throw new Error(`拒绝打包链接：${source}`);
      if (stat.isDirectory()) {
        fs.mkdirSync(dest, { recursive: true });
        for (const entry of fs.readdirSync(source)) copyEntry(path.join(source, entry), path.join(dest, entry));
      } else if (stat.isFile()) {
        fs.copyFileSync(source, dest);
      } else {
        throw new Error(`拒绝打包特殊文件：${source}`);
      }
    }

    // tar.exe 在部分 Windows 环境会按系统代码页读取参数，使用原生 cwd 和 ASCII 相对路径。
    for (const folder of names) {
      const dir = path.join(stage, folder);
      fs.mkdirSync(dir);
      run(tar, ['-xf', packed.filename, '-C', folder, '--strip-components', '1',
        '--exclude', '*.map', '--exclude', '*.ts', '--exclude', '*.mts', '--exclude', '*.cts'], stage);
      for (const file of required) fs.accessSync(path.join(dir, file));
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(runtime, null, 2) + '\n');
      fs.copyFileSync(path.join(dir, 'README.md'), path.join(dir, 'USAGE.md'));
      fs.rmSync(path.join(dir, 'README.md'), { force: true });
      for (const item of ['plugin.json', 'mcp_config.json', 'install.ps1', 'assets', 'skills', 'rules', 'README.md']) {
        copyEntry(path.join(root, 'plugin', item), path.join(dir, item));
      }
      createUtf8Zip(stage, folder, path.join(stage, folder + '.zip'));
    }

    const bundles = [];
    for (const folder of names) {
      const directory = path.join(output, folder);
      const zip = directory + '.zip';
      if (path.dirname(directory) !== output) throw new Error('目标超出发布目录。');
      replaceBundle(path.join(stage, folder + '.zip'), directory, () => verifyExistingBundle(output, folder, pkg));
      bundles.push({ directory, zip, bytes: fs.statSync(zip).size });
    }
    console.log(JSON.stringify({ bundles, bundledPackages: packed.bundled.length }, null, 2));
  } finally {
    if (path.dirname(stage) === output) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 2 });
  }
}

function entryPath(file) {
  let resolved = path.resolve(file);
  try { resolved = fs.realpathSync.native(resolved); }
  catch { /* 不存在或暂时不可访问时沿用绝对路径。 */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

if (process.argv[1] && entryPath(process.argv[1]) === entryPath(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
