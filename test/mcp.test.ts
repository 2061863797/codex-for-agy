import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../src/config.js';
import { runDoctor } from '../src/doctor.js';

const mock = fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url));
const cli = ['--import', 'tsx', fileURLToPath(new URL('../src/index.ts', import.meta.url))];

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-for-agy-mcp-'));
  const workspace_dir = path.join(root, '测试 workspace');
  mkdirSync(workspace_dir);
  const config = path.join(root, 'env.json');
  writeFileSync(config, JSON.stringify({ codexPath: mock }));
  const env = {
    CODEX_FOR_AGY_CONFIG: config,
    CODEX_FOR_AGY_STATE_DIR: path.join(root, 'state'),
    CODEX_FOR_AGY_CODEX_PATH: mock
  };
  const clients = new Set<Client>();
  async function connect(scenario = ''): Promise<Client> {
    const client = new Client({ name: 'test', version: '1.0.0' });
    clients.add(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: cli, env: { ...env, MOCK_CODEX_SCENARIO: scenario }
    }));
    return client;
  }
  t.after(async () => {
    for (const client of clients) await client.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { connect, workspace_dir, env, config };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const content = result.content[0];
  assert.equal(content.type, 'text');
  const payload = result.structuredContent;
  assert.ok(payload);
  assert.deepEqual(JSON.parse(content.text), payload);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(result.isError, !['RUNNING', 'SUCCESS'].includes(String(payload.status)) || !!payload.errorCode);
  return payload;
}

test('配置路径必须绝对，覆盖项优先，不回显错误配置内容', t => {
  const { env, config, workspace_dir } = fixture(t);
  writeFileSync(config, '\ufeff' + JSON.stringify({ stateDir: workspace_dir, defaultAutoApprove: false, defaultModel: 'test-alt' }));
  const value = loadConfig(env);
  assert.equal(value.codexPath, mock);
  assert.equal(value.stateDir, env.CODEX_FOR_AGY_STATE_DIR);
  assert.equal(value.defaultAutoApprove, false);
  assert.equal(value.defaultModel, 'test-alt');
  assert.throws(() => loadConfig({ ...env, CODEX_FOR_AGY_CONFIG: 'config.json' }), /INVALID_CONFIG/);
  assert.throws(() => loadConfig({ ...env, CODEX_FOR_AGY_CODEX_PATH: 'local.js' }), /INVALID_CONFIG/);
  for (const raw of ['{"token":"PRIVATE"}', 'PRIVATE', '[]']) {
    writeFileSync(config, raw);
    assert.throws(() => loadConfig(env), error => /INVALID_CONFIG/.test(String(error)) && !/PRIVATE/.test(String(error)));
  }
});

test('CLI 版本、帮助、自检不启动模型，递归启动时拒绝', t => {
  const { env } = fixture(t);
  function run(args: string[], child = '', scenario = '') {
    return spawnSync(process.execPath, [...cli, ...args], {
      env: { ...process.env, ...env, CODEX_FOR_AGY_CHILD: child, MOCK_CODEX_SCENARIO: scenario },
      timeout: 20000, encoding: 'utf8', windowsHide: true
    });
  }
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(run(['--version']).stdout.trim(), pkg.version);
  assert.match(run(['--help']).stdout, /--doctor/);
  const report = run(['--doctor']);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  const doctor = JSON.parse(report.stdout);
  assert.equal(doctor.data.codexPath, mock);
  assert.equal(doctor.data.config.path, env.CODEX_FOR_AGY_CONFIG);
  assert.equal(doctor.data.config.exists, true);
  assert.equal(doctor.data.config.defaultAutoApprove, true);
  assert.equal(doctor.data.stateDirCheck.ok, true);
  assert.equal(doctor.data.stateDirCheck.atomicHardLinks, true);
  assert.equal(doctor.data.powershell.ok, true);
  if (process.platform === 'win32') assert.equal(doctor.data.powershell.languageMode, 'FullLanguage');
  assert.equal(existsSync(env.CODEX_FOR_AGY_STATE_DIR), false);
  assert.doesNotMatch(report.stdout, /private@example/);
  const routeFallback = run(['--doctor'], '', 'account-route-fails');
  assert.equal(routeFallback.status, 0, routeFallback.stdout + routeFallback.stderr);
  const fallbackDoctor = JSON.parse(routeFallback.stdout);
  assert.equal(fallbackDoctor.data.authMethod, 'chatgpt');
  assert.equal(fallbackDoctor.data.authenticated, true);
  assert.match(fallbackDoctor.data.accountReadError, /workspace routing/);
  const nested = run([], '1');
  assert.equal(nested.status, 1);
  assert.equal(nested.stdout, '');
  assert.match(nested.stderr, /递归/);
});

test('stdio 发现四个工具，严格校验权限、等待参数与查询模式', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(x => x.name).sort(), ['codex_ask', 'codex_cancel_task', 'codex_code', 'codex_status']);
  assert.equal(tools.find(x => x.name === 'codex_ask')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(x => x.name === 'codex_code')?.annotations?.destructiveHint, true);
  const args = { workspace_dir, prompt: 'task' };
  for (const bad of [
    { ...args, read_only: false }, { ...args, auto_approve: true }, { ...args, auto_approve: false },
    { ...args, prompt: '    ' }, { ...args, workspace_dir: '.' },
    { ...args, prompt: 'a'.repeat(24001) }, { ...args, context: 'b'.repeat(20001) },
    { ...args, execution_timeout_minutes: 1441 }, { ...args, timeout_minutes: 0 },
    { ...args, async_mode: true, timeout_minutes: 1 }, { ...args, cli_mode: 'plan' }
  ]) assert.equal((await call(client, 'codex_ask', bad)).errorCode, 'INVALID_ARGUMENT');
  assert.equal((await call(client, 'codex_code', { ...args, read_only: true })).errorCode, 'INVALID_ARGUMENT');
  const task_id = 'task_12345678-abcd-4000-9000-123456789012';
  for (const bad of [
    { view: 'tasks' }, { view: 'tasks', task_id, workspace_dir }, { view: 'models', task_id }, { workspace_dir },
    { task_id, workspace_dir }, { wait_ms: 0 }, { view: 'summary' }, { task_id, wait_ms: 60001 },
    { task_id, wait_for: 'revision' }, { task_id, wait_for: 'terminal', after_revision: 12 },
    { task_id, wait_ms: 10 }, { task_id, after_revision: -1 }, { task_id: '../x' }
  ]) assert.equal((await call(client, 'codex_status', bad)).errorCode, 'INVALID_ARGUMENT');
  assert.equal((await call(client, 'codex_cancel_task', { task_id, workspace_dir })).errorCode, 'INVALID_ARGUMENT');
});

