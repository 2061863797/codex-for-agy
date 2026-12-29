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
  const collab = fs.readFileSync(path.join(plugin, 'skills/codex-collab/SKILL.md'), 'utf8');
  assert.match(collab, /^name: codex-collab$/m);
  assert.ok(collab.includes('codex_wait'));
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
  if ([pkg.main, 'dist/tasks/worker.js'].some(file => !fs.existsSync(path.join(root, file)))) {
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'],
      { cwd: root, windowsHide: true });
  }
  const result = JSON.parse(execFileSync(process.execPath, [script, '--output-dir', output], {
    cwd: output, windowsHide: true, encoding: 'utf8'
  }));
  assert.equal(result.bundles.length, 1);
  const plugin = path.join(output, `${pkg.name}-plugin-${pkg.version}`);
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
  for (const file of ['plugin.json', 'install.ps1', 'USAGE.md', 'LICENSE', 'NOTICE', 'README.md', 'config.example.json', 'dist/tasks/worker.js']) {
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
