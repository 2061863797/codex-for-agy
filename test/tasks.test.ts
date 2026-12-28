import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cancelTask, pruneTasks, submitTask, taskStatus } from '../src/tasks/index.js';
import { pidExists, requireSelfIdentity } from '../src/tasks/identity.js';
import { stopped } from '../src/tasks/job.js';
import { directory, MAX_COMPLETED_TASKS, POSIX_SYSTEM_DIRECTORIES, TASK_ARTIFACTS, validateWorkspaceSafety, write } from '../src/tasks/store.js';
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

test('清理超出上限的已确认历史任务，保留最新 100 条与运行中、未确认及损坏记录', t => {
  const { config, cwd } = fixture(t);
  const jobsDir = directory(config);
  const writeEntry = (taskId: string, overrides: Record<string, unknown> = {}) => {
    const token = randomUUID();
    const file = path.join(jobsDir, taskId);
    fs.writeFileSync(file + '.workspace', JSON.stringify({ taskId, token, workspaceDir: cwd }));
    fs.writeFileSync(file + '.json', JSON.stringify({
      token, taskId, pid: 999999, armed: false, startedAt: 1000, finishedAt: 2000,
      workspaceDir: cwd, mode: 'ask', revision: 2, phase: 'SUCCESS',
      progress: { files: 0, commands: 0 }, autoApprove: false, readOnly: true,
      status: 'SUCCESS', ...overrides
    }));
    return { file, token };
  };

  const oldFiles: string[] = [];
  const keptFiles: string[] = [];
  for (let i = 0; i < MAX_COMPLETED_TASKS + 5; i++) {
    const taskId = 'task_' + randomUUID();
    const { file, token } = writeEntry(taskId, { finishedAt: 10_000 + i });
    fs.writeFileSync(file + '.stopped', token);
    fs.writeFileSync(file + '.collected', 'true');
    fs.writeFileSync(file + '.log', '{"phase":"SUCCESS"}\n');
    (i < 5 ? oldFiles : keptFiles).push(file);
  }

  const running = writeEntry('task_' + randomUUID(), {
    status: 'RUNNING', phase: 'RUNNING', pid: process.pid, createdAt: requireSelfIdentity(), finishedAt: undefined
  });
  const unconfirmed = process.platform === 'win32'
    ? writeEntry('task_' + randomUUID(), { armed: true, finishedAt: 1 })
    : undefined;
  const corruptFile = path.join(jobsDir, 'task_' + randomUUID());
  fs.writeFileSync(corruptFile + '.workspace', JSON.stringify({ taskId: path.basename(corruptFile), token: randomUUID(), workspaceDir: cwd }));
  fs.writeFileSync(corruptFile + '.json', 'invalid');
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
  assert.equal(fs.existsSync(sessionFile), true);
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
