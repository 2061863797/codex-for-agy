import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorTask, normalizeQuota, normalizeTaskResult, StatusEnvelopeSchema, summarizeTask, TaskResultSchema } from '../src/protocol/result.js';
import { clean, MAX_ERROR_CHARS } from '../src/shared/sanitize.js';

test('v1 任务记录可映射到 schemaVersion 3，旧 FAILED 状态和进度字段不丢失', () => {
  const result = normalizeTaskResult({
    status: 'FAILED', executionStatus: 'TURN_FAILED', taskId: 'task_old', mode: 'ask',
    workspaceDir: 'D:\\Projects\\old', startedAt: 1000, finishedAt: 4000, revision: 7,
    progress: { files: 2, commands: 3 }, errorCode: 'TURN_FAILED',
    failureStage: 'CODEX', error: 'Authorization: Bearer legacy-secret'
  });
  assert.equal(result.schemaVersion, 3);
  assert.equal(result.status, 'ERROR');
  assert.equal(result.executionStatus, 'TURN_FAILED');
  assert.equal(result.currentPhase, 'IDLE');
  assert.equal(result.progress.filesChanged, 2);
  assert.equal(result.progress.commandsRun, 3);
  assert.equal(result.elapsedSeconds, 3);
  assert.equal(result.failureStage, 'CLI');
  assert.equal(result.cliMode, 'ask');
  assert.equal(result.cliStatus, 'FAILED');
  assert.equal(result.cliPermissionMode, 'read-only');
  assert.equal(result.usageScope, 'unknown');
  assert.equal(result.partialOutputPath, null);
  assert.doesNotMatch(JSON.stringify(result), /legacy-secret/);
  assert.equal(result.response, '');
  assert.equal(result.partialResponse, null);
  assert.doesNotThrow(() => TaskResultSchema.parse(result));
});

test('运行中的旧任务会补齐 v3 阶段、活动和进度摘要', () => {
  const result = normalizeTaskResult({
    status: 'RUNNING', mode: 'ask', taskId: 'task_running', workspaceDir: 'D:\\Projects\\demo',
    armed: true, revision: 12, progress: {
      files: 1, commands: 2, filesRead: 8, filesChanged: 1, commandsRun: 2, toolCalls: 4,
      responseChars: 120, latestText: 'partial', lastActivity: { tool: 'fileRead', file: 'a.ts' }
    }, partialResponse: 'partial'
  });
  assert.equal(result.status, 'RUNNING');
  assert.equal(result.currentPhase, 'ANALYZING');
  assert.equal(result.managedProcess, 'ALIVE');
  assert.equal(result.progress.filesRead, 8);
  assert.equal(result.progress.toolCalls, 4);
  assert.equal(result.lastActivity?.tool, 'fileRead');
  assert.equal(result.activeTool, 'fileRead');
  assert.equal(result.activeFile, 'a.ts');
  assert.equal(result.latestText, 'partial');
  const summary = summarizeTask(result);
  assert.equal(summary.summary, true);
  assert.equal(summary.schemaVersion, 3);
  assert.equal(summary.unchanged, false);
  assert.equal('response' in summary, false);
  assert.equal(summary.progress?.phase, 'ANALYZING');
  assert.equal(summary.activeTool, 'fileRead');
  assert.equal(summary.activeFile, 'a.ts');
});

test('v3 明确提供空工具列表时不从历史活动猜测当前工具', () => {
  const result = normalizeTaskResult({ status: 'RUNNING', mode: 'code',
    progress: { lastActivity: { tool: 'commandExecution', file: 'old.ts', command: 'cat old.ts' }, recentTools: [] } });
  assert.equal(result.activeTool, null);
  assert.equal(result.activeFile, null);
  assert.equal(result.recentCommand, 'cat old.ts');
});

