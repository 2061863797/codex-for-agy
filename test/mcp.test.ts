import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../src/config.js';
import { execute } from '../src/codex/index.js';
import { runDoctor } from '../src/doctor.js';
import { createServer } from '../src/tools/index.js';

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
  assert.equal(payload.schemaVersion, 3);
  const data = payload.kind && payload.data && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : payload;
  const status = typeof data.status === 'string' ? data.status : ['models', 'tasks'].includes(String(payload.kind)) ? 'SUCCESS' : undefined;
  assert.equal(result.isError, !['RUNNING', 'SUCCESS'].includes(String(status)) || !!data.errorCode);
  return { ...payload, ...data } as typeof payload & Record<string, unknown>;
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
      timeout: 30000, encoding: 'utf8', windowsHide: true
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
  for (const scenario of ['logged-out', 'fallback-logged-out', 'no-auth', 'fallback-no-auth']) {
    const required = scenario.endsWith('logged-out');
    const probe = run(['--doctor'], '', scenario);
    const payload = JSON.parse(probe.stdout);
    assert.equal(probe.status, required ? 1 : 0, probe.stdout + probe.stderr);
    assert.equal(payload.status, required ? 'FAILED' : 'SUCCESS');
    assert.equal(payload.errorCode, required ? 'AUTH_REQUIRED' : undefined);
    assert.equal(payload.data.requiresOpenaiAuth, required);
    assert.equal(payload.data.authenticated, false);
  }
  const nested = run([], '1');
  assert.equal(nested.status, 1);
  assert.equal(nested.stdout, '');
  assert.match(nested.stderr, /递归/);
});

test('stdio 发现五个工具，严格校验权限、等待参数与查询模式', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(x => x.name).sort(), ['codex_ask', 'codex_cancel_task', 'codex_code', 'codex_status', 'codex_wait']);
  assert.equal(tools.find(x => x.name === 'codex_ask')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(x => x.name === 'codex_code')?.annotations?.destructiveHint, true);
  assert.equal(tools.find(x => x.name === 'codex_wait')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(x => x.name === 'codex_wait')?.annotations?.idempotentHint, true);
  assert.equal(tools.find(x => x.name === 'codex_wait')?.annotations?.openWorldHint, false);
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
  for (const bad of [
    {}, { task_id: '../x' }, { task_id, timeout_minutes: 0 }, { task_id, timeout_minutes: 1441 },
    { task_id, view: 'tasks' }, { task_id, wait_ms: 1000 }
  ]) {
    const failed = await call(client, 'codex_wait', bad);
    assert.equal(failed.kind, 'task');
    assert.equal(failed.errorCode, 'INVALID_ARGUMENT');
  }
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
  assert.match(JSON.stringify(quota.data), /"remaining_fraction":0\.77/);
  assert.doesNotMatch(JSON.stringify(quota.data), /private-account/);
  const missing = await call(await connect('no-quota'), 'codex_status', {});
  assert.equal(missing.status, 'ERROR');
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

