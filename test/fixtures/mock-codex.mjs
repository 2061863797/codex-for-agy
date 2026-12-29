// 测试进程只使用本地管道，模拟与 Codex CLI 0.180.0 交互所需的协议子集。
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.180.0');
  process.exit(0);
}
if (!process.argv.includes('app-server')) process.exit(2);

const scenario = process.env.MOCK_CODEX_SCENARIO;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const emit = (method, params) => send({ method, params });
let initialized = false;
let active = false;
let threadId, turnId, cwd, prompt, timer, policy;
let model = 'test-model';
const has = name => prompt.includes('[' + name + ']');
const models = (name, hidden = false) => ({
  id: name, model: name, displayName: name, hidden, isDefault: name === 'test-model',
  supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' })),
  defaultReasoningEffort: 'medium'
});

function complete(status) {
  clearTimeout(timer);
  const text = has('long-answer') ? 'a'.repeat(13000) + 'END' : 'mock response ' + policy;
  const item = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text };
  const items = has('stale-history')
    ? [{ type: 'agentMessage', id: 'old', phase: 'commentary', text: 'earlier-' }] : [];
  if (status === 'completed' && !has('empty')) {
    items.push(item);
    if (!has('turn-only')) emit('item/completed', { threadId, turnId, item });
  }
  const codexErrorInfo = has('explicit-quota') ? 'usageLimitExceeded' : has('rate-error') ? 'rateLimitExceeded' : null;
  const message = has('auth-error') ? 'Authorization: Bearer fixture-credential' : 'mock failure';
  const error = status === 'failed' ? { message, codexErrorInfo } : null;
  emit('turn/completed', { threadId, turn: { id: turnId, status, items, error } });
}

