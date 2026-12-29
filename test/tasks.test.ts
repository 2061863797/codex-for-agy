import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cancelTask, pruneTasks, submitTask, taskStatus } from '../src/tasks/index.js';
import { captureCreatedAt, pidExists, requireSelfIdentity } from '../src/tasks/identity.js';
import { stopped } from '../src/tasks/job.js';
import { coordinate, directory, MAX_COMPLETED_TASKS, POSIX_SYSTEM_DIRECTORIES, TASK_ARTIFACTS, validateWorkspaceSafety, write, writeTaskMarker } from '../src/tasks/store.js';
import type { Config, ToolResult } from '../src/types.js';

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-for-agy-')));
  const cwd = path.join(dir, '目录 with spaces'), stateDir = path.join(dir, 'state');
  fs.mkdirSync(cwd);
  const config: Config = {
    stateDir, codexPath: fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url)),
    defaultAutoApprove: true
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }));
  const tasks = async () => (await taskStatus(config, { workspace_dir: cwd, view: 'tasks' })).tasks as ToolResult[];
  return { dir, cwd, config, tasks };
}

async function ready(config: Config, taskId: string) {
  const end = Date.now() + 20_000;
  let data = await taskStatus(config, { task_id: taskId });
  while (!data.partialResponse && data.status === 'RUNNING' && Date.now() < end) {
    data = await taskStatus(config, { task_id: taskId, wait_for: 'revision', after_revision: Number(data.revision), wait_ms: 1500 });
  }
  assert.equal(data.status, 'RUNNING', JSON.stringify(data));
  assert.equal(data.partialResponse, 'mock');
  assert.equal(data.executionStarted, true);
  assert.equal(data.executionStatus, 'RUNNING');
}

test('执行期限与等待期限独立，终态摘要不领取任务', async t => {
  const { config, cwd, tasks } = fixture(t);
  const result = await submitTask(config, 'code', {
    workspace_dir: cwd, prompt: '[hang]', timeout_minutes: 0.001, execution_timeout_minutes: 0.08
  });
  assert.equal(result.status, 'RUNNING', JSON.stringify(result));
  const task_id = String(result.taskId);
  const summary = await taskStatus(config, { task_id, view: 'summary', wait_for: 'terminal', wait_ms: 20_000 });
  assert.equal(summary.status, 'TIMEOUT', JSON.stringify(summary));
  assert.equal(summary.executionStatus, 'TIMEOUT', JSON.stringify(summary));
  assert.equal(summary.deadlineAt, Number(result.startedAt) + 4800);
  assert.equal(summary.errorMessage, summary.error);
  assert.ok(!('partialResponse' in summary));
  const found = await tasks();
  assert.equal(found.length, 1);
  assert.equal(found[0].taskId, task_id);
  assert.ok(!('conversationId' in found[0]) && !('response' in found[0]));
  assert.equal((await taskStatus(config, { task_id })).status, 'TIMEOUT');
  assert.deepEqual(await tasks(), []);
});

test('断开原请求后可按目录找回、按 ID 取消，重叠目录被拒绝', async t => {
  const { config, dir, cwd, tasks } = fixture(t);
  const request = new AbortController();
  const run = submitTask(config, 'code', { workspace_dir: cwd, prompt: '[hang]' }, request.signal);
  request.abort();
  const task = await run;
  const taskId = String(task.taskId);
  assert.equal(task.status, 'RUNNING', JSON.stringify(task));
  assert.equal((await tasks())[0]?.taskId, task.taskId);
  const child = path.join(cwd, 'child');
  fs.mkdirSync(child);
  for (const workspace_dir of [cwd, child, dir]) {
    const conflict = await submitTask(config, 'ask', { workspace_dir, prompt: 'read only' });
    assert.equal(conflict.errorCode, 'WORKSPACE_BUSY', JSON.stringify(conflict));
  }
  await ready(config, taskId);
  const cancelled = await cancelTask(config, taskId);
  assert.equal(cancelled.status, 'CANCELLED', JSON.stringify(cancelled));
  assert.equal(cancelled.partialResponse, 'mock');
  assert.equal((await cancelTask(config, taskId)).status, 'CANCELLED');
  assert.deepEqual(await tasks(), []);
});

test('中断到达时已完成的执行保留正常结果，续接沿用会话设置并重新计算权限', async t => {
  const { config, cwd, dir } = fixture(t);
  const task = await submitTask(config, 'code', { workspace_dir: cwd, prompt: '[race]', async_mode: true,
    model: 'test-alt', effort: 'high', auto_approve: false });
  const id = String(task.taskId);
  await ready(config, id);
  const result = await cancelTask(config, id);
  assert.equal(result.status, 'SUCCESS', JSON.stringify(result));
  assert.match(String(result.response), /mock response/);
  const conversation_id = String(result.conversationId);
  const mismatch = await submitTask(config, 'ask', { workspace_dir: dir, prompt: 'mismatch', conversation_id });
  assert.equal(mismatch.errorCode, 'CONVERSATION_WORKSPACE_MISMATCH');
  const next = await submitTask({ ...config, defaultModel: 'test-model' }, 'code', {
    workspace_dir: cwd, prompt: 'next', conversation_id, effort: 'low'
  });
  assert.equal(next.status, 'SUCCESS', JSON.stringify(next));
  assert.equal(next.model, 'test-alt');
  assert.equal(next.effort, 'low');
  assert.equal(next.autoApprove, true);
  assert.equal(next.conversationId, conversation_id);
  assert.notEqual(next.taskId, id);
});