test('v3 编码进度经 worker 落盘、重连、摘要查询后仍一致，预检失败不建议续接', async t => {
  const { connect, env, workspace_dir } = fixture(t);
  const first = await call(await connect(), 'codex_code', {
    workspace_dir, prompt: '[tools][long-answer][turn-only]', execution_timeout_minutes: 1
  });
  assert.equal(first.status, 'SUCCESS', String(first.errorCode));
  assert.equal(first.executionStarted, true);
  assert.equal(first.managedProcess, 'EXITED');
  assert.equal(Date.parse(String(first.deadlineAt)) - Date.parse(String(first.startedAt)), 60_000);
  const raw = readFileSync(path.join(env.CODEX_FOR_AGY_STATE_DIR, 'jobs-v1', first.taskId + '.json'), 'utf8');
  assert.doesNotMatch(raw, /fixture-secret/);
  const saved = JSON.parse(raw);
  assert.ok(saved.progress.progressRevision > 0);
  assert.equal(first.progressRevision, saved.progress.progressRevision);
  assert.equal(first.latestText, 'a'.repeat(3997) + 'END');
  assert.equal(first.latestText, saved.progress.latestText);
  assert.deepEqual(first.progress, { filesRead: 0, filesChanged: 0, commandsRun: 1, toolCalls: 1, responseChars: 13003 });
  assert.equal(first.activeTool, null);
  assert.equal(String(first.recentCommand).length, 512);
  assert.match(String(first.recentCommand), /已隐藏/);
  assert.deepEqual(first.recentTools, [{ tool: 'commandExecution', state: 'DONE', success: true,
    stepId: 'cmd-1', stepIndex: null, file: null, command: first.recentCommand }]);
  const client = await connect();
  const full = await call(client, 'codex_status', { task_id: first.taskId });
  assert.deepEqual(full.data, first);
  const summary = await call(client, 'codex_status', { task_id: first.taskId, view: 'summary' });
  assert.equal(summary.progressRevision, first.progressRevision);
  assert.equal(summary.recentCommand, first.recentCommand);
  const failed = await call(client, 'codex_code', { workspace_dir, prompt: 'resume',
    conversation_id: first.conversationId, model: 'invalid-model' });
  assert.equal(failed.errorCode, 'MODEL_UNAVAILABLE');
  assert.equal(failed.executionStarted, false);
  assert.equal(failed.managedProcess, 'NOT_STARTED');
  assert.equal(failed.executionStatus, 'MODEL_UNAVAILABLE');
  assert.equal(failed.resumeExample, null);
  assert.doesNotMatch(String(failed.nextAction), /续接/);
});

