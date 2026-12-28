// 测试进程只使用本地管道，模拟与 Codex CLI 0.180.0 交互所需的协议子集。
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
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
  const text = 'mock response ' + policy;
  const item = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text };
  const items = [];
  if (status === 'completed' && !has('empty')) {
    items.push(item);
    emit('item/completed', { threadId, turnId, item });
  }
  const codexErrorInfo = has('explicit-quota') ? 'usageLimitExceeded' : has('rate-error') ? 'rateLimitExceeded' : null;
  const error = status === 'failed' ? { message: 'mock failure', codexErrorInfo } : null;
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
      if (scenario === 'account-route-fails') return error('workspace routing discovery failed');
      return result({ account: { type: 'chatgpt', email: 'private@example.invalid', planType: 'plus' }, requiresOpenaiAuth: true });
    case 'getAuthStatus':
      return result({ authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true });
    case 'config/read':
      return result({ config: { model, mcp_servers: {}, plugins: {}, features: {}, approval_policy: 'on-request' }, layers: [], origins: {} });
    case 'account/rateLimits/read':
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
      const approvalPolicy = params.approvalPolicy ?? 'on-request';
      const approvalsReviewer = params.approvalsReviewer ?? 'user';
      policy = [sandbox.type, approvalPolicy, approvalsReviewer].join('/');
      return result({
        thread: { id: threadId, cwd, turns: [] }, model, modelProvider: 'openai', cwd, sandbox, approvalPolicy,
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
      if (has('write')) writeFileSync(path.join(cwd, 'mock-change.txt'), 'changed');
      const turn = { id: turnId, status: 'inProgress', items: [], error: null };
      const start = () => result({ turn });
      if (!has('early')) start();
      const ready = () => { active = true; emit('turn/started', { threadId, turn }); };
      if (has('delayed-start')) {
        timer = setTimeout(ready, 180);
        return;
      }
      ready();
      if (has('foreign')) {
        emit('turn/completed', { threadId: randomUUID(), turn: { ...turn, status: 'failed' } });
        emit('turn/completed', { threadId, turn: { ...turn, id: randomUUID(), status: 'failed' } });
      }
      if (has('exit')) return process.exit(0);
      if (!has('empty')) emit('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: 'mock' });
      if (has('denied')) emit('item/autoApprovalReview/completed', {
        threadId, turnId, review: { status: 'denied', rationale: 'mock denied' }
      });
      if (has('blockedRequest')) send({
        id: 'mock-request-1', method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, itemId: 'command', command: 'mock command', cwd }
      });
      const finish = () => complete(has('fail') || has('explicit-quota') || has('rate-error') ? 'failed' : 'completed');
      if (has('early')) { finish(); start(); return; }
      timer = setTimeout(finish, has('slow') ? 2500 : has('hang') || has('race') ? 20000 : 25);
      return;
    }
    case 'turn/interrupt':
      if (!active) return error('no active turn to interrupt');
      if (threadId !== params.threadId || turnId !== params.turnId) return error('incorrect interrupt target');
      result({});
      complete(has('race') ? 'completed' : 'interrupted');
      return;
    case 'thread/unsubscribe': return result({ status: 'unsubscribed' });
    default: return error('unsupported method ' + method);
  }
});