test('续接校验或启动失败不覆盖原模型和强度，成功切换后才继承新设置', async t => {
  const { config, cwd } = fixture(t);
  const input = { workspace_dir: cwd, prompt: 'first', model: 'test-model', effort: 'high' };
  const first = await submitTask(config, 'code', input);
  assert.equal(first.status, 'SUCCESS', JSON.stringify(first));
  const conversation_id = String(first.conversationId);
  const resume = { workspace_dir: cwd, prompt: 'resume', conversation_id };
  for (const [override, expected] of [
    [{ model: 'invalid-model' }, 'MODEL_UNAVAILABLE'],
    [{ model: 'test-alt', effort: 'xhigh' }, 'EFFORT_UNAVAILABLE'],
    [{ model: 'test-alt', effort: 'low', prompt: '[reject-start]' }, 'APP_SERVER_RPC']
  ] as const) {
    const failed = await submitTask(config, 'code', { ...resume, ...override });
    assert.equal(failed.errorCode, expected, JSON.stringify(failed));
    const retry = await submitTask(config, 'ask', resume);
    assert.equal(retry.status, 'SUCCESS', JSON.stringify(retry));
    assert.equal(retry.model, input.model);
    assert.equal(retry.effort, input.effort);
  }
  const changed = await submitTask(config, 'code', { ...resume, model: 'test-alt', effort: 'low' });
  assert.equal(changed.status, 'SUCCESS', JSON.stringify(changed));
  const inherited = await submitTask(config, 'ask', resume);
  assert.equal(inherited.status, 'SUCCESS', JSON.stringify(inherited));
  assert.equal(inherited.model, 'test-alt');
  assert.equal(inherited.effort, 'low');
});

test('只读期间检出已有脏文件内容变化，清除启动参数，诊断日志不写入正文', async t => {
  const { config, cwd } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'ignore' });
  git('init');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '--no-verify', '-m', 'initial');
  fs.writeFileSync(path.join(cwd, 'mock-change.txt'), 'before');
  const result = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: '[write] no-log-please', debug_log: true });
  assert.equal(result.status, 'SUCCESS', JSON.stringify(result));
  assert.equal(result.workspaceChanged, true);
  assert.deepEqual(result.workspaceChangeSummary, ['mock-change.txt']);
  const log = fs.readFileSync(String(result.debugLogPath), 'utf8');
  assert.ok(!log.includes('no-log-please') && !log.includes('mock response'));
  assert.ok(!fs.readdirSync(path.dirname(String(result.debugLogPath))).some(name => name.endsWith('.launch')));
});

test('拒绝非法路径、未知会话和错误任务标识', async t => {
  const { config, cwd } = fixture(t);
  const run = (workspace_dir: string, conversation_id?: string) => submitTask(config, 'code', { prompt: 'check', workspace_dir, conversation_id });
  assert.equal((await run('relative')).errorCode, 'INVALID_ARGUMENT');
  assert.equal((await run(cwd, 'unknown')).errorCode, 'CONVERSATION_UNKNOWN');
  assert.equal((await taskStatus(config, { task_id: '../outside' })).errorCode, 'TASK_NOT_FOUND');
  assert.equal((await cancelTask(config, 'fakeId')).errorCode, 'TASK_NOT_FOUND');
});