test('v3 查询旧超时记录先等退出凭据，随后恢复真实终态且不改写原件', async t => {
  const { connect, env, workspace_dir } = fixture(t);
  const client = await connect();
  const dir = path.join(env.CODEX_FOR_AGY_STATE_DIR, 'jobs-v1');
  mkdirSync(dir, { recursive: true });
  const task_id = 'task_' + randomUUID(), token = randomUUID(), file = path.join(dir, task_id);
  const original = JSON.stringify({ taskId: task_id, workspaceDir: workspace_dir, token, pid: 999999, armed: true,
    mode: 'code', status: 'TIMEOUT', phase: 'TIMEOUT', autoApprove: true, readOnly: false, conversationId: 'legacy',
    startedAt: 1000, finishedAt: 2100, deadline: 2000, revision: 8, progress: { commands: 2, files: 1 },
    executionStatus: 'INTERRUPTED', errorMessage: 'old timeout', errorCode: 'TIMEOUT', failureStage: 'CODEX' });
  writeFileSync(file + '.json', original);
  let after_revision: number | undefined;
  if (process.platform === 'win32') {
    writeFileSync(file + '.job-error', 'Job failed access_token=private-value');
    const pending = await call(client, 'codex_status', { task_id });
    assert.equal(pending.status, 'RUNNING');
    assert.equal(pending.currentPhase, 'STOPPING');
    assert.equal(pending.managedProcess, 'UNKNOWN');
    assert.equal(pending.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
    assert.equal(pending.identityDiagnostic, 'Job failed access_token=[已隐藏]');
    const summary = await call(client, 'codex_wait', { task_id });
    assert.equal(summary.identityDiagnostic, pending.identityDiagnostic);
    assert.equal(readFileSync(file + '.json', 'utf8'), original);
    assert.equal(pending.failureStage, 'STOPPING');
    assert.equal(pending.executionStatus, 'STOPPING');
    assert.equal(pending.finishedAt, null);
    assert.equal(pending.resumeExample, null);
    assert.doesNotMatch(String(pending.errorMessage), /old timeout/);
    assert.doesNotMatch(String(pending.nextAction), /续接|重新提交/);
    assert.equal(existsSync(file + '.collected'), false);
    after_revision = Number(pending.revision);
    writeFileSync(file + '.stopped', token);
  }
  const terminal = await call(client, 'codex_status', { task_id, after_revision });
  assert.equal(terminal.unchanged, false);
  if (after_revision !== undefined) assert.ok(Number(terminal.revision) > after_revision);
  assert.equal(terminal.status, 'TIMEOUT');
  assert.equal(terminal.identityDiagnostic, null);
  assert.equal(terminal.executionStatus, 'TIMEOUT');
  assert.equal(terminal.managedProcess, 'EXITED');
  assert.equal(terminal.deadlineAt, new Date(2000).toISOString());
  assert.equal(terminal.failureStage, 'STOPPING');
  assert.match(String(terminal.resumeExample), /legacy/);
  assert.equal(readFileSync(file + '.json', 'utf8'), original);
});

test('任务错误的认证头在两个 MCP 输出和持久化记录中均脱敏', async t => {
  const { connect, env, workspace_dir } = fixture(t);
  const client = await connect();
  const failed = await call(client, 'codex_ask', { workspace_dir, prompt: '[fail][auth-error]' });
  assert.equal(failed.errorCode, 'TURN_FAILED');
  assert.doesNotMatch(JSON.stringify(failed), /fixture-credential/);
  const record = path.join(env.CODEX_FOR_AGY_STATE_DIR, 'jobs-v1', failed.taskId + '.json');
  assert.doesNotMatch(readFileSync(record, 'utf8'), /fixture-credential/);
});

test('同步编码首包发送时断线，重连后按目录找回，按 ID 领取后才移出列表', async t => {
  const { connect, env, workspace_dir } = fixture(t);
  const server = createServer(loadConfig(env), '1.1.0');
  const client = new Client({ name: 'drop-reply', version: '1' });
  const [incoming, outgoing] = InMemoryTransport.createLinkedPair();
  await server.connect(outgoing);
  await client.connect(incoming);
  t.after(() => server.close());
  const send = outgoing.send.bind(outgoing);
  let dropped: unknown;
  outgoing.send = async (message, options) => {
    if ('result' in message && message.result.structuredContent) {
      dropped = message.result.structuredContent;
      return outgoing.close();
    }
    return send(message, options);
  };
  await assert.rejects(client.callTool({ name: 'codex_code', arguments: { workspace_dir, prompt: 'private task' } }),
    /connection closed/i);
  assert.equal((dropped as { status: string }).status, 'SUCCESS');
  const next = await connect();
  const list = async () => (await call(next, 'codex_status', { view: 'tasks', workspace_dir })).tasks as { taskId: string }[];
  const entries = await list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].taskId, (dropped as { taskId: string }).taskId);
  assert.doesNotMatch(JSON.stringify(entries), /private task|mock response/);
  const args = { task_id: entries[0].taskId };
  assert.equal((await call(next, 'codex_status', { ...args, view: 'summary' })).status, 'SUCCESS');
  assert.equal((await list()).length, 1);
  assert.match(String((await call(next, 'codex_status', { ...args, view: 'full' })).response), /mock response/);
  assert.deepEqual(await list(), []);
  assert.equal((await call(next, 'codex_status', args)).status, 'SUCCESS');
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
    assert.equal(reply.status, 'ERROR', JSON.stringify(reply));
    assert.equal(reply.errorCode, expected);
    assert.equal(reply.response, '');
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

  let calls = 0;
  let seenOptions: childProcess.ExecFileSyncOptions | undefined;
  t.mock.method(childProcess, 'execFileSync', (_file: string, _args: string[], options?: childProcess.ExecFileSyncOptions) => {
    seenOptions = options;
    if (++calls === 1) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    return 'FullLanguage\r\n';
  });
  const retried = await runDoctor(
    { stateDir: env.CODEX_FOR_AGY_STATE_DIR, defaultAutoApprove: true },
    { env, platform: 'win32', query: okQuery }
  );
  assert.equal(retried.status, 'SUCCESS', JSON.stringify(retried));
  assert.equal(calls, 2);
  assert.deepEqual(seenOptions?.stdio, ['ignore', 'pipe', 'ignore']);
});