test('v3 错误保留 CLI 诊断、标准错误和部分输出路径', () => {
  const result = normalizeTaskResult({
    status: 'FAILED', executionStatus: 'CLI_OUTPUT_INVALID', taskId: 'task_error', mode: 'code',
    response: '错误信息', stderrTail: 'stderr tail', errorCode: 'INVALID_PROTOCOL',
    partialResponse: 'partial', partialOutputPath: 'D:\\tmp\\partial.txt', upstreamDurationSeconds: 1.5
  });
  assert.equal(result.response, '错误信息');
  assert.equal(result.stderrTail, 'stderr tail');
  assert.equal(result.cliMode, 'code');
  assert.equal(result.cliPermissionMode, 'on-request');
  assert.equal(result.partialOutputPath, 'D:\\tmp\\partial.txt');
  assert.equal(result.upstreamDurationSeconds, 1.5);
  assert.equal(result.failureStage, 'RESULT');
});

test('成功任务的回答字符数来自完整正文', () => {
  const result = normalizeTaskResult({ status: 'SUCCESS', executionStatus: 'COMPLETED', response: 'done' });
  assert.equal(result.progress.responseChars, 4);
});

test('v3 读取嵌套的进度版本、最近文本和工具记录', () => {
  const result = normalizeTaskResult({
    status: 'RUNNING', executionStatus: 'RUNNING', taskId: 'task_nested', mode: 'code', armed: true, revision: 9,
    progress: { files: 0, commands: 0, progressRevision: 3, latestText: 'nested text',
      recentTools: [{ stepId: 'tool-1', stepIndex: 1, tool: 'commandExecution', state: 'DONE', success: true }] }
  });
  assert.equal(result.progressRevision, 3);
  assert.equal(result.latestText, 'nested text');
  assert.equal(result.recentTools[0]?.stepId, 'tool-1');
});

test('v3 预检失败、未确认退出和超时的状态与续接提示一致', () => {
  const preflight = normalizeTaskResult({
    status: 'FAILED', executionStatus: 'CONVERSATION_UNKNOWN', errorCode: 'CONVERSATION_UNKNOWN',
    taskId: 'task_preflight', mode: 'code', workspaceDir: 'D:\\Projects\\demo', conversationId: 'unknown',
    executionStarted: false, armed: true
  });
  assert.equal(preflight.executionStarted, false);
  assert.equal(preflight.managedProcess, 'NOT_STARTED');
  assert.equal(preflight.resumeExample, null);
  assert.doesNotMatch(String(preflight.nextAction), /续接/);

  const legacyPreflight = normalizeTaskResult({
    status: 'FAILED', executionStatus: 'MODEL_UNAVAILABLE', errorCode: 'MODEL_UNAVAILABLE',
    workspaceDir: 'D:\\Projects\\demo', conversationId: 'old-session', armed: true
  });
  assert.equal(legacyPreflight.executionStarted, false);
  assert.equal(legacyPreflight.resumeExample, null);
  const preparing = normalizeTaskResult({ status: 'RUNNING', phase: 'STARTING', armed: true, conversationId: 'old' });
  assert.equal(preparing.executionStarted, false);
  assert.equal(preparing.managedProcess, 'NOT_STARTED');

  const stopping = normalizeTaskResult({
    status: 'RUNNING', executionStatus: 'PROCESS_TERMINATION_UNCONFIRMED',
    errorCode: 'PROCESS_TERMINATION_UNCONFIRMED', phase: 'STOPPING', armed: true,
    executionStarted: true, managedProcess: 'EXITED'
  });
  assert.equal(stopping.managedProcess, 'UNKNOWN');

  for (const executionStatus of ['CANCELLED', 'INTERRUPTED', 'PREPARING']) {
    const timeout = normalizeTaskResult({ status: 'TIMEOUT', executionStatus, errorCode: 'TIMEOUT' });
    assert.equal(timeout.executionStatus, 'TIMEOUT');
  }
});

