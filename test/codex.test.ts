import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/codex/index.js';
import { clean } from '../src/codex/rpc.js';
import type { Progress } from '../src/types.js';

const config = { codexPath: fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url)),
  defaultAutoApprove: true, stateDir: process.cwd() };
function ask(prompt: string, controller = new AbortController(), callback = (_p: Progress) => {}) {
  return execute(config, 'ask', { prompt, workspace_dir: process.cwd() }, controller.signal, callback);
}

test('响应前的终态被保留，忽略其他线程或轮次的终态', async () => {
  const r = await ask('[early][foreign]');
  assert.equal(r.status, 'SUCCESS');
  assert.equal(r.response, 'mock response readOnly/never/user');
});

test('在 turn/start 回执后立即取消会等待匹配的 turn/started', async () => {
  const c = new AbortController();
  const r = await ask('[delayed-start]', c, p => { if (p.phase === 'running') c.abort(); });
  assert.equal(r.status, 'CANCELLED');
});

for (const [input, error] of [
  ['empty','NO_RESULT'], ['exit','APP_SERVER_EXIT'], ['fail','TURN_FAILED'],
  ['explicit-quota','CLI_QUOTA_EXHAUSTED'], ['rate-error','RATE_LIMITED'],
  ['denied','PERMISSION_BLOCKED'], ['blockedRequest','PERMISSION_BLOCKED']
]) {
  test('模拟事件 ' + input + ' 准确分类为 ' + error, async () => {
    const result = await ask('[' + input + ']');
    assert.equal(result.status, 'FAILED');
    assert.equal(result.errorCode, error);
  });
}

test('错误消息不会回显令牌', () => {
  assert.doesNotMatch(clean('Bearer do-not-print api_key=private-value'), /do-not-print|private-value/);
});

test('不支持的模型或推理强度返回明确错误码', async () => {
  const run = (model?: string, effort?: string) => execute(
    config, 'ask', { prompt: 'check', workspace_dir: process.cwd(), model, effort },
    new AbortController().signal, () => {}
  );
  const badModel = await run('non-existent-model');
  assert.equal(badModel.status, 'FAILED');
  assert.equal(badModel.errorCode, 'MODEL_UNAVAILABLE');

  const badEffortWithModel = await run('test-model', 'xhigh');
  assert.equal(badEffortWithModel.status, 'FAILED');
  assert.equal(badEffortWithModel.errorCode, 'EFFORT_UNAVAILABLE');

  const badEffortOnly = await run(undefined, 'xhigh');
  assert.equal(badEffortOnly.status, 'FAILED');
  assert.equal(badEffortOnly.errorCode, 'EFFORT_UNAVAILABLE');
});