test('续接在 turn/start 被拒后不生成续接示例', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const first = await call(client, 'codex_code', { workspace_dir, prompt: 'init' });
  assert.equal(first.status, 'SUCCESS');
  const rejected = await call(client, 'codex_code', {
    workspace_dir, conversation_id: first.conversationId, prompt: '[reject-start]'
  });
  assert.equal(rejected.status, 'ERROR');
  assert.equal(rejected.errorCode, 'APP_SERVER_RPC');
  assert.equal(rejected.executionStarted, false);
  assert.equal(rejected.managedProcess, 'NOT_STARTED');
  assert.equal(rejected.resumeExample, null);
});

test('v3 启动回执丢失时保留已确认的执行、会话与文件进度', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const result = await call(client, 'codex_code', { workspace_dir, prompt: '[early][drop-start]' });
  assert.equal(readFileSync(path.join(workspace_dir, 'after-start.txt'), 'utf8'), 'saved');
  assert.equal(result.errorCode, 'APP_SERVER_EXIT');
  assert.equal(result.executionStarted, true);
  assert.equal(result.managedProcess, 'EXITED');
  assert.ok(result.conversationId);
  assert.equal((result.progress as { filesChanged: number }).filesChanged, 1);
  const full = await call(await connect(), 'codex_status', { task_id: result.taskId });
  assert.deepEqual(full.data, result);
  const resumed = await call(client, 'codex_ask', { workspace_dir, prompt: 'check', conversation_id: result.conversationId });
  assert.equal(resumed.status, 'SUCCESS');
});

async function waitForProgress(client: Client, initial: Record<string, unknown>, ready: (task: Record<string, unknown>) => boolean) {
  let task = initial;
  const until = Date.now() + 8000;
  while (task.status === 'RUNNING' && !ready(task) && Date.now() < until) {
    task = await call(client, 'codex_status', { task_id: task.taskId, after_revision: task.revision, wait_ms: 500 });
  }
  return task;
}

test('v3 新会话尚未登记就异常退出时保留进度，完整和摘要结果不建议续接', async t => {
  const { connect, env, workspace_dir } = fixture(t);
  const client = await connect();
  const dir = path.join(env.CODEX_FOR_AGY_STATE_DIR, 'jobs-v1');
  mkdirSync(dir, { recursive: true });
  const task_id = 'task_' + randomUUID(), token = randomUUID(), file = path.join(dir, task_id);
  const record = { taskId: task_id, token, workspaceDir: workspace_dir, pid: 999999, armed: process.platform === 'win32',
    mode: 'code', status: 'RUNNING', phase: 'running', autoApprove: true, readOnly: false, conversationId: 'candidate',
    executionStarted: true, startedAt: Date.now() - 2000, revision: 5, progress: { commands: 0, files: 1 } };
  writeFileSync(file + '.json', JSON.stringify(record));
  if (record.armed) writeFileSync(file + '.stopped', token);
  for (const view of ['summary', 'full']) {
    const result = await call(client, 'codex_status', { task_id, view });
    assert.equal(result.errorCode, 'WORKER_INTERRUPTED');
    assert.equal((result.progress as { filesChanged: number }).filesChanged, 1);
    assert.equal(result.resumeExample, null);
    assert.doesNotMatch(String(result.nextAction), /使用 conversationId 续接/);
    if (view === 'full') {
      assert.equal(result.executionStarted, true);
      assert.equal(result.conversationId, 'candidate');
    }
  }
});

test('v3 回执挂起时先持久化唯一轮次进度，取消能发出真实中断', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const initial = await call(client, 'codex_code', { workspace_dir, prompt: '[early][hold-ack]', async_mode: true });
  const live = await waitForProgress(client, initial, task => !!task.partialResponse);
  const end = await call(client, 'codex_cancel_task', { task_id: initial.taskId });
  assert.equal(readFileSync(path.join(workspace_dir, 'held.txt'), 'utf8'), 'saved');
  assert.equal(live.executionStarted, true);
  assert.equal(live.managedProcess, 'ALIVE');
  assert.equal(live.partialResponse, 'saved progress');
  assert.ok(live.conversationId);
  assert.equal(end.status, 'CANCELLED');
  assert.equal(end.managedProcess, 'EXITED');
  assert.equal(end.conversationId, live.conversationId);
  assert.match(String(end.resumeExample), /conversation_id/);
  assert.equal((end.progress as { filesChanged: number }).filesChanged, 1);
  assert.equal(readFileSync(path.join(workspace_dir, 'interrupted.txt'), 'utf8'), 'received');
});

