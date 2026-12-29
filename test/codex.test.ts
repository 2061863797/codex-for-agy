import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/codex/index.js';
import { clean, Rpc } from '../src/codex/rpc.js';
import { envValue, windowsBaseEnv, windowsPowerShellPath, windowsSystemRoot } from '../src/shared/env.js';
import type { Progress } from '../src/types.js';

const config = { codexPath: fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url)),
  defaultAutoApprove: true, stateDir: process.cwd() };
function ask(prompt: string, controller = new AbortController(), callback = (_p: Progress) => {}) {
  return execute(config, 'ask', { prompt, workspace_dir: process.cwd() }, controller.signal, callback);
}

test('极简 Windows 环境按大小写无关的键解析系统目录、搜索路径和 Job 模块目录', () => {
  const input = { SYSTEMROOT: 'D:\\Win', path: 'D:\\bin', appdata: 'D:\\user', tMp: 'D:\\tmp', psmodulepath: 'custom' };
  assert.equal(envValue(input, 'PATH'), 'D:\\bin');
  assert.equal(envValue(input, 'APPDATA'), 'D:\\user');
  assert.equal(windowsSystemRoot({ wInDiR: 'E:\\Win' }), 'E:\\Win');
  assert.equal(windowsSystemRoot({}), 'C:\\Windows');
  const ps = 'D:\\Win\\System32\\WindowsPowerShell\\v1.0';
  assert.equal(windowsPowerShellPath(input), ps + '\\powershell.exe');
  const env = windowsBaseEnv(input, { systemPowerShellModules: true });
  assert.equal(env.SystemRoot, input.SYSTEMROOT);
  assert.equal(env.WINDIR, input.SYSTEMROOT);
  assert.equal(env.PATH, input.path);
  assert.equal(env.APPDATA, input.appdata);
  assert.equal(env.ComSpec, 'D:\\Win\\System32\\cmd.exe');
  assert.equal(env.TEMP, input.tMp);
  assert.equal(env.TMP, input.tMp);
  assert.equal(env.PSModulePath, ps + '\\Modules');
  assert.equal('SYSTEMROOT' in env || 'psmodulepath' in env, false);
  assert.equal(envValue(windowsBaseEnv(input), 'PSModulePath'), 'custom');
});

test('Rpc 在 Windows 剥离混合大小写的父会话变量，只有 WindowsApps 保留桌面沙箱设置',
  { skip: process.platform !== 'win32' }, t => {
    const parent = process.env;
    const session = ['codex_thread_id', 'Codex_Session_Id', 'CODEX_mcp_parent_PID', 'codex_MCP_parent_binding',
      'codex_APP_tools_pipe_path', 'codex_internal_originator_OVERRIDE'];
    const desktop = ['codex_windows_registered_CORE', 'Codex_Windows_Sandbox_Package_Family', 'codex_app_runtime_cli_path'];
    const env = Object.fromEntries([...session, ...desktop, 'codex_for_agy_child', 'CODEX_THREAD_ID', 'CODEX_HOME']
      .map(key => [key, 'parent']));
    const sent: NodeJS.ProcessEnv[] = [];
    const spawn = t.mock.method(childProcess, 'spawn', (_cmd: string, _args: string[], options: childProcess.SpawnOptions) => {
      sent.push(options.env!);
      throw new Error('captured');
    });
    const stat = t.mock.method(fs, 'statSync', () => ({ isFile: () => true }));
    syncBuiltinESMExports();
    try {
      process.env = env;
      for (const folder of ['standalone', 'WindowsApps']) {
        const codexPath = path.join(process.cwd(), folder, 'codex.exe');
        assert.throws(() => new Rpc({ ...config, codexPath }, process.cwd()), /captured/);
        const child = sent.at(-1)!;
        for (const name of session) assert.equal(envValue(child, name), undefined, name);
        for (const name of desktop) assert.equal(envValue(child, name), folder === 'WindowsApps' ? 'parent' : undefined, name);
        assert.deepEqual(Object.keys(child).filter(key => key.toUpperCase() === 'CODEX_FOR_AGY_CHILD'), ['CODEX_FOR_AGY_CHILD']);
        assert.equal(child.CODEX_FOR_AGY_CHILD, '1');
        assert.equal(child.CODEX_HOME, 'parent');
      }
    } finally {
      process.env = parent;
      spawn.mock.restore();
      stat.mock.restore();
      syncBuiltinESMExports();
    }
  });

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
  const message = 'HTTP 401 Authorization: Bearer fake.one.two\n' +
    '{"Authorization":"Basic dGVzdA==","api_key":"other-value"}\nproxy-authorization = bearer fake-three';
  const redacted = clean(message);
  assert.doesNotMatch(redacted, /fake\.one|dGVzdA|other-value|fake-three/);
  assert.match(redacted, /401/);
  assert.equal(clean(redacted), redacted);
});