const input = createInterface({ input: process.stdin });
input.on('close', () => clearTimeout(timer));
input.on('line', line => {
  const { method, params = {}, id } = JSON.parse(line);
  if (!method) return;
  const result = value => send({ id, result: value });
  const error = message => send({ id, error: { code: -32600, message } });
  if (method === 'initialize') return result({ userAgent: 'mock/0.180.0', codexHome: process.cwd() });
  if (method === 'initialized') { initialized = true; return; }
  if (!initialized) return error('initialized missing');
  switch (method) {
    case 'account/read':
      if (scenario === 'account-route-fails' || scenario === 'fallback-logged-out' || scenario === 'fallback-no-auth')
        return error('workspace routing discovery failed');
      if (scenario === 'logged-out' || scenario === 'no-auth')
        return result({ account: null, requiresOpenaiAuth: scenario === 'logged-out' });
      return result({ account: { type: 'chatgpt', email: 'private@example.invalid', planType: 'plus' }, requiresOpenaiAuth: true });
    case 'getAuthStatus':
      if (scenario === 'fallback-logged-out' || scenario === 'fallback-no-auth')
        return result({ authMethod: null, authToken: null, requiresOpenaiAuth: scenario === 'fallback-logged-out' });
      return result({ authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true });
    case 'config/read':
      return result({ config: { model, mcp_servers: {}, plugins: {}, features: {}, approval_policy: 'on-request' }, layers: [], origins: {} });
    case 'account/rateLimits/read':
      if (scenario === 'sparse-quota') return result({
        ordinaryUsageAllowed: false,
        rateLimits: { limitId: 'codex', limitName: 'Codex', rateLimitReachedType: 'rate_limit_reached' },
        rateLimitsByLimitId: { addon: { limitName: 'Addon', primary: { usedPercent: 20 } } }
      });
      if (scenario === 'no-quota') return error('quota not available');
      return result({
        accountId: 'private-account',
        rateLimits: { limitId: 'codex', primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1924992000 }, secondary: null },
        rateLimitsByLimitId: null
      });
    case 'model/list':
      return result(params.cursor === 'page2'
        ? { data: [models('test-alt')], nextCursor: null }
        : { data: [models('test-model'), models('hidden-test-model', true)], nextCursor: 'page2' });
    case 'thread/start':
    case 'thread/resume': {
      threadId = params.threadId && scenario !== 'wrong-thread' ? params.threadId : randomUUID();
      cwd = params.cwd;
      model = params.model ?? model;
      const readOnly = params.sandbox === 'read-only';
      const sandbox = readOnly
        ? { type: 'readOnly', networkAccess: false }
        : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
      if (scenario === 'wrong-sandbox') sandbox.type = 'dangerFullAccess';
      if (scenario === 'empty-writable-roots' || scenario === 'wrong-cwd') sandbox.writableRoots = [];
      if (scenario === 'missing-roots') delete sandbox.writableRoots;
      if (scenario === 'outside-roots') sandbox.writableRoots = [cwd, path.dirname(cwd)];
      if (scenario === 'relative-roots') sandbox.writableRoots = ['.'];
      if (scenario === 'missing-directory') sandbox.writableRoots = [path.join(cwd, 'missing-root-' + randomUUID())];
      if (scenario === 'network') sandbox.networkAccess = true;
      if (scenario === 'tmpdir') sandbox.excludeTmpdirEnvVar = false;
      if (scenario === 'slash-tmp') sandbox.excludeSlashTmp = false;
      if (scenario === 'missing-restriction') delete sandbox.excludeTmpdirEnvVar;
      const approvalPolicy = params.approvalPolicy ?? 'on-request';
      const approvalsReviewer = params.approvalsReviewer ?? 'user';
      policy = [sandbox.type, approvalPolicy, approvalsReviewer].join('/');
      return result({
        thread: { id: threadId, cwd: scenario === 'wrong-cwd' ? path.dirname(cwd) : cwd, turns: [] },
        model, modelProvider: 'openai', cwd, sandbox, approvalPolicy,
        approvalsReviewer, reasoningEffort: params.config?.model_reasoning_effort ?? 'medium'
      });
    }
    case 'mcpServerStatus/list':
      if (scenario === 'external-tool') {
        if (!params.cursor) return result({ data: [], nextCursor: 'next' });
        return result({ data: [{ name: 'unexpected', tools: { delegate: {} } }], nextCursor: null });
      }
      return result({ data: [], nextCursor: null });
    case 'turn/start': {
      if (!threadId || params.threadId !== threadId) return error('incorrect thread');
      turnId = randomUUID();
      prompt = params.input.map(item => item.text).join('\n');
      if (has('reject-start')) return error('turn not accepted');
      if (has('no-ack')) {
        emit('turn/started', { threadId: randomUUID(), turn: { id: randomUUID() } });
        return process.stdout.write('', () => process.exit(0));
      }
      if (has('write')) writeFileSync(path.join(cwd, 'mock-change.txt'), 'changed');
      const turn = { id: turnId, status: 'inProgress', items: [], error: null };
      if (has('reject-with-start')) {
        const frames = [{ method: 'turn/started', params: { threadId, turn } },
          { id, error: { code: -32600, message: 'rejected' } }];
        process.stdout.write(frames.map(frame => JSON.stringify(frame) + '\n').join(''));
        return;
      }
      const start = () => result({ turn });
      if (!has('early')) start();
      const ready = () => { active = true; emit('turn/started', { threadId, turn }); };
      if (has('silent-start')) {
        writeFileSync(path.join(cwd, 'request-seen.txt'), 'seen');
        return;
      }
      if (has('delayed-start')) {
        timer = setTimeout(ready, 180);
        return;
      }
      ready();
      if (has('hold-ack')) {
        if (!has('no-proof')) emit('item/started', { threadId, turnId,
          item: { type: 'userMessage', id: 'user', clientId: params.clientUserMessageId } });
        const item = { type: 'fileChange', id: 'saved', changes: [{ path: 'held.txt' }] };
        emit('item/started', { threadId, turnId, item: { ...item, status: 'inProgress' } });
        writeFileSync(path.join(cwd, 'held.txt'), 'saved');
        emit('item/completed', { threadId, turnId, item: { ...item, status: 'completed' } });
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'saved progress' });
        if (has('late-mismatch')) emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: ' buffered' });
        if (has('after-finish')) {
          // 以输入管道关闭为屏障，确保回执晚于候选终态。
          input.once('close', () => has('reject-late') ? error('rejected')
            : result({ turn: has('late-match') ? turn : { ...turn, id: randomUUID() } }));
          return complete('completed');
        }
        if (has('late-start') || has('late-mismatch') || has('late-match')) {
          timer = setInterval(() => {
            if (!existsSync(path.join(cwd, 'release-ack.txt'))) return;
            clearInterval(timer);
            const other = { ...turn, id: randomUUID() };
            if (has('same-read')) {
              const frames = [has('reject-late') ? { id, error: { code: -32600, message: 'rejected' } }
                : { id, result: { turn: has('late-mismatch') ? other : turn } }];
              if (has('late-match')) frames.push({ method: 'turn/started', params: { threadId, turn: other } });
              frames.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed',
                items: [{ type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'done' }] } } });
              process.stdout.write(frames.map(frame => JSON.stringify(frame) + '\n').join(''));
              return;
            }
            if (has('late-start')) emit('turn/started', { threadId, turn: other });
            else if (has('late-mismatch')) result({ turn: other });
            else { start(); if (!has('no-proof')) complete('completed'); }
          }, 20);
        }
        if (has('finish')) complete('completed');
        return;
      }
      if (has('snapshot-tools')) {
        const edit = { type: 'fileChange', id: 'edit', changes: [{ path: 'snapshot.txt' }] };
        const read = { type: 'commandExecution', id: 'read', status: 'completed', exitCode: 0,
          command: 'cat snapshot.txt', commandActions: [{ type: 'read', path: 'snapshot.txt' }] };
        emit('item/started', { threadId, turnId, item: { ...edit, status: 'inProgress' } });
        writeFileSync(path.join(cwd, 'snapshot.txt'), 'saved');
        emit('item/completed', { threadId, turnId, item: read });
        const items = [{ ...edit, status: 'completed' }, read, { ...edit, id: 'denied', status: 'declined' },
          { ...edit, id: 'pending', status: 'inProgress' }, { ...edit, id: 'missing-status' },
          { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'done' }];
        emit('turn/completed', { threadId, turn: { ...turn, status: 'completed', items } });
        return;
      }
      if (has('anonymous-replay')) {
        const file = { type: 'fileChange', status: 'completed', changes: [{ path: 'one.txt' }] };
        if (!has('no-index')) file.stepIndex = 7;
        emit('item/started', { threadId, turnId, item: { ...file, status: 'inProgress' } });
        emit('item/completed', { threadId, turnId, item: file });
        const items = [{ ...file, id: 'op' }, { ...file, id: 'op' }, { ...file, id: 'another', stepIndex: 8 },
          { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'ok' }];
        return emit('turn/completed', { threadId, turn: { ...turn, status: 'completed', items } });
      }
      if (has('blank-final') || has('later-final')) {
        const first = { type: 'agentMessage', id: 'a', phase: 'final_answer', text: has('blank-final') ? '   ' : 'first' };
        emit('item/completed', { threadId, turnId, item: first });
        const last = { ...first, id: has('blank-final') ? 'a' : 'b', text: 'final' };
        if (has('later-final')) emit('item/agentMessage/delta', { threadId, turnId, itemId: 'b', delta: 'draft' });
        return emit('turn/completed', { threadId, turn: { ...turn, status: 'completed', items: [last] } });
      }
      if (has('snapshot-readonly')) {
        const items = [{ type: 'fileChange', id: 'unexpected', status: 'completed', changes: [{ path: 'a.ts' }] },
          { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'done' }];
        emit('turn/completed', { threadId, turn: { ...turn, status: 'completed', items } });
        return;
      }
      if (has('only-completion')) {
        emit('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: 'finished',
          command: 'Get-Date', stepIndex: 3, status: 'completed', exitCode: 0 } });
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'working' });
        return;
      }
      if (has('stale-final') || has('stale-commentary')) {
        const success = has('stale-final');
        const item = { type: 'agentMessage', id: 'answer', phase: success ? 'final_answer' : 'commentary' };
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'started plus progress' });
        emit('item/completed', { threadId, turnId, item: { ...item, text: success ? 'new-final' : 'started' } });
        const items = [{ ...item, text: success ? 'new' : 'started' }];
        emit('turn/completed', { threadId, turn: { ...turn, status: success ? 'completed' : 'failed', items } });
        return;
      }
      if (has('ambiguous-start')) {
        emit('turn/started', { threadId, turn: { ...turn, id: randomUUID() } });
        return process.stdout.write('', () => process.exit(0));
      }
      if (has('history-only') || has('history-tail')) {
        const items = ['earlier', 'latest'].map(text => ({ type: 'agentMessage', id: text, phase: 'commentary', text }));
        if (has('history-tail')) emit('item/agentMessage/delta', { threadId, turnId, itemId: 'earlier', delta: 'earlier' });
        emit('turn/completed', { threadId, turn: { ...turn, status: 'failed', items } });
        return;
      }
      if (has('short-final')) {
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'long draft' });
        emit('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'done' } });
        emit('turn/completed', { threadId, turn: { ...turn, status: 'completed', items: [] } });
        return;
      }
      if (has('foreign')) {
        emit('turn/completed', { threadId: randomUUID(), turn: { ...turn, status: 'failed' } });
        emit('turn/completed', { threadId, turn: { ...turn, id: randomUUID(), status: 'failed' } });
      }
      if (has('exit')) return process.exit(0);
      if (has('drop-start')) {
        const item = { type: 'fileChange', id: 'write', changes: [{ path: 'after-start.txt' }] };
        emit('item/started', { threadId, turnId, item: { ...item, status: 'inProgress' } });
        writeFileSync(path.join(cwd, 'after-start.txt'), 'saved');
        emit('item/completed', { threadId, turnId, item: { ...item, status: 'completed' } });
        return process.stdout.write('', () => process.exit(0));
      }
      if (has('stale-history')) {
        emit('item/completed', { threadId, turnId, item: {
          type: 'agentMessage', id: 'old', phase: 'commentary', text: 'earlier-' } });
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'latest' });
        return complete('failed');
      }
      if (has('drop-delta')) {
        for (const delta of ['first-', 'latest Authorization: Bearer demo-secret']) {
          emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta });
        }
        return process.stdout.write('', () => process.exit(0));
      }
      if (has('unconfirmed-tools')) {
        for (const [id, action, status] of [['list', 'listFiles', 'completed'], ['read', 'read', 'declined']]) {
          const item = { type: 'commandExecution', id, command: id, commandActions: [{ type: action, path: cwd }] };
          emit('item/started', { threadId, turnId, item: { ...item, status: 'inProgress' } });
          emit('item/completed', { threadId, turnId, item: { ...item, status } });
        }
        emit('item/started', { threadId, turnId, item: {
          type: 'fileChange', id: 'unfinished', changes: [{ path: 'absent.txt' }], status: 'inProgress' } });
        return complete('failed');
      }
      if (has('tools')) {
        const item = { type: 'commandExecution', id: 'cmd-1',
          command: 'node test.js --api_key=fixture-secret ' + 'x'.repeat(600) };
        emit('item/started', { threadId, turnId, item });
        emit('item/completed', { threadId, turnId, item: { ...item, status: 'completed' } });
        emit('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'answer' } });
      }
      if (has('count-tools')) {
        emit('item/started', { threadId, turnId, item: { type: 'fileChange', id: 'fc-1', changes: [] } });
        emit('item/completed', { threadId, turnId, item: { type: 'fileChange', id: 'fc-1', status: 'completed',
          changes: [{ path: 'a.ts' }, { path: 'b.ts' }] } });
        emit('item/started', { threadId, turnId, item: { type: 'fileChange', id: 'fc-declined', changes: [{ path: 'bad.ts' }] } });
        emit('item/completed', { threadId, turnId, item: { type: 'fileChange', id: 'fc-declined', status: 'declined',
          changes: [{ path: 'bad.ts' }] } });
        emit('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-read', command: 'cat a.ts' } });
        emit('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-read', status: 'completed',
          command: 'cat a.ts', commandActions: [{ type: 'read', path: 'a.ts' }, { type: 'search', path: 'src' }] } });
        emit('item/completed', { threadId, turnId, item: { type: 'fileRead', id: 'fr-1', status: 'completed',
          paths: ['x.ts', 'y.ts'] } });
      }
      if (has('parallel-tools')) {
        emit('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'long-1',
          command: 'npm test', filePath: 'package.json' } });
        for (let i = 1; i <= 5; i++) {
          const item = { type: 'fileRead', id: 'short-' + i, path: 'file-' + i + '.ts' };
          emit('item/started', { threadId, turnId, item });
          emit('item/completed', { threadId, turnId, item: { ...item, status: 'completed' } });
        }
      }
      if (has('anon-tool')) {
        emit('item/started', { threadId, turnId, item: { type: 'commandExecution', command: 'echo hi' } });
        emit('item/completed', { threadId, turnId, item: { type: 'commandExecution', command: 'echo hi', status: 'completed' } });
      }
      if (!has('empty') && !has('fail-secret-delta')) emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'mock' });
      if (has('denied')) emit('item/autoApprovalReview/completed', {
        threadId, turnId, review: { status: 'denied', rationale: 'mock denied' }
      });
      if (has('blockedRequest')) send({
        id: 'mock-request-1', method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, itemId: 'command', command: 'mock command', cwd }
      });
      const finish = () => complete(has('fail') || has('explicit-quota') || has('rate-error') || has('fail-secret-delta') ? 'failed' : 'completed');
      if (has('fail-secret-delta')) {
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'Authorization: ' });
        emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'Bearer delta-secret' });
        finish();
        return;
      }
      if (has('early')) { finish(); start(); return; }
      timer = setTimeout(finish, has('slow') ? 2500 : has('hang') || has('race') ? 20000 : 25);
      return;
    }
    case 'turn/interrupt':
      if (!active) return error('no active turn to interrupt');
      if (threadId !== params.threadId || turnId !== params.turnId) return error('incorrect interrupt target');
      if (has('hold-ack')) writeFileSync(path.join(cwd, 'interrupted.txt'), 'received');
      result({});
      complete(has('race') ? 'completed' : 'interrupted');
      return;
    case 'thread/unsubscribe': return result({ status: 'unsubscribed' });
    default: return error('unsupported method ' + method);
  }
});