for (const match of [false, true]) {
  test('v3 缺少请求标识时等到启动回执匹配才中断 match=' + match, async t => {
    const { workspace_dir } = fixture(t);
    const c = new AbortController();
    const prompt = '[early][hold-ack][no-proof]' + (match ? '[late-match]' : '[late-mismatch]');
    const end = await execute({ codexPath: mock, stateDir: workspace_dir, defaultAutoApprove: true },
      'code', { prompt, workspace_dir }, c.signal, p => {
        if (p.partialResponse) c.abort();
        if (p.phase === 'cancelling') writeFileSync(path.join(workspace_dir, 'release-ack.txt'), 'ready');
      });
    assert.equal(existsSync(path.join(workspace_dir, 'interrupted.txt')), match);
    if (match) assert.equal(end.status, 'CANCELLED');
    else assert.equal(end.errorCode, 'TURN_START_UNCONFIRMED');
  });
}

for (const scenario of ['[late-start]', '[late-mismatch]', '[late-match]',
  '[late-match][after-finish]', '[late-mismatch][after-finish]', '[reject-late][after-finish]', '[no-proof][finish]',
  '[late-mismatch][same-read]', '[late-match][same-read]', '[late-start][reject-late][same-read]']) {
  test('v3 回执挂起后分批到达的轮次证据不污染会话 ' + scenario, async t => {
    const { connect, workspace_dir, env } = fixture(t);
    const client = await connect();
    const initial = await call(client, 'codex_code', { workspace_dir, async_mode: true,
      prompt: '[early][hold-ack]' + scenario, execution_timeout_minutes: 1 });
    const live = await waitForProgress(client, initial, task => !!task.partialResponse);
    writeFileSync(path.join(workspace_dir, 'release-ack.txt'), 'ready');
    const end = await call(client, 'codex_status', { task_id: initial.taskId, wait_ms: 10_000, wait_for: 'terminal' });
    if (live.status === 'RUNNING') assert.equal(live.executionStarted, true);
    const sessions = readdirSync(path.join(env.CODEX_FOR_AGY_STATE_DIR, 'jobs-v1')).filter(name => name.startsWith('session-'));
    if (scenario.startsWith('[late-match]')) {
      assert.equal(end.status, 'SUCCESS');
      assert.equal(end.conversationId, live.conversationId);
      assert.equal(sessions.length, 1);
    } else {
      assert.equal(end.errorCode, 'TURN_START_UNCONFIRMED');
      assert.equal(end.managedProcess, 'UNKNOWN');
      assert.equal(end.executionStarted, false);
      assert.equal(end.conversationId, null);
      assert.equal(end.partialResponse, null);
      assert.equal(end.latestText, '');
      assert.equal(end.resumeExample, null);
      assert.deepEqual(sessions, []);
    }
  });
}

test('v3 回执挂起但轮次已结束时，保留期限前的完成结果', async t => {
  const { connect, workspace_dir } = fixture(t);
  const result = await call(await connect(), 'codex_code', {
    workspace_dir, prompt: '[early][hold-ack][finish]', execution_timeout_minutes: 0.1
  });
  assert.equal(result.status, 'SUCCESS', JSON.stringify(result));
  assert.equal(result.executionStarted, true);
  assert.match(String(result.response), /mock response/);
  assert.equal((result.progress as { filesChanged: number }).filesChanged, 1);
});