test('Windows worker 未正常收尾时，独立监护清理仍在运行的子进程后才生成凭据',
  { skip: process.platform !== 'win32' }, async t => {
    const { cwd } = fixture(t);
    const file = path.join(cwd, 'worker-test'), token = randomUUID();
    const proc = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { armJob } from './src/tasks/job.ts';
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      await armJob(process.argv[1], process.argv[2]);
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
        { detached: true, stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(process.argv[1] + '.child', String(child.pid));
      process.exit(7);
    `, file, token], { windowsHide: true, timeout: 20_000, encoding: 'utf8' });
    assert.equal(proc.status, 7, proc.stderr);
    const child = Number(fs.readFileSync(file + '.child', 'utf8'));
    assert.ok(Number.isInteger(child) && child > 0);
    const until = Date.now() + 6000;
    while (!stopped(file, token) && Date.now() < until) await sleep(50);
    assert.ok(stopped(file, token));
    assert.ok(!pidExists(child));
    assert.ok(!stopped(file, randomUUID()));
  });

test('保留错误的任务记录并阻止重叠提交，不影响其他工作区', async t => {
  const { config, dir, cwd } = fixture(t);
  const taskId = 'task_' + randomUUID(), file = path.join(directory(config), taskId);
  fs.writeFileSync(file + '.workspace', JSON.stringify({ taskId, token: randomUUID(), workspaceDir: cwd }));
  fs.writeFileSync(file + '.json', 'invalid');
  const blocked = await submitTask(config, 'code', { workspace_dir: cwd, prompt: 'same' });
  assert.equal(blocked.errorCode, 'TASK_RECORD_INVALID');
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  const independent = await submitTask(config, 'code', { workspace_dir: other, prompt: 'other' });
  assert.equal(independent.status, 'SUCCESS', JSON.stringify(independent));
  assert.equal(fs.readFileSync(file + '.json', 'utf8'), 'invalid');
});

test('历史任务错误再次返回时隐藏旧版遗漏的认证凭据，保留原记录', async t => {
  const { config, cwd } = fixture(t);
  const result = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: '[fail]' });
  assert.equal(result.status, 'FAILED');
  const task_id = String(result.taskId);
  const file = path.join(directory(config), task_id + '.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.error = 'HTTP 401 Authorization: [已隐藏] legacy-credential';
  const old = JSON.stringify(data);
  fs.writeFileSync(file, old);
  for (const view of ['summary', 'full'] as const) {
    const status = await taskStatus(config, { task_id, view });
    assert.match(String(status.error), /HTTP 401/);
    assert.doesNotMatch(String(status.error), /legacy-credential/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), old);
});

test('目录登记损坏或丢失时用完整任务记录核对占用，独立项目可运行', async t => {
  const { config, dir, cwd, tasks } = fixture(t);
  const run = await submitTask(config, 'code', { workspace_dir: cwd, prompt: '[hang]', async_mode: true });
  const id = String(run.taskId);
  const file = path.join(directory(config), id);
  const other = path.join(dir, 'other'), child = path.join(cwd, 'child');
  fs.mkdirSync(other);
  fs.mkdirSync(child);
  try {
    await ready(config, id);
    fs.writeFileSync(file + '.workspace', 'broken');
    for (const workspace_dir of [cwd, dir, child]) {
      assert.equal((await submitTask(config, 'code', { workspace_dir, prompt: 'blocked' })).errorCode, 'WORKSPACE_BUSY');
    }
    assert.equal((await tasks())[0].taskId, id);
    const independent = await submitTask(config, 'code', { workspace_dir: other, prompt: 'independent' });
    assert.equal(independent.status, 'SUCCESS', JSON.stringify(independent));
    assert.equal(fs.readFileSync(file + '.workspace', 'utf8'), 'broken');
    fs.unlinkSync(file + '.workspace');
    assert.equal((await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'blocked' })).errorCode, 'WORKSPACE_BUSY');
    assert.equal((await tasks())[0].taskId, id);
  } finally {
    await cancelTask(config, id);
  }
  assert.equal((await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'free' })).status, 'SUCCESS');
});

test('损坏的孤立登记保留原件，存在无法核验的任务痕迹时拒绝新提交', async t => {
  const { config, cwd } = fixture(t);
  const file = path.join(directory(config), 'task_' + randomUUID());
  const run = () => submitTask(config, 'code', { workspace_dir: cwd, prompt: 'check' });
  fs.writeFileSync(file + '.workspace', 'broken');
  assert.equal((await run()).status, 'SUCCESS');
  assert.equal(fs.readFileSync(file + '.workspace', 'utf8'), 'broken');
  fs.writeFileSync(file + '.armed', randomUUID());
  assert.equal((await run()).errorCode, 'WORKSPACE_RECORD_INVALID');
  fs.writeFileSync(file + '.json', 'broken');
  assert.equal((await run()).errorCode, 'WORKSPACE_RECORD_INVALID');
  fs.writeFileSync(file + '.json', JSON.stringify({ taskId: 'task_' + randomUUID(), workspaceDir: cwd }));
  assert.equal((await run()).errorCode, 'WORKSPACE_RECORD_INVALID');
  fs.unlinkSync(file + '.workspace');
  fs.unlinkSync(file + '.json');
  const blocked = await run();
  assert.equal(blocked.errorCode, 'WORKSPACE_RECORD_INVALID');
  assert.ok(String(blocked.error).includes(path.basename(file)));
});

test('拒绝磁盘根目录、用户主目录本身及系统目录，但允许项目子目录', async t => {
  const { config, dir, cwd } = fixture(t);
  const rootDrive = path.parse(cwd).root;
  assert.equal(validateWorkspaceSafety(rootDrive).safe, false);
  assert.equal((await submitTask(config, 'ask', { workspace_dir: rootDrive, prompt: 'root' })).errorCode, 'INVALID_WORKSPACE');

  const fakeHome = path.join(dir, 'fake-home');
  const subProject = path.join(fakeHome, 'projects', 'demo');
  fs.mkdirSync(subProject, { recursive: true });
  t.mock.method(os, 'homedir', () => fakeHome);
  assert.equal(validateWorkspaceSafety(fakeHome).safe, false);
  assert.equal(validateWorkspaceSafety(fakeHome + path.sep).safe, false);
  assert.equal((await submitTask(config, 'ask', { workspace_dir: fakeHome, prompt: 'home' })).errorCode, 'INVALID_WORKSPACE');
  assert.equal(validateWorkspaceSafety(subProject).safe, true);

  const link = path.join(dir, 'home-link');
  fs.symlinkSync(fakeHome, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(validateWorkspaceSafety(link).safe, false);
  assert.equal((await submitTask(config, 'ask', { workspace_dir: link, prompt: 'link' })).errorCode, 'INVALID_WORKSPACE');
  assert.equal(validateWorkspaceSafety(path.join(link, 'projects', 'demo')).safe, true);

  if (process.platform === 'win32') {
    const winDir = process.env.WINDIR ?? 'C:\\Windows';
    assert.equal(validateWorkspaceSafety(winDir).safe, false);
    assert.equal((await submitTask(config, 'ask', { workspace_dir: winDir, prompt: 'win' })).errorCode, 'INVALID_WORKSPACE');
    assert.equal(validateWorkspaceSafety(process.env.ProgramFiles ?? 'C:\\Program Files').safe, false);
  }

  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    t.mock.method(path, 'resolve', path.posix.resolve);
    t.mock.method(path, 'parse', path.posix.parse);
    t.mock.method(fs.realpathSync, 'native', ((v: fs.PathLike) => path.posix.resolve(String(v))) as typeof fs.realpathSync.native);
    t.mock.method(os, 'homedir', () => '/Users/fixture');
    for (const sysDir of POSIX_SYSTEM_DIRECTORIES) {
      assert.equal(validateWorkspaceSafety(sysDir).safe, false, sysDir);
      assert.equal(validateWorkspaceSafety(sysDir + '/nested/project').safe, false, sysDir);
    }
    assert.equal(validateWorkspaceSafety('/private/var/folders/x/T/proj').safe, false);
    assert.equal(validateWorkspaceSafety('/tmp/proj').safe, true);
    assert.equal(validateWorkspaceSafety('/etcetera/proj').safe, true);
    assert.equal(validateWorkspaceSafety('/Users/fixture/proj').safe, true);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

function writeEntry(dir: string, cwd: string, overrides: Record<string, unknown> = {}) {
  const taskId = 'task_' + randomUUID(), token = randomUUID();
  const file = path.join(dir, taskId);
  fs.writeFileSync(file + '.workspace', JSON.stringify({ taskId, token, workspaceDir: cwd }));
  fs.writeFileSync(file + '.json', JSON.stringify({
    token, taskId, pid: 999999, armed: false, startedAt: 1000, finishedAt: 2000,
    workspaceDir: cwd, mode: 'ask', revision: 2, phase: 'SUCCESS',
    progress: { files: 0, commands: 0 }, autoApprove: false, readOnly: true,
    status: 'SUCCESS', ...overrides
  }));
  return { taskId, file, token };
}

test('诊断日志仅统计普通文件大小，lstat 显示非普通文件时返回零字节', async t => {
  const { config, cwd } = fixture(t);
  const debugLogPath = path.join(cwd, 'debug.log');
  fs.writeFileSync(debugLogPath, 'abc');
  const { taskId } = writeEntry(directory(config), cwd, { debugLogPath });
  const log = async () => (await taskStatus(config, { task_id: taskId })).rawLog as ToolResult;
  assert.equal((await log()).writtenBytes, 3);
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) =>
    args[0] === debugLogPath ? { isFile: (): boolean => false, size: 42 } : stat(...args));
  assert.equal((await log()).writtenBytes, 0);
});

test('v3 领取结果时历史清理已完成，不留下孤立的领取标记', async t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const { file, taskId } = writeEntry(dir, cwd, { response: 'saved' });
  const kept = writeEntry(dir, cwd, { finishedAt: 3000 });
  const link = fs.linkSync;
  let removed: number | undefined;
  const hook = t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
    if (dest === file + '.collected') {
      hook.mock.restore();
      removed = pruneTasks(dir, 1);
    }
    link(src, dest);
  });
  const result = await taskStatus(config, { task_id: taskId });
  assert.equal(removed, 1);
  assert.equal(result.response, 'saved');
  assert.ok(fs.existsSync(kept.file + '.json'));
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(taskId)), []);
});

test('v3 结束时间为零的历史任务保留原终态和耗时，不触发恢复', async t => {
  const { config, cwd } = fixture(t);
  const { file, taskId } = writeEntry(directory(config), cwd, { startedAt: 0, finishedAt: 0, response: 'kept' });
  const original = fs.readFileSync(file + '.json', 'utf8');
  const result = await taskStatus(config, { task_id: taskId });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(result.finishedAt, 0);
  assert.equal(result.elapsedSeconds, 0);
  assert.equal(result.response, 'kept');
  assert.equal(fs.existsSync(file + '.recovered'), false);
  assert.equal(fs.readFileSync(file + '.json', 'utf8'), original);
});

test('v3 进程意外退出时根据匹配的取消时间和执行期限恢复终态', async t => {
  const { config, cwd } = fixture(t);
  for (const [time, valid, expected] of [
    [1900, true, 'CANCELLED'], [2000, true, 'TIMEOUT'], [2100, true, 'TIMEOUT'], [1900, false, 'TIMEOUT']
  ] as const) {
    const { file, taskId, token } = writeEntry(directory(config), cwd, {
      status: 'RUNNING', phase: 'running', deadline: 2000, finishedAt: undefined,
      executionStarted: true, executionStatus: 'RUNNING', managedProcess: 'ALIVE'
    });
    fs.writeFileSync(file + '.cancel', JSON.stringify({ time, token: valid ? token : randomUUID() }));
    const result = await taskStatus(config, { task_id: taskId });
    assert.equal(result.status, expected);
    assert.equal(result.errorCode, expected);
    assert.equal(result.executionStatus, expected);
    assert.equal(result.managedProcess, 'EXITED');
  }
});

test('v3 异常退出后跨越期限重读，终态、版本、耗时和原始记录保持稳定', async t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const now = Date.now();
  const { file, taskId, token } = writeEntry(dir, cwd, { status: 'RUNNING', phase: 'running',
    armed: process.platform === 'win32', executionStarted: true, executionStatus: 'RUNNING',
    startedAt: now - 3000, deadline: now + 20_000, finishedAt: undefined });
  if (process.platform === 'win32') {
    fs.writeFileSync(file + '.armed', token);
    fs.writeFileSync(file + '.stopped', token);
  }
  const original = fs.readFileSync(file + '.json', 'utf8');
  let clock = now + 7000;
  t.mock.method(Date, 'now', () => clock);
  const first = await taskStatus(config, { task_id: taskId });
  assert.equal(first.errorCode, 'WORKER_INTERRUPTED');
  clock += 80_000;
  const second = await taskStatus(config, { task_id: taskId, after_revision: Number(first.revision) });
  assert.equal(second.errorCode, first.errorCode);
  assert.equal(second.elapsedSeconds, first.elapsedSeconds);
  assert.equal(second.revision, first.revision);
  assert.equal(typeof first.finishedAt, 'number');
  assert.equal(second.finishedAt, first.finishedAt);
  assert.equal(fs.readFileSync(file + '.json', 'utf8'), original);
});

test('v3 异常退出并发恢复读取首份结论，错配凭据保留且拒绝领取', async t => {
  const { config, cwd } = fixture(t);
  const { file, taskId, token } = writeEntry(directory(config), cwd, {
    status: 'RUNNING', phase: 'running', finishedAt: undefined, deadline: 3000
  });
  const marker = file + '.recovered';
  const first = { token, revision: 2, finishedAt: 2000, status: 'FAILED' };
  const link = fs.linkSync;
  const race = t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
    if (dest === marker) fs.writeFileSync(marker, JSON.stringify(first), { flag: 'wx' });
    link(src, dest);
  });
  const result = await taskStatus(config, { task_id: taskId, view: 'summary' });
  race.mock.restore();
  assert.equal(result.errorCode, 'WORKER_INTERRUPTED');
  assert.equal(result.finishedAt, 2000);
  assert.equal(result.elapsedSeconds, 1);
  fs.writeFileSync(marker, JSON.stringify({ ...first, token: randomUUID() }));
  assert.equal((await taskStatus(config, { task_id: taskId })).errorCode, 'TASK_RECORD_INVALID');
  assert.equal(fs.existsSync(file + '.collected'), false);
  assert.equal(fs.existsSync(marker), true);
});

for (const raceAt of ['receipt', 'publish']) {
  test('v3 异常退出恢复期间清理历史任务，不中断列表或重建孤立文件 ' + raceAt, async t => {
    const { config, cwd } = fixture(t);
    const dir = directory(config);
    const { file, token } = writeEntry(dir, cwd, {
      status: 'RUNNING', phase: 'running', armed: process.platform === 'win32', finishedAt: undefined
    });
    if (process.platform === 'win32') {
      fs.writeFileSync(file + '.armed', token);
      fs.writeFileSync(file + '.stopped', token);
    }
    const kept = writeEntry(dir, cwd, { finishedAt: Date.now() + 30_000 });
    const marker = file + '.recovered';
    const exists = fs.existsSync, link = fs.linkSync;
    let removed: number | undefined;
    const prune = () => {
      t.mock.restoreAll();
      removed = pruneTasks(dir, 1);
    };
    if (raceAt === 'receipt') {
      t.mock.method(fs, 'existsSync', (name: fs.PathLike) => {
        const present = exists(name);
        if (name === marker) prune();
        return present;
      });
    } else {
      t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
        if (dest === marker) prune();
        link(src, dest);
      });
    }
    const list = await taskStatus(config, { workspace_dir: cwd, view: 'tasks' });
    assert.equal(removed, 1);
    assert.equal(list.status, 'SUCCESS', JSON.stringify(list));
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual((list.tasks as ToolResult[]).map(task => task.taskId), [kept.taskId]);
  });
}

test('升级后仅跳过已核实退出的旧版孤立标记，保留原件', { skip: process.platform !== 'win32' }, async t => {
  const { config, dir, cwd } = fixture(t);
  const base = path.join(directory(config), 'task_' + randomUUID());
  const token = randomUUID();
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  const list = () => taskStatus(config, { workspace_dir: other, view: 'tasks' });
  fs.writeFileSync(base + '.armed', token);
  fs.writeFileSync(base + '.stopped', token);
  assert.deepEqual((await list()).tasks, []);
  const result = await submitTask(config, 'ask', { workspace_dir: other, prompt: 'independent' });
  assert.equal(result.status, 'SUCCESS', JSON.stringify(result));
  assert.equal(fs.readFileSync(base + '.armed', 'utf8'), token);
  assert.equal(fs.readFileSync(base + '.stopped', 'utf8'), token);
  for (const suffix of ['.launch', '.arming', '.stopping', '.json', '.workspace']) {
    fs.writeFileSync(base + suffix, 'broken');
    assert.equal((await list()).errorCode, 'WORKSPACE_RECORD_INVALID', suffix);
    fs.unlinkSync(base + suffix);
  }
  fs.unlinkSync(base + '.stopped');
  fs.linkSync(base + '.armed', base + '.stopped');
  assert.equal((await list()).errorCode, 'WORKSPACE_RECORD_INVALID');
  fs.unlinkSync(base + '.stopped');
  for (const [armed, stopped] of [[token, randomUUID()], ['bad', 'bad'], ['', '']]) {
    fs.writeFileSync(base + '.armed', armed);
    fs.writeFileSync(base + '.stopped', stopped);
    assert.equal((await list()).errorCode, 'WORKSPACE_RECORD_INVALID');
    assert.equal((await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'blocked' })).errorCode,
      'WORKSPACE_RECORD_INVALID');
  }
});

for (const locked of ['none', 'unlink', 'read']) {
  test('工作区登记失败时回收本次临时记录，未接单任务不进列表，正文故障 ' + locked, async t => {
    const { config, cwd, tasks } = fixture(t);
    const dir = directory(config);
    const link = fs.linkSync;
    let file = '', pid = 0;
    const fault = t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(dest).endsWith('.workspace')) {
        file = String(dest).slice(0, -10);
        pid = JSON.parse(fs.readFileSync(file + '.json', 'utf8')).pid;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return link(src, dest);
    });
    const unlink = fs.unlinkSync, read = fs.readFileSync;
    const lock = locked === 'unlink' ? t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
      if (target === file + '.json') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      unlink(target);
    }) : locked === 'read' ? t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      if (pid && args[0] === file + '.json') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return read(...args);
    }) : undefined;
    const failed = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'never run', async_mode: true });
    const other = path.join(path.dirname(cwd), 'other');
    fs.mkdirSync(other);
    const unrelated = await taskStatus(config, { workspace_dir: other, view: 'tasks' });
    lock?.mock.restore();
    fault.mock.restore();
    assert.equal(failed.errorCode, 'STATE_HARDLINK_UNAVAILABLE');
    assert.equal(failed.taskId, undefined);
    assert.equal(path.dirname(file), dir);
    assert.equal(unrelated.status, 'SUCCESS', JSON.stringify(unrelated));
    assert.deepEqual(await tasks(), []);
    const end = Date.now() + 6000;
    while (pidExists(pid) && Date.now() < end) await sleep(25);
    assert.equal(pidExists(pid), false);
    assert.deepEqual(await tasks(), []);
    if (locked !== 'none') assert.equal(pruneTasks(dir), 1);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal((await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'retry' })).status, 'SUCCESS');
  });
}

for (const suffix of ['.json', '.workspace']) {
  test('创建 ' + suffix + ' 硬链接后报错，按实际登记结果处理', async t => {
    const { config, cwd, tasks } = fixture(t);
    const dir = directory(config);
    const link = fs.linkSync;
    const fault = t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
      link(src, dest);
      if (String(dest).endsWith(suffix)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    const result = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'one' });
    fault.mock.restore();
    if (suffix === '.json') {
      assert.equal(result.errorCode, 'STATE_HARDLINK_UNAVAILABLE');
      assert.deepEqual(fs.readdirSync(dir), []);
    } else {
      assert.equal(result.status, 'SUCCESS', JSON.stringify(result));
      assert.deepEqual((await tasks()).map(task => task.taskId), [result.taskId]);
    }
  });
}

test('目录登记硬链接冲突时回收本次任务正文，保留冲突登记供人工核对', async t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const link = fs.linkSync;
  let file = '';
  const fault = t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
    if (String(dest).endsWith('.workspace')) {
      file = String(dest).slice(0, -10);
      const task = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
      fs.writeFileSync(dest, JSON.stringify({ taskId: task.taskId, token: randomUUID(), workspaceDir: cwd }));
    }
    return link(src, dest);
  });
  const result = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'collision', async_mode: true });
  fault.mock.restore();
  assert.equal(result.errorCode, 'WORKER_START_FAILED');
  assert.equal(fs.existsSync(file + '.json'), false);
  assert.equal(fs.existsSync(file + '.workspace'), true);
  assert.equal((await taskStatus(config, { workspace_dir: cwd, view: 'tasks' })).errorCode, 'TASK_RECORD_INVALID');
  assert.equal(path.dirname(file), dir);
});

test('历史清理在各个文件处中断后能重试，保留最新任务', async t => {
  for (const suffix of TASK_ARTIFACTS) {
    await t.test(suffix, t => {
      const { config, cwd } = fixture(t);
      const dir = directory(config);
      const old = writeEntry(dir, cwd, { armed: process.platform === 'win32' });
      const kept = writeEntry(dir, cwd, { finishedAt: 3000 });
      for (const name of TASK_ARTIFACTS) {
        if (!['.workspace', '.json', '.pruning'].includes(name)) fs.writeFileSync(old.file + name, old.token);
      }
      const unlink = fs.unlinkSync;
      const lock = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
        if (file === old.file + suffix) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        unlink(file);
      });
      try { assert.throws(() => pruneTasks(dir, 1), { code: 'EBUSY' }); }
      finally { lock.mock.restore(); }
      assert.equal(pruneTasks(dir, 1), 1, suffix);
      assert.equal(pruneTasks(dir, 1), 0);
      assert.deepEqual(fs.readdirSync(dir).sort(), [kept.taskId + '.json', kept.taskId + '.workspace']);
    });
  }
});

test('识别旧版清理中断遗留的正文，未确认退出、登记损坏或凭据不符时保留', { skip: process.platform !== 'win32' }, t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const good = writeEntry(dir, cwd, { armed: true });
  const unknown = writeEntry(dir, cwd, { armed: true });
  const wrong = writeEntry(dir, cwd, { armed: true });
  const broken = writeEntry(dir, cwd, { armed: true });
  for (const item of [good, unknown, wrong]) fs.unlinkSync(item.file + '.workspace');
  fs.writeFileSync(good.file + '.stopped', good.token);
  fs.writeFileSync(wrong.file + '.stopped', randomUUID());
  fs.writeFileSync(broken.file + '.workspace', 'broken');
  fs.writeFileSync(broken.file + '.stopped', broken.token);
  assert.equal(pruneTasks(dir, 0), 1);
  assert.ok(!fs.existsSync(good.file + '.json'));
  for (const item of [unknown, wrong, broken]) assert.ok(fs.existsSync(item.file + '.json'));
});

test('重试清理先核验身份和退出状态，拒绝错配、损坏和仍在运行的任务', t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const running = writeEntry(dir, cwd, { pid: process.pid, createdAt: requireSelfIdentity(),
    status: 'RUNNING', phase: 'RUNNING', finishedAt: undefined });
  const damaged = writeEntry(dir, cwd);
  const mismatch = writeEntry(dir, cwd);
  const items = [running, damaged, mismatch];
  if (process.platform === 'win32') {
    const unconfirmed = writeEntry(dir, cwd, { armed: true });
    fs.writeFileSync(unconfirmed.file + '.armed', unconfirmed.token);
    items.push(unconfirmed);
  }
  for (const { file, taskId, token } of items) {
    fs.writeFileSync(file + '.pruning', file === damaged.file ? 'broken' :
      JSON.stringify({ taskId, token: file === mismatch.file ? randomUUID() : token, workspaceDir: cwd }));
  }
  assert.equal(pruneTasks(dir), 0);
  for (const { file } of items) assert.ok(fs.existsSync(file + '.json'));
});

test('只剩清理凭据时，退出凭据正确可跳过，错配或损坏必须阻断', async t => {
  const { config, cwd, dir } = fixture(t);
  const file = path.join(directory(config), 'task_' + randomUUID());
  const token = randomUUID();
  const ticket = { taskId: path.basename(file), token, workspaceDir: cwd };
  fs.writeFileSync(file + '.pruning', JSON.stringify(ticket));
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  assert.equal((await taskStatus(config, { workspace_dir: other, view: 'tasks' })).status, 'SUCCESS');
  fs.writeFileSync(file + '.stopped', token);
  assert.equal((await taskStatus(config, { workspace_dir: cwd, view: 'tasks' })).status, 'SUCCESS');
  fs.writeFileSync(file + '.stopped', randomUUID());
  assert.equal((await taskStatus(config, { workspace_dir: cwd, view: 'tasks' })).errorCode, 'WORKSPACE_RECORD_INVALID');
  fs.writeFileSync(file + '.pruning', 'broken');
  assert.equal((await taskStatus(config, { workspace_dir: other, view: 'tasks' })).errorCode, 'WORKSPACE_RECORD_INVALID');
});

test('历史文件占用时其他过期任务照常清理，解除占用后无需再次超限', t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const old = writeEntry(dir, cwd);
  const other = writeEntry(dir, cwd);
  const unlink = fs.unlinkSync;
  const lock = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (file === old.file + '.json') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlink(file);
  });
  try { assert.throws(() => pruneTasks(dir, 0), { code: 'EBUSY' }); }
  finally { lock.mock.restore(); }
  assert.equal(fs.existsSync(other.file + '.json'), false);
  assert.equal(pruneTasks(dir), 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

for (const suffix of process.platform === 'win32' ? ['.workspace', '.json', '.stopped'] : ['.workspace', '.json']) {
  test('列出任务时恰在读取 ' + suffix + ' 前清理旧任务，仍能找回其余任务', async t => {
    const { config, cwd } = fixture(t);
    const dir = directory(config);
    const old = writeEntry(dir, cwd, { armed: process.platform === 'win32' });
    fs.writeFileSync(old.file + '.armed', old.token);
    fs.writeFileSync(old.file + '.stopped', old.token);
    const kept = writeEntry(dir, cwd, { finishedAt: 3000 });
    // 目录快照已取得，在指定读取点插入一次实际清理，不依赖进程调度或计时。
    const stat = fs.lstatSync;
    let removed = 0;
    const hook = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) => {
      if (args[0] === old.file + suffix) {
        hook.mock.restore();
        removed = pruneTasks(dir, 1);
      }
      return stat(...args);
    });
    const list = await taskStatus(config, { workspace_dir: cwd, view: 'tasks' });
    assert.equal(removed, 1);
    assert.equal(list.status, 'SUCCESS', JSON.stringify(list));
    assert.deepEqual((list.tasks as ToolResult[]).map(task => task.taskId), [kept.taskId]);
  });
}

test('列出任务时仍报告真实的记录损坏、身份不符和孤立进程标记', async t => {
  const { config, cwd } = fixture(t);
  const { file, token } = writeEntry(directory(config), cwd);
  const list = () => taskStatus(config, { workspace_dir: cwd, view: 'tasks' });
  const task = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
  fs.writeFileSync(file + '.json', JSON.stringify({ ...task, token: randomUUID() }));
  assert.equal((await list()).errorCode, 'TASK_RECORD_INVALID');
  fs.writeFileSync(file + '.json', 'broken');
  assert.equal((await list()).errorCode, 'TASK_RECORD_INVALID');
  fs.unlinkSync(file + '.json');
  assert.equal((await list()).errorCode, 'TASK_RECORD_INVALID');
  fs.writeFileSync(file + '.armed', token);
  fs.unlinkSync(file + '.workspace');
  assert.equal((await list()).errorCode, 'WORKSPACE_RECORD_INVALID');
});

test('清理超出上限的已确认历史任务，保留最新 100 条与运行中、未确认及损坏记录', t => {
  const { config, cwd } = fixture(t);
  const jobsDir = directory(config);

  const oldFiles: string[] = [];
  const keptFiles: string[] = [];
  for (let i = 0; i < MAX_COMPLETED_TASKS + 5; i++) {
    const { file, token } = writeEntry(jobsDir, cwd, { finishedAt: 10_000 + i });
    fs.writeFileSync(file + '.stopped', token);
    fs.writeFileSync(file + '.collected', 'true');
    fs.writeFileSync(file + '.log', '{"phase":"SUCCESS"}\n');
    (i < 5 ? oldFiles : keptFiles).push(file);
  }

  const running = writeEntry(jobsDir, cwd, {
    status: 'RUNNING', phase: 'RUNNING', pid: process.pid, createdAt: requireSelfIdentity(), finishedAt: undefined
  });
  const unconfirmed = process.platform === 'win32'
    ? writeEntry(jobsDir, cwd, { armed: true, finishedAt: 1 })
    : undefined;
  const corruptFile = path.join(jobsDir, 'task_' + randomUUID());
  fs.writeFileSync(corruptFile + '.workspace', JSON.stringify({ taskId: path.basename(corruptFile), token: randomUUID(), workspaceDir: cwd }));
  fs.writeFileSync(corruptFile + '.json', 'invalid');
  const damaged = writeEntry(jobsDir, cwd);
  fs.writeFileSync(damaged.file + '.workspace', 'broken');
  const sessionFile = path.join(jobsDir, 'session-preserved.json');
  fs.writeFileSync(sessionFile, '{"conversationId":"c1"}');

  assert.equal(pruneTasks(jobsDir), 5);
  for (const file of oldFiles) {
    for (const suffix of TASK_ARTIFACTS) assert.equal(fs.existsSync(file + suffix), false, file + suffix);
  }
  for (const file of keptFiles) assert.equal(fs.existsSync(file + '.json'), true);
  assert.equal(fs.existsSync(running.file + '.json'), true);
  if (unconfirmed) assert.equal(fs.existsSync(unconfirmed.file + '.json'), true);
  assert.equal(fs.readFileSync(corruptFile + '.json', 'utf8'), 'invalid');
  assert.equal(fs.readFileSync(damaged.file + '.workspace', 'utf8'), 'broken');
  assert.equal(fs.existsSync(damaged.file + '.json'), true);
  assert.equal(fs.existsSync(sessionFile), true);
});

test('清理被占用的进程保护标记失败时仍能核验任务目录', { skip: process.platform !== 'win32' }, async t => {
  const { config, cwd } = fixture(t);
  const result = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'done' });
  assert.equal(result.status, 'SUCCESS');
  const dir = directory(config);
  const armed = path.join(dir, result.taskId + '.armed');
  const unlink = fs.unlinkSync;
  const locked = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (file === armed) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlink(file);
  });
  try { assert.throws(() => pruneTasks(dir, 0), { code: 'EBUSY' }); }
  finally { locked.mock.restore(); }
  const after = await taskStatus(config, { workspace_dir: cwd, view: 'tasks' });
  assert.equal(after.status, 'SUCCESS', JSON.stringify(after));
  assert.equal((after.tasks as ToolResult[])[0].taskId, result.taskId);
  assert.equal(pruneTasks(dir, 0), 1);
});

test('directory() 拦截符号链接和 UNC 状态目录，write() 在瞬时 EPERM 后自动重试成功', t => {
  const { dir, cwd } = fixture(t);
  const linkedState = path.join(dir, 'linked-state');
  fs.symlinkSync(cwd, linkedState, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => directory({ stateDir: linkedState, defaultAutoApprove: true }),
    err => (err as { code?: string }).code === 'STATE_DIR_UNAVAILABLE');

  if (process.platform === 'win32') {
    assert.throws(() => directory({ stateDir: '\\\\server\\share\\state', defaultAutoApprove: true }),
      err => (err as { code?: string }).code === 'STATE_HARDLINK_UNAVAILABLE');
  }

  const target = path.join(dir, 'retry-write.json');
  const originalRename = fs.renameSync;
  let failedOnce = false;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (!failedOnce && String(to) === target) {
      failedOnce = true;
      const err = new Error('transient lock') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    }
    return originalRename(from, to);
  });
  assert.equal(write(target, { ok: true }), true);
  assert.equal(failedOnce, true);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}');
});

test('coordinate() 清除失效锁和释放恢复锁时重试瞬时 EBUSY', t => {
  const { cwd } = fixture(t);
  const lock = path.join(cwd, 'guard');
  fs.writeFileSync(lock, JSON.stringify({ token: randomUUID(), pid: 999999 }));
  t.mock.method(process, 'kill', (pid: number) => {
    if (pid === 999999) throw Object.assign(new Error('exited'), { code: 'ESRCH' });
    return true;
  });
  const busy = new Set([lock, lock + '.recovery']);
  let failRelease = false;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
    if (failRelease && String(target) === lock) {
      failRelease = false;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    if (busy.delete(String(target))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlink(target);
  });
  assert.equal(coordinate(cwd, () => 'ok'), 'ok');
  assert.equal(busy.size, 0);
  failRelease = true;
  assert.equal(coordinate(cwd, () => 'release'), 'release');
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('write() 清理临时文件和 writeTaskMarker() 回滚标记时重试瞬时 EPERM，保留原错误', t => {
  const { cwd } = fixture(t);
  const file = path.join(cwd, 'task');
  const rm = fs.rmSync;
  const failed = new Set<fs.PathLike>();
  const optionsSeen: fs.RmOptions[] = [];
  t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (String(target).startsWith(file) && !failed.has(target)) {
      failed.add(target);
      if (options) optionsSeen.push(options);
      throw Object.assign(new Error('busy'), { code: 'EPERM' });
    }
    if (String(target).startsWith(file) && options) optionsSeen.push(options);
    rm(target, options);
  });
  assert.throws(() => writeTaskMarker(file, '.collected', true), { code: 'TASK_RECORD_INVALID' });
  assert.equal(failed.size, 2);
  assert.equal(optionsSeen.length, 4);
  assert.ok(optionsSeen.every(options => options.force === true && options.maxRetries === 4 && options.retryDelay === 10));
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('probeCreatedAt() 的 PowerShell 命令禁用模块自动加载', { skip: process.platform !== 'win32' }, t => {
  let command = '';
  t.mock.method(childProcess, 'execFileSync', (_file: string, args: string[]) => {
    command = args[args.indexOf('-Command') + 1];
    return '123';
  });
  assert.equal(captureCreatedAt(process.ppid), '123');
  assert.ok(command.startsWith("$ErrorActionPreference='Stop';$PSModuleAutoLoadingPreference='None';"));
});

test('并发清理留下 .pruning 中间态时无锁列出任务仍成功', async t => {
  const { config, cwd } = fixture(t);
  const dir = directory(config);
  const old = writeEntry(dir, cwd, { finishedAt: 1000 });
  fs.writeFileSync(old.file + '.stopped', old.token);
  const kept = writeEntry(dir, cwd, { finishedAt: 3000 });
  const stat = fs.lstatSync;
  const unlink = fs.unlinkSync;
  let hookCalled = false;
  const hook = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) => {
    if (!hookCalled && args[0] === old.file + '.json') {
      hookCalled = true;
      hook.mock.restore();
      const lock = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
        if (file === old.file + '.pruning') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        unlink(file);
      });
      try { assert.throws(() => pruneTasks(dir, 1), { code: 'EBUSY' }); }
      finally { lock.mock.restore(); }
    }
    return stat(...args);
  });
  const list = await taskStatus(config, { workspace_dir: cwd, view: 'tasks' });
  assert.equal(hookCalled, true);
  assert.equal(list.status, 'SUCCESS', JSON.stringify(list));
  assert.deepEqual((list.tasks as ToolResult[]).map(task => task.taskId), [kept.taskId]);
});

test('start() 回滚与写 .pruning 均失败时保留原始提交错误码', async t => {
  const { config, cwd } = fixture(t);
  const link = fs.linkSync;
  const unlink = fs.unlinkSync;
  const linkFault = t.mock.method(fs, 'linkSync', (src: fs.PathLike, dest: fs.PathLike) => {
    if (String(dest).endsWith('.workspace')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    if (String(dest).endsWith('.pruning')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    return link(src, dest);
  });
  const unlinkFault = t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
    if (String(target).endsWith('.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlink(target);
  });
  const result = await submitTask(config, 'ask', { workspace_dir: cwd, prompt: 'rollback error', async_mode: true });
  linkFault.mock.restore();
  unlinkFault.mock.restore();
  assert.equal(result.errorCode, 'STATE_HARDLINK_UNAVAILABLE');
});

test('异常时间戳任务可读，输出规范化失败时不写 .collected 标记', async t => {
  const { config, cwd, tasks } = fixture(t);
  const dir = directory(config);
  const oddTime = writeEntry(dir, cwd, { startedAt: 1e16, finishedAt: 1e16 });
  const readable = await taskStatus(config, { task_id: oddTime.taskId });
  assert.equal(readable.status, 'SUCCESS');
  assert.equal(fs.existsSync(oddTime.file + '.collected'), true);

  const oversized = writeEntry(dir, cwd, { debugLogPath: path.join(dir, 'x'.repeat(4200) + '.log') });
  const failedRead = await taskStatus(config, { task_id: oversized.taskId });
  assert.equal(failedRead.status, 'FAILED');
  assert.equal(fs.existsSync(oversized.file + '.collected'), false);
  assert.ok((await tasks()).some(item => item.taskId === oversized.taskId));
});
