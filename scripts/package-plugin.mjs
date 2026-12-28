import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const pkg = json(path.join(root, 'package.json'));
const manifest = json(path.join(root, 'plugin/plugin.json'));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--output-dir' || !args[1])) {
  throw new Error('用法：node scripts/package-plugin.mjs [--output-dir 目录]');
}
if (process.platform !== 'win32') throw new Error('此打包脚本使用 Windows 自带的 tar.exe。');
if (pkg.name !== 'codex-for-agy' || !/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(pkg.version)
    || pkg.name !== manifest.name || pkg.version !== manifest.version) {
  throw new Error('检查 package.json 与 plugin.json 的名称和版本。');
}
const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
if (!fs.existsSync(npm)) throw new Error('未找到 npm，请使用 npm run package:plugin。');
const run = (exe, argv, cwd) => execFileSync(exe, argv, {
  cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
});

const target = path.resolve(args[1] ?? path.join(root, 'release'));
fs.mkdirSync(target, { recursive: true });
const output = fs.realpathSync(target);
const names = [`${pkg.name}-plugin-${pkg.version}`];

// 只替换同一版本的已生成目录和对应 ZIP，避免清空整个输出目录。
for (const name of names) {
  const directory = path.join(output, name);
  const archive = directory + '.zip';
  if (fs.existsSync(directory)) {
    if (!fs.lstatSync(directory).isDirectory()) throw new Error(`拒绝覆盖 ${directory}`);
    const old = json(path.join(directory, 'package.json'));
    if (old.name !== pkg.name || old.version !== pkg.version || old.main !== pkg.main || old.scripts) {
      throw new Error(`已有目录不是本版本发布产物：${directory}`);
    }
  }
  if (fs.existsSync(archive) && (!fs.existsSync(directory) || !fs.lstatSync(archive).isFile())) {
    throw new Error(`拒绝覆盖来源不明的压缩包：${archive}`);
  }
  if (fs.existsSync(directory)) {
    if (!fs.existsSync(archive)) throw new Error(`缺少原压缩包，无法核对已有目录：${directory}`);
    const entries = new Set(run(tar, ['-tf', name + '.zip'], output).trim().split(/\r?\n/));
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

const required = ['dist/index.js', 'dist/tasks/worker.js', 'LICENSE', 'NOTICE', 'README.md', 'config.example.json'];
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
    run(tar, ['-acf', folder + '.zip', folder], stage);
  }

  const bundles = [];
  for (const folder of names) {
    const directory = path.join(output, folder);
    const zip = directory + '.zip';
    if (path.dirname(directory) !== output) throw new Error('目标超出发布目录。');
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
    fs.copyFileSync(path.join(stage, folder + '.zip'), zip);
    run(tar, ['-xf', folder + '.zip'], output);
    bundles.push({ directory, zip, bytes: fs.statSync(zip).size });
  }
  console.log(JSON.stringify({ bundles, bundledPackages: packed.bundled.length }, null, 2));
} finally {
  if (path.dirname(stage) === output) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 2 });
}