test('stdio 查询合并模型分页、隐藏不可见模型，额度无数据时明确报错', async t => {
  const { connect } = fixture(t);
  const client = await connect();
  const models = await call(client, 'codex_status', { view: 'models' });
  assert.equal(models.kind, 'models');
  assert.equal(models.status, 'SUCCESS');
  const data = models.data as { models: { id: string }[] };
  assert.deepEqual(data.models.map(x => x.id), ['test-model', 'test-alt']);
  const quota = await call(client, 'codex_status', {});
  assert.equal(quota.kind, 'quota');
  assert.equal(quota.status, 'SUCCESS');
  assert.match(JSON.stringify(quota.data), /"usedPercent":23/);
  assert.doesNotMatch(JSON.stringify(quota.data), /private-account/);
  const missing = await call(await connect('no-quota'), 'codex_status', {});
  assert.equal(missing.status, 'FAILED');
  assert.ok(missing.errorCode);
});

test('stdio 编码后只读续接，切换策略并忽略其他轮次的事件', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const first = await call(client, 'codex_code', { workspace_dir, prompt: '[foreign]', model: 'test-alt', effort: 'high' });
  assert.equal(first.status, 'SUCCESS', JSON.stringify(first));
  assert.match(String(first.response), /workspaceWrite\/on-request\/auto_review/);
  assert.ok(first.conversationId);
  const next = await call(client, 'codex_ask', { workspace_dir, prompt: '[early]', conversation_id: first.conversationId });
  assert.equal(next.status, 'SUCCESS', JSON.stringify(next));
  assert.equal(next.conversationId, first.conversationId);
  assert.notEqual(next.taskId, first.taskId);
  assert.match(String(next.response), /readOnly\/never/);
});