test('v3 旧会话标识不能把输入或准备阶段的失败判为已执行或可续接', () => {
  const stages = {
    INPUT: ['CONVERSATION_RECORD_INVALID', 'CONVERSATION_WORKSPACE_MISMATCH'],
    PREPARING: ['STATE_UNAVAILABLE', 'SESSION_MISMATCH', 'WORKSPACE_MISMATCH', 'MODEL_MISMATCH',
      'EFFORT_MISMATCH', 'APPROVAL_MISMATCH', 'SANDBOX_MISMATCH', 'TOOLS_NOT_ISOLATED',
      'READONLY_GUARD_UNAVAILABLE', 'WORKSPACE_BUSY', 'WORKSPACE_CHANGED']
  };
  for (const [stage, codes] of Object.entries(stages)) {
    for (const errorCode of codes) {
      const task = { status: 'FAILED', errorCode, armed: true, conversationId: 'old', workspaceDir: 'D:\\Projects\\demo' };
      const result = normalizeTaskResult(task);
      assert.equal(result.failureStage, stage, errorCode);
      assert.equal(result.executionStarted, false, errorCode);
      assert.equal(result.managedProcess, 'NOT_STARTED', errorCode);
      assert.equal(result.resumeExample, null, errorCode);
      assert.doesNotMatch(String(result.nextAction), /续接/, errorCode);
      assert.equal(normalizeTaskResult({ ...task, executionStarted: true }).resumeExample, null, errorCode);
      const legacy = normalizeTaskResult({ ...task, failureStage: 'CODEX' });
      assert.equal(legacy.failureStage, 'CLI', errorCode);
      assert.deepEqual(legacy, normalizeTaskResult({ ...task, failureStage: 'CLI' }), errorCode);
    }
  }
});

test('v3 区分准备、占用协调、查询、结果和中断错误', () => {
  const task = { status: 'FAILED', workspaceDir: 'D:\\demo', conversationId: 'old' };
  for (const errorCode of ['INVALID_CURSOR', 'INVALID_CONFIG', 'WORKER_BINDING_INVALID']) {
    const result = normalizeTaskResult({ ...task, errorCode });
    assert.equal(result.failureStage, 'PREPARING', errorCode);
    assert.equal(result.executionStarted, false, errorCode);
    assert.equal(result.resumeExample, null, errorCode);
  }
  for (const [errorCode, stage] of Object.entries({ LEASE_COORDINATION_BUSY: 'PREPARING',
    WORKSPACE_RECORD_INVALID: 'QUERY', TASK_RECORD_INVALID: 'QUERY', CONVERSATION_MISMATCH: 'RESULT',
    WORKER_INTERRUPTED: 'RESULT' })) {
    const result = normalizeTaskResult({ ...task, errorCode });
    assert.equal(result.failureStage, stage, errorCode);
    assert.equal(result.executionStarted, true, errorCode);
    if (errorCode === 'CONVERSATION_MISMATCH') assert.equal(result.resumeExample, null);
  }
  const interrupted = normalizeTaskResult({ ...task, errorCode: 'INTERRUPT_UNCONFIRMED', failureStage: 'CODEX' });
  assert.equal(interrupted.failureStage, 'STOPPING');
  assert.equal(interrupted.nextAction, '中断尚未确认，请按原 taskId 继续查询直到进程退出。');
});

test('v3 保留显式阶段、停止优先级和按错误码给出的处理建议', () => {
  const task = { status: 'FAILED', workspaceDir: 'D:\\demo', conversationId: 'old', executionStarted: true };
  const blocked = normalizeTaskResult({ ...task, errorCode: 'PERMISSION_BLOCKED' });
  assert.equal(blocked.failureStage, 'CLI');
  assert.equal(blocked.executionStarted, true);
  assert.equal(blocked.resumeExample, null);
  assert.match(String(blocked.nextAction), /审批策略/);
  assert.match(String(errorTask('WORKSPACE_BUSY', '占用').nextAction), /取消占用/);
  assert.match(String(errorTask('TOOLS_NOT_ISOLATED', '隔离').nextAction), /实际沙箱/);
  assert.equal(errorTask('TASK_INVALID', '无效').failureStage, 'QUERY');
  assert.equal(normalizeTaskResult({ ...task, errorCode: 'STATE_UNAVAILABLE', failureStage: 'QUERY' }).failureStage, 'QUERY');
  assert.equal(normalizeTaskResult({ ...task, errorCode: 'TIMEOUT', failureStage: 'CLI' }).failureStage, 'STOPPING');
  assert.match(String(normalizeTaskResult({ ...task, errorCode: 'TURN_FAILED' }).resumeExample), /codex_code/);
});