test('v3 回执挂起且无可信事件时，取消保留执行未知状态', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const initial = await call(client, 'codex_code', { workspace_dir, prompt: '[early][silent-start]', async_mode: true });
  const marker = path.join(workspace_dir, 'request-seen.txt');
  await waitForProgress(client, initial, () => existsSync(marker));
  const end = await call(client, 'codex_cancel_task', { task_id: initial.taskId });
  assert.ok(existsSync(marker));
  assert.equal(end.errorCode, 'TURN_START_UNCONFIRMED');
  assert.equal(end.managedProcess, 'UNKNOWN');
  assert.equal(end.resumeExample, null);
});

test('v3 最终快照补齐已确认修改，去重并排除被拒绝或仍未确认的工具', async t => {
  const { connect, workspace_dir } = fixture(t);
  const result = await call(await connect(), 'codex_code', { workspace_dir, prompt: '[snapshot-tools]' });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(readFileSync(path.join(workspace_dir, 'snapshot.txt'), 'utf8'), 'saved');
  assert.deepEqual(result.progress, { filesChanged: 1, filesRead: 1, commandsRun: 1, toolCalls: 3, responseChars: 4 });
  const tools = result.recentTools as { stepId: string; success: boolean }[];
  assert.equal(tools.find(tool => tool.stepId === 'edit')?.success, true);
  assert.equal(tools.find(tool => tool.stepId === 'denied')?.success, false);
});

test('v3 只有完成事件的命令在完整查询和摘要中都不再活动', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  const initial = await call(client, 'codex_code', { workspace_dir, prompt: '[only-completion]', async_mode: true });
  const live = await waitForProgress(client, initial, task => !!task.partialResponse);
  const summary = await call(client, 'codex_status', { task_id: initial.taskId, view: 'summary' });
  await call(client, 'codex_cancel_task', { task_id: initial.taskId });
  for (const state of [live, summary]) {
    assert.equal(state.status, 'RUNNING');
    assert.equal(state.activeTool, null);
    assert.equal(state.recentCommand, 'Get-Date');
  }
  assert.deepEqual(live.recentTools, [{ stepId: 'finished', stepIndex: 3, tool: 'commandExecution',
    file: null, command: 'Get-Date', state: 'DONE', success: true }]);
});

test('v3 启动回执丢失且仅有外部线程事件时不宣称未启动或建议再次执行', async t => {
  const { connect, workspace_dir } = fixture(t);
  const result = await call(await connect(), 'codex_code', { workspace_dir, prompt: '[no-ack]' });
  assert.equal(result.status, 'ERROR');
  assert.equal(result.errorCode, 'TURN_START_UNCONFIRMED');
  assert.equal(result.managedProcess, 'UNKNOWN');
  assert.equal(result.resumeExample, null);
  assert.match(String(result.nextAction), /禁止重复提交/);
});

test('v3 失败重放历史消息及未刷盘时断线，都保留最新脱敏片段', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();
  for (const prompt of ['[stale-history]', '[drop-delta]']) {
    await t.test(prompt, async () => {
      const result = await call(client, 'codex_ask', { workspace_dir, prompt });
      assert.equal(result.status, 'ERROR');
      assert.match(String(result.partialResponse), /latest/);
      assert.equal(result.latestText, result.partialResponse);
      assert.doesNotMatch(JSON.stringify(result), /demo-secret/);
      const saved = await call(client, 'codex_status', { task_id: result.taskId });
      assert.equal(saved.partialResponse, result.partialResponse);
    });
  }
});

test('v3 同时返回多组额度和单独的默认限额时保留默认告警', async t => {
  const { connect } = fixture(t);
  const result = await call(await connect('sparse-quota'), 'codex_status', {});
  assert.equal(result.status, 'SUCCESS');
  assert.match(JSON.stringify(result.warnings), /rate_limit_reached/);
  assert.match(JSON.stringify(result.groups), /Addon/);
});