test('workspaceWrite 允许工作区本身，拒绝越界和无法确认的沙箱，拒绝时不启动轮次', async t => {
  for (const scenario of ['network', 'tmpdir', 'slash-tmp', 'missing-restriction', 'missing-roots',
    'outside-roots', 'relative-roots', 'missing-directory', 'wrong-cwd', 'empty-writable-roots']) {
    await t.test(scenario, async () => {
      const original = process.env.MOCK_CODEX_SCENARIO;
      const phases: string[] = [];
      try {
        process.env.MOCK_CODEX_SCENARIO = scenario;
        const result = await execute(config, 'code', { prompt: 'check', workspace_dir: process.cwd() },
          new AbortController().signal, p => phases.push(p.phase));
        if (scenario === 'empty-writable-roots') {
          assert.equal(result.status, 'SUCCESS');
          assert.ok(phases.includes('running'));
          return;
        }
        assert.equal(result.errorCode, scenario === 'wrong-cwd' ? 'WORKSPACE_MISMATCH' : 'SANDBOX_MISMATCH');
        assert.deepEqual(phases, []);
      } finally {
        if (original === undefined) delete process.env.MOCK_CODEX_SCENARIO;
        else process.env.MOCK_CODEX_SCENARIO = original;
      }
    });
  }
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

test('turn/start 拒单时返回 executionStarted=false 且不返回新会话标识', async () => {
  const result = await execute(config, 'code',
    { prompt: '[reject-start]', workspace_dir: process.cwd(), conversation_id: 'old-session' },
    new AbortController().signal, () => {});
  assert.equal(result.status, 'FAILED');
  assert.equal(result.errorCode, 'APP_SERVER_RPC');
  assert.equal(result.executionStarted, false);
  assert.equal(result.conversationId, undefined);
});

test('准确校准 fileChange 与 commandActions 读数，并行短工具不会挤掉活动工具', async () => {
  let latest: Progress | undefined;
  const counts = await execute(config, 'code', { prompt: '[count-tools]', workspace_dir: process.cwd() },
    new AbortController().signal, p => { latest = p; });
  assert.equal(counts.status, 'SUCCESS');
  assert.equal(latest?.filesChanged, 2);
  assert.equal(latest?.files, 2);
  assert.equal(latest?.filesRead, 3);
  assert.equal(latest?.commandsRun, 1);
  assert.equal(latest?.commands, 1);
  assert.equal(latest?.toolCalls, 4);

  let parallelLatest: Progress | undefined;
  const parallel = await execute(config, 'code', { prompt: '[parallel-tools]', workspace_dir: process.cwd() },
    new AbortController().signal, p => { parallelLatest = p; });
  assert.equal(parallel.status, 'SUCCESS');
  assert.equal(parallelLatest?.recentTools?.length, 5);
  assert.ok(parallelLatest?.recentTools?.some(entry => entry.stepId === 'long-1' && entry.state === 'ACTIVE'));
});

test('v3 目录列举、被拒命令和未确认修改不能算成功读写', async () => {
  let latest: Progress | undefined;
  const result = await execute(config, 'code', { prompt: '[unconfirmed-tools]', workspace_dir: process.cwd() },
    new AbortController().signal, p => { latest = p; });
  assert.equal(result.status, 'FAILED');
  assert.equal(latest?.toolCalls, 3);
  assert.deepEqual([latest?.filesRead, latest?.filesChanged, latest?.commandsRun], [0, 0, 1]);
});

test('v3 回执丢失且当前线程有多个候选轮次时拒绝猜测', async () => {
  const result = await ask('[early][ambiguous-start]');
  assert.equal(result.errorCode, 'TURN_START_UNCONFIRMED');
  assert.equal(result.conversationId, undefined);
});

test('v3 明确拒单与启动事件冲突时不宣称未执行', async () => {
  const result = await ask('[reject-with-start]');
  assert.equal(result.errorCode, 'TURN_START_UNCONFIRMED');
  assert.equal(result.conversationId, undefined);
});

test('v3 只读任务的最终快照补回写入事件时仍报告权限异常', async () => {
  const result = await ask('[snapshot-readonly]');
  assert.equal(result.errorCode, 'PERMISSION_BLOCKED');
});

test('v3 无流式事件时保留失败快照中最后一条消息', async () => {
  const result = await ask('[history-only]');
  assert.equal(result.partialResponse, 'latest');
});

test('v3 失败快照包含已知消息和后续新消息时保留新消息', async () => {
  const result = await ask('[history-tail]');
  assert.equal(result.partialResponse, 'latest');
});

test('v3 正常完成时以明确给出的最终答案为准，即使它短于草稿', async () => {
  const result = await ask('[short-final]');
  assert.equal(result.status, 'SUCCESS');
  assert.equal(result.response, 'done');
});

test('v3 同一消息的已完成正式答复优先于冲突的轮次快照', async () => {
  let last: Progress | undefined;
  const result = await ask('[stale-final]', undefined, p => { last = p; });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(result.response, 'new-final');
  assert.equal(last?.latestText, 'new-final');
  assert.equal(last?.responseChars, 'new-final'.length);
});

for (const scenario of ['blank-final', 'later-final']) {
  test('v3 快照能补齐可确认的正式答复 ' + scenario, async () => {
    let last: Progress | undefined;
    const result = await ask('[' + scenario + ']', undefined, p => { last = p; });
    assert.equal(result.response, 'final');
    assert.equal(last?.latestText, 'final');
  });
}

test('v3 中途失败时较短的说明和快照不覆盖已收到的同一消息片段', async () => {
  const result = await ask('[stale-commentary]');
  assert.equal(result.status, 'FAILED');
  assert.equal(result.partialResponse, 'started plus progress');
});

test('未刷盘 delta 含认证凭据后立即失败时仍对 partialResponse 脱敏', async () => {
  const result = await ask('[fail-secret-delta]');
  assert.equal(result.status, 'FAILED');
  assert.doesNotMatch(result.partialResponse ?? '', /delta-secret/);
  assert.match(result.partialResponse ?? '', /\[已隐藏\]/);
});

test('缺失 id 的匿名工具事件可按类型配对更新状态与计数', async () => {
  let latest: Progress | undefined;
  const result = await execute(config, 'code', { prompt: '[anon-tool]', workspace_dir: process.cwd() },
    new AbortController().signal, p => { latest = p; });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(latest?.commandsRun, 1);
  assert.equal(latest?.toolCalls, 1);
  assert.equal(latest?.recentTools?.length, 1);
  assert.equal(latest?.recentTools?.[0]?.state, 'DONE');
  assert.equal(latest?.recentTools?.[0]?.success, true);
});

for (const index of ['', '[no-index]']) {
  test('v3 匿名工具的快照补齐 ID，重复回放和同文件另一步分别计数 ' + index, async () => {
    let last: Progress | undefined;
    await execute(config, 'code', { prompt: '[anonymous-replay]' + index, workspace_dir: process.cwd() },
      new AbortController().signal, p => { last = p; });
    assert.deepEqual([last?.filesChanged, last?.toolCalls], [2, 2]);
    assert.deepEqual(last?.recentTools?.map(t => t.stepId), ['op', 'another']);
  });
}