test('v3 在字段各自的长度上限内保留末尾进度并脱敏', () => {
  const text = 'x'.repeat(9000) + ' Authorization: Bearer private-test\nEND';
  const result = normalizeTaskResult({ status: 'RUNNING', partialResponse: text, stderrTail: text });
  assert.equal(result.latestText.length, 4000);
  assert.equal(result.partialResponse?.length, 8000);
  assert.equal(result.stderrTail.length, 8192);
  assert.match(result.latestText, /已隐藏\]\nEND$/);
  assert.doesNotMatch(JSON.stringify(result), /private-test/);
});

test('完整结果和摘要遮住含空格、转义或未闭合引号的凭据并保留认证方案', () => {
  const text = [
    'Authorization: Bearer "dummy one"', '{"authorization":"Basic dummy two","password":"dummy three"}',
    "api_key='dummy four' access-token=\"dummy five\"", "Bearer 'dummy six'",
    'refresh_token="dummy \\"seven\\" end"', "password='dummy eight", 'Authorization: "Bearer dummy nine',
    'visible'
  ].join('\n');
  const safe = clean(text);
  assert.equal(clean(safe), safe);
  assert.match(safe, /Bearer "\[已隐藏\]"/);
  assert.match(safe, /"Basic \[已隐藏\]"/);
  assert.match(safe, /"Bearer \[已隐藏\]/);
  assert.match(safe, /\nvisible$/);
  const result = normalizeTaskResult({ status: 'FAILED', error: text, identityDiagnostic: text,
    stderrTail: text, partialResponse: text });
  for (const value of [result, summarizeTask(result)]) {
    assert.equal(value.errorMessage, safe);
    assert.equal(value.identityDiagnostic, safe);
    assert.doesNotMatch(JSON.stringify(value), /dummy|one|two|three|four|five|six|seven|eight|nine/);
  }
});

test('裸认证值后仍有文字或长度上限截在认证方案内时，重复清洗保持幂等', () => {
  for (const value of ['Authorization: dummy visible', 'Authorization: [已隐藏] "dummy words"',
    'Authorization: "Bearer dummy words"', 'Authorization: Basic "dummy words"']) {
    assert.doesNotMatch(clean(value), /dummy|words/);
    assert.equal(clean(clean(value)), clean(value));
    for (let length = 1; length <= value.length; length++) {
      const safe = clean('x'.repeat(MAX_ERROR_CHARS - length) + value);
      assert.ok(safe.length <= MAX_ERROR_CHARS);
      assert.ok(clean(safe) === safe, '截断位置 ' + length);
    }
  }
});

test('额度结果使用统一 groups 和 remaining_fraction 结构', () => {
  const result = normalizeQuota({ status: 'SUCCESS', data: {
    rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1924992000 } }
  } });
  assert.equal(result.status, 'SUCCESS');
  assert.equal(result.groups[0]?.name, 'Codex');
  assert.equal(result.groups[0]?.buckets[0]?.remaining_fraction, 0.77);
  assert.equal(result.groups[0]?.buckets[0]?.window, '300m');
});