test('stdio 断开后按工作区找回后台任务，跨连接取消', async t => {
  const { connect, workspace_dir } = fixture(t);
  const first = await connect();
  const task = await call(first, 'codex_ask', { workspace_dir, prompt: '[hang] private prompt', async_mode: true });
  assert.equal(task.status, 'RUNNING', JSON.stringify(task));
  await first.close();
  const client = await connect();
  const tasks = await call(client, 'codex_status', { view: 'tasks', workspace_dir });
  assert.equal(tasks.kind, 'tasks');
  assert.ok(JSON.stringify(tasks).includes(String(task.taskId)));
  assert.doesNotMatch(JSON.stringify(tasks), /private prompt/);
  const args = { task_id: task.taskId };
  const cancel = await call(client, 'codex_cancel_task', args);
  assert.ok(cancel.status === 'RUNNING' || cancel.status === 'CANCELLED', JSON.stringify(cancel));
  const last = await call(client, 'codex_status', { ...args, wait_for: 'terminal', wait_ms: 20000 });
  assert.equal(last.status, 'CANCELLED', JSON.stringify(last));
  assert.equal((await call(client, 'codex_cancel_task', args)).status, 'CANCELLED');
});

test('撤销一次 MCP 等待后任务继续，summary 保留未领取标记，full 读取后清除', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const abort = new AbortController();
  const pending = client.callTool({ name: 'codex_ask', arguments: { workspace_dir, prompt: '[slow]' } },
    undefined, { signal: abort.signal });
  const list = async () => (await call(client, 'codex_status', { workspace_dir, view: 'tasks' })).tasks as { taskId: string }[];
  const [task] = await list();
  assert.ok(task?.taskId);
  const rejected = assert.rejects(pending);
  abort.abort();
  await rejected;
  const args = { task_id: task.taskId };
  const summary = await call(client, 'codex_status', { ...args, view: 'summary', wait_for: 'terminal', wait_ms: 20000 });
  assert.equal(summary.status, 'SUCCESS', JSON.stringify(summary));
  assert.equal(summary.response, undefined);
  assert.equal((await list())[0].taskId, task.taskId);
  const full = await call(client, 'codex_status', args);
  assert.match(String(full.response), /mock response/);
  assert.deepEqual(await list(), []);
});

test('stdio 拒绝沙箱不符和分页中暴露的外部 MCP', async t => {
  const { connect, workspace_dir } = fixture(t);
  for (const [scenario, expected] of [['wrong-sandbox', 'READONLY_GUARD_UNAVAILABLE'], ['external-tool', 'TOOLS_NOT_ISOLATED']]) {
    const reply = await call(await connect(scenario), 'codex_ask', { workspace_dir, prompt: 'review' });
    assert.equal(reply.status, 'FAILED', JSON.stringify(reply));
    assert.equal(reply.errorCode, expected);
    assert.equal(reply.response, undefined);
  }
});

test('runDoctor 分别诊断 UNC 硬链接不可用与 PowerShell 受限语言模式', async t => {
  const { env } = fixture(t);
  const okQuery = async () => ({ kind: 'doctor', status: 'SUCCESS', data: { codexPath: mock } });

  const unc = await runDoctor(
    { stateDir: '\\\\server\\share\\state', defaultAutoApprove: true },
    { env, platform: 'win32', query: okQuery, languageMode: () => 'FullLanguage' }
  );
  assert.equal(unc.status, 'FAILED');
  assert.equal(unc.errorCode, 'STATE_HARDLINK_UNAVAILABLE');
  assert.equal((unc.data as Record<string, Record<string, unknown>>).stateDirCheck.ok, false);

  const constrained = await runDoctor(
    { stateDir: env.CODEX_FOR_AGY_STATE_DIR, defaultAutoApprove: true },
    { env, platform: 'win32', query: okQuery, languageMode: () => 'ConstrainedLanguage' }
  );
  assert.equal(constrained.status, 'FAILED');
  assert.equal(constrained.errorCode, 'POWERSHELL_CONSTRAINED');
  assert.equal((constrained.data as Record<string, Record<string, unknown>>).powershell.ok, false);
});