test('携带 progressToken 时 codex_ask、codex_status 和 codex_cancel_task 发送进度与心跳通知', async t => {
  const { env, workspace_dir } = fixture(t);
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const server = createServer(loadConfig(env), pkgVersion);
  const client = new Client({ name: 'progress-test', version: '1' });
  const [incoming, outgoing] = InMemoryTransport.createLinkedPair();
  await server.connect(outgoing);
  await client.connect(incoming);
  t.after(() => server.close());

  const submitMessages: string[] = [];
  const progressNumbers: number[] = [];
  const realNow = Date.now;
  let extraOffset = 0;
  const nowMock = t.mock.method(Date, 'now', () => realNow() + extraOffset);
  const abort = new AbortController();
  try {
    const waiting = client.callTool(
      { name: 'codex_ask', arguments: { workspace_dir, prompt: '[hang]', timeout_minutes: 2 } },
      CallToolResultSchema,
      {
        signal: abort.signal,
        onprogress: p => {
          progressNumbers.push(p.progress);
          if (p.message) submitMessages.push(p.message);
          if (p.message?.includes('responding')) extraOffset = 61_500;
          if (p.message?.includes('heartbeat')) abort.abort();
        }
      }
    );
    await assert.rejects(waiting);
  } finally {
    nowMock.mock.restore();
  }
  assert.ok(submitMessages.some(m => m.includes('heartbeat')), JSON.stringify(submitMessages));
  assert.ok(progressNumbers.length >= 2);
  for (let i = 1; i < progressNumbers.length; i++) {
    assert.ok(progressNumbers[i] > progressNumbers[i - 1], JSON.stringify(progressNumbers));
  }

  const listed = CallToolResultSchema.parse(await client.callTool({
    name: 'codex_status', arguments: { view: 'tasks', workspace_dir }
  })).structuredContent as { data: { tasks: { taskId: string }[] } };
  const taskId = listed.data.tasks[0]?.taskId;
  assert.ok(taskId);

  const statusMessages: string[] = [];
  const summary = CallToolResultSchema.parse(await client.callTool(
    { name: 'codex_status', arguments: { task_id: taskId, wait_for: 'terminal', wait_ms: 100, view: 'summary' } },
    CallToolResultSchema,
    { onprogress: p => { if (p.message) statusMessages.push(p.message); } }
  )).structuredContent as { data: { status: string } };
  assert.equal(summary.data.status, 'RUNNING');
  assert.ok(statusMessages.length >= 1, JSON.stringify(statusMessages));

  const cancelMessages: string[] = [];
  const cancelled = CallToolResultSchema.parse(await client.callTool(
    { name: 'codex_cancel_task', arguments: { task_id: taskId } },
    CallToolResultSchema,
    { onprogress: p => { if (p.message) cancelMessages.push(p.message); } }
  )).structuredContent as { status: string };
  assert.equal(cancelled.status, 'CANCELLED');
  assert.ok(cancelMessages.length >= 1, JSON.stringify(cancelMessages));
});

test('codex_wait 默认以 summary 后台等待且不标记已领取，等待期间支持并发查询，full 视图直接领取', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();

  const started = await call(client, 'codex_ask', { workspace_dir, prompt: '[slow]', async_mode: true });
  assert.equal(started.status, 'RUNNING');
  const taskId = String(started.taskId);

  const waiting = call(client, 'codex_wait', { task_id: taskId, timeout_minutes: 1 });
  const concurrent = await call(client, 'codex_status', { task_id: taskId, view: 'summary' });
  assert.equal(concurrent.kind, 'task');
  assert.ok(['RUNNING', 'SUCCESS'].includes(String(concurrent.status)));

  const woken = await waiting;
  assert.equal(woken.kind, 'task');
  assert.equal(woken.summary, true);
  assert.equal(woken.status, 'SUCCESS');
  assert.equal('response' in (woken.data as Record<string, unknown>), false);

  const uncollected = await call(client, 'codex_status', { view: 'tasks', workspace_dir });
  assert.ok((uncollected.tasks as { taskId: string }[]).some(item => item.taskId === taskId));

  const claimed = await call(client, 'codex_status', { task_id: taskId, view: 'full' });
  assert.equal(claimed.status, 'SUCCESS');
  assert.match(String(claimed.response), /mock response/);
  const afterClaim = await call(client, 'codex_status', { view: 'tasks', workspace_dir });
  assert.equal((afterClaim.tasks as { taskId: string }[]).some(item => item.taskId === taskId), false);

  const second = await call(client, 'codex_ask', { workspace_dir, prompt: '[slow]', async_mode: true });
  const secondId = String(second.taskId);
  const fullWait = await call(client, 'codex_wait', { task_id: secondId, view: 'full', timeout_minutes: 1 });
  assert.equal(fullWait.kind, 'task');
  assert.equal(fullWait.status, 'SUCCESS');
  assert.match(String(fullWait.response), /mock response/);
  const afterFullWait = await call(client, 'codex_status', { view: 'tasks', workspace_dir });
  assert.equal((afterFullWait.tasks as { taskId: string }[]).some(item => item.taskId === secondId), false);
});