test('错误出口和状态封装都严格遵守 v3 Schema', () => {
  const task = errorTask('INVALID_ARGUMENT', '参数无效。', 'task_bad');
  assert.equal(task.status, 'ERROR');
  assert.equal(task.errorCode, 'INVALID_ARGUMENT');
  assert.throws(() => TaskResultSchema.parse({ ...task, unexpected: true }));
  const envelope = StatusEnvelopeSchema.parse({ schemaVersion: 3, kind: 'task', data: task });
  assert.equal(envelope.kind, 'task');
  assert.equal(envelope.data.status, 'ERROR');
});

test('异常数值时间戳回退为 null 不抛错，并行工具下保留活动工具信息', () => {
  const result = normalizeTaskResult({
    status: 'RUNNING', mode: 'code', startedAt: 1e16, finishedAt: -1e16, deadline: 1e16,
    recentTools: [
      { stepId: 's1', tool: 'fileRead', state: 'DONE', success: true },
      { stepId: 's2', tool: 'fileRead', state: 'DONE', success: true },
      { stepId: 's3', tool: 'fileRead', state: 'DONE', success: true },
      { stepId: 's4', tool: 'fileRead', state: 'DONE', success: true },
      { stepId: 'long-1', tool: 'commandExecution', file: 'package.json', command: 'npm test', state: 'ACTIVE' }
    ]
  });
  assert.equal(result.startedAt, null);
  assert.equal(result.finishedAt, null);
  assert.equal(result.deadlineAt, null);
  assert.equal(result.activeTool, 'commandExecution');
  assert.equal(result.activeFile, 'package.json');
  assert.doesNotThrow(() => TaskResultSchema.parse(result));
});

test('v3 扩展年份不阻断任务结果及额度重置时间的转换', () => {
  for (const value of [253402300800000, Date.now() * 1000, -62167219200001]) {
    const result = normalizeTaskResult({ status: 'SUCCESS', response: 'ok', startedAt: value,
      finishedAt: value, deadlineAt: value, progress: { lastOutputAt: value } });
    assert.deepEqual([result.startedAt, result.finishedAt, result.deadlineAt, result.lastOutputAt], [null, null, null, null]);
    assert.equal(result.response, 'ok');
    const quota = normalizeQuota({ status: 'SUCCESS', data: { rateLimits: { primary: { resetsAt: value } } } });
    assert.equal(quota.groups[0].buckets[0].reset_time, null);
  }
});

test('v3 同一额度组保留单组警告和多组窗口且不重复', () => {
  const root = { limitId: 'codex', limitName: 'Codex', rateLimitReachedType: 'rate_limit_reached' };
  const quota = normalizeQuota({ status: 'SUCCESS', data: { rateLimits: root, rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 20 }, rateLimitReachedType: null }
  } } });
  assert.equal(quota.groups.length, 1);
  assert.equal(quota.groups[0].buckets[0].remaining_fraction, 0.8);
  assert.equal(quota.warnings.filter(w => w.includes('rate_limit_reached')).length, 1);
});

test('normalizeQuota 保留 rateLimitReachedType 告警并安全截断超限组与名称', () => {
  const reachedOnly = normalizeQuota({ status: 'SUCCESS', data: {
    rateLimits: { limitId: 'codex', limitName: 'Codex', rateLimitReachedType: 'usage_limit' }
  } });
  assert.equal(reachedOnly.groups.length, 1);
  assert.match(reachedOnly.warnings[0] ?? '', /usage_limit/);

  const many: Record<string, unknown> = {};
  for (let i = 0; i < 20; i++) {
    many[`g_${i}`] = { limitName: `grp_${i}_` + 'n'.repeat(300), rateLimitReachedType: i === 18 ? 'hit_18' : undefined,
      primary: { usedPercent: 10, windowDurationMins: 60, resetsAt: 1924992000 } };
  }
  const truncated = normalizeQuota({ status: 'SUCCESS', data: { rateLimitsByLimitId: many } });
  assert.equal(truncated.groups.length, 16);
  assert.equal(truncated.groups[0]?.name.length, 256);
  assert.ok(truncated.warnings.some(w => w.includes('hit_18')));
});