test('codex_wait 预算到期不中断任务，支持请求取消与并发 codex_cancel_task 唤醒', async t => {
  const { connect, workspace_dir } = fixture(t);
  const client = await connect();

  const started = await call(client, 'codex_ask', { workspace_dir, prompt: '[hang]', async_mode: true });
  assert.equal(started.status, 'RUNNING');
  const taskId = String(started.taskId);

  const timedOutWait = await call(client, 'codex_wait', { task_id: taskId, timeout_minutes: 0.002 });
  assert.equal(timedOutWait.kind, 'task');
  assert.equal(timedOutWait.summary, true);
  assert.equal(timedOutWait.status, 'RUNNING');

  const abort = new AbortController();
  const abortedWait = client.callTool(
    { name: 'codex_wait', arguments: { task_id: taskId, timeout_minutes: 1 } },
    CallToolResultSchema,
    { signal: abort.signal }
  );
  setTimeout(() => abort.abort(), 80);
  await assert.rejects(abortedWait);

  const stillRunning = await call(client, 'codex_status', { task_id: taskId, view: 'summary' });
  assert.equal(stillRunning.status, 'RUNNING');

  const waitForCancel = call(client, 'codex_wait', { task_id: taskId, timeout_minutes: 1 });
  const cancelled = await call(client, 'codex_cancel_task', { task_id: taskId });
  assert.equal(cancelled.status, 'CANCELLED');
  const woken = await waitForCancel;
  assert.equal(woken.kind, 'task');
  assert.equal(woken.summary, true);
  assert.equal(woken.status, 'CANCELLED');
});

test('codex_wait 在 STOPPING 阶段出现错误码时提前唤醒且不写领取标记', async t => {
  const { connect, env, workspace_dir } = fixture(t);
  const dir = path.join(env.CODEX_FOR_AGY_STATE_DIR, 'jobs-v1');
  mkdirSync(dir, { recursive: true });
  const taskId = 'task_' + randomUUID();
  const token = randomUUID();
  const now = Date.now();
  const record = {
    token, pid: process.pid, workspaceDir: workspace_dir, taskId, mode: 'ask',
    armed: true, startedAt: now - 5000, revision: 3, phase: 'STOPPING',
    progress: { files: 0, commands: 0 }, autoApprove: false, readOnly: true,
    executionStarted: true, status: 'RUNNING', errorCode: 'PROCESS_TERMINATION_UNCONFIRMED',
    error: '等待确认进程退出。', managedProcess: 'UNKNOWN', lastObservedAt: now
  };
  writeFileSync(path.join(dir, taskId + '.workspace'), JSON.stringify({ taskId, token, workspaceDir: workspace_dir }));
  writeFileSync(path.join(dir, taskId + '.json'), JSON.stringify(record));

  const client = await connect();
  const woken = await call(client, 'codex_wait', { task_id: taskId, timeout_minutes: 1 });
  assert.equal(woken.kind, 'task');
  assert.equal(woken.summary, true);
  assert.equal(woken.status, 'RUNNING');
  assert.equal(woken.currentPhase, 'STOPPING');
  assert.equal(woken.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
  assert.equal(existsSync(path.join(dir, taskId + '.collected')), false);
});
