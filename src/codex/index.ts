import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Config, Execution, Mode, Progress, TaskInput, ToolResult } from '../types.js';
import { clean, obj, str, type Obj } from '../shared/sanitize.js';
import { CodexError, Rpc } from './rpc.js';
import { runTurn } from './turn.js';

function failure(error: unknown, code = 'CODEX_FAILED'): Execution {
  return {
    status: 'FAILED', executionStatus: error instanceof CodexError ? error.code : code,
    errorCode: error instanceof CodexError ? error.code : code,
    error: clean(error instanceof Error ? error.message : '本机 Codex 调用失败。')
  };
}

function quotaInfo(raw: unknown): Obj | null {
  if (!raw) return null;
  const { limitId, limitName, primary, secondary, rateLimitReachedType } = obj(raw);
  function window(value: unknown): Obj | null {
    const { usedPercent, windowDurationMins, resetsAt } = obj(value);
    if (typeof usedPercent !== 'number') return null;
    return { usedPercent, windowDurationMins, resetsAt };
  }
  return { limitId, limitName, primary: window(primary), secondary: window(secondary), rateLimitReachedType };
}

async function models(rpc: Rpc): Promise<Obj[]> {
  const result: Obj[] = [];
  for await (const m of rpc.list('model/list', {})) {
    if (m.hidden === true || !str(m.id)) continue;
    const efforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
    result.push({ id: m.id, model: m.model, displayName: m.displayName, isDefault: m.isDefault,
      defaultReasoningEffort: m.defaultReasoningEffort,
      supportedReasoningEfforts: efforts.map(e => str(obj(e).reasoningEffort)).filter(Boolean) });
  }
  return result;
}

export async function queryCodex(config: Config, kind: 'doctor' | 'models' | 'quota'): Promise<ToolResult> {
  let rpc: Rpc | undefined;
  try {
    // App Server 需要一个可路由的工作目录。使用调用方当前目录，避免把
    // Windows 用户目录当成工作区而触发 workspace routing discovery failed。
    rpc = new Rpc(config, process.cwd());
    await rpc.start();
    let data: Obj;
    if (kind === 'doctor') {
      const js = /\.[cm]?js$/i.test(rpc.bin);
      const { stdout } = await promisify(execFile)(js ? process.execPath : rpc.bin, js ? [rpc.bin, '--version'] : ['--version'],
        { windowsHide: true, timeout: 10_000 });
      try {
        const info = await rpc.call('account/read', { refreshToken: false });
        data = { codexPath: rpc.bin, version: stdout.trim(), accountType: obj(info.account).type ?? null,
          authenticated: Boolean(info.account), requiresOpenaiAuth: info.requiresOpenaiAuth ?? null, stateDir: config.stateDir };
      } catch (accountError) {
        // 新版 App Server 在工作区路由尚未发现时可能拒绝 account/read。
        // getAuthStatus 不依赖该路由，仍可安全报告本地认证方法和未知项。
        const auth = await rpc.call('getAuthStatus', { includeToken: false, refreshToken: false });
        const authMethod = str(auth.authMethod) || null;
        data = { codexPath: rpc.bin, version: stdout.trim(), accountType: authMethod,
          authenticated: Boolean(authMethod), authMethod, requiresOpenaiAuth: auth.requiresOpenaiAuth ?? null,
          accountReadError: clean(accountError instanceof Error ? accountError.message : 'account/read 失败'),
          stateDir: config.stateDir };
      }
    } else if (kind === 'models') {
      data = { models: await models(rpc) };
    } else {
      let values;
      try { values = await rpc.call('account/rateLimits/read', {}); }
      catch (error) { throw new CodexError('QUOTA_UNKNOWN', '当前账户的额度未知。' + failure(error).error); }
      const rateLimits = quotaInfo(values.rateLimits);
      const rateLimitsByLimitId = Object.fromEntries(
        Object.entries(obj(values.rateLimitsByLimitId)).map(([k, v]) => [k, quotaInfo(v)]));
      if (values.ordinaryUsageAllowed !== false
        && ![rateLimits, ...Object.values(rateLimitsByLimitId)].some(q => q?.primary || q?.secondary || q?.rateLimitReachedType))
        throw new CodexError('QUOTA_UNKNOWN', '当前账户未提供可用额度数据。');
      data = { rateLimits, rateLimitsByLimitId, ordinaryUsageAllowed: values.ordinaryUsageAllowed };
    }
    return { kind, status: 'SUCCESS', data };
  } catch (err) {
    return { kind, ...failure(err) };
  } finally { await rpc?.close(); }
}

function sameDir(dir: unknown, expected: string): boolean {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  try { return path.relative(realpathSync.native(dir), realpathSync.native(expected)) === ''; }
  catch { return false; }
}

function verifyPolicy(result: Obj, input: TaskInput, ask: boolean, auto: boolean, approval: unknown, reviewer: string): void {
  const sandbox = obj(result.sandbox);
  const thread = obj(result.thread);
  if (!sameDir(result.cwd, input.workspace_dir) || ('cwd' in thread && !sameDir(thread.cwd, input.workspace_dir)))
    throw new CodexError('WORKSPACE_MISMATCH', 'Codex 返回的实际目录和任务目录不一致。');
  if (ask) {
    if (sandbox.type !== 'readOnly' || sandbox.networkAccess !== false || result.approvalPolicy !== 'never')
      throw new CodexError('READONLY_GUARD_UNAVAILABLE', '只读沙箱、网络或审批策略不符合要求。');
  } else {
    // workspaceWrite 已包含核验过的 cwd。writableRoots 列出额外目录，可以为空。
    if (sandbox.type !== 'workspaceWrite' || sandbox.networkAccess !== false
      || sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true
      || !Array.isArray(sandbox.writableRoots)
      || sandbox.writableRoots.some(d => !sameDir(d, input.workspace_dir)))
      throw new CodexError('SANDBOX_MISMATCH', '无法确认编码沙箱仅允许工作区写入、禁用网络并排除临时目录。');
    if (JSON.stringify(result.approvalPolicy) !== JSON.stringify(approval) || result.approvalsReviewer !== reviewer)
      throw new CodexError('APPROVAL_MISMATCH', auto ? 'Codex 未启用所需的原生自动审批。' : 'Codex 未应用指定的本机审批策略。');
  }
}

export async function execute(config: Config, mode: Mode, input: TaskInput, signal: AbortSignal,
  onProgress: (p: Progress) => void): Promise<Execution> {
  let rpc: Rpc | undefined;
  const progress: Progress = {
    phase: 'preparing', commands: 0, files: 0, filesRead: 0, filesChanged: 0, commandsRun: 0,
    toolCalls: 0, responseChars: 0, progressRevision: 0, lastProgressAt: Date.now(), lastOutputAt: Date.now(), recentTools: []
  };
  const meta: Pick<Execution, 'conversationId' | 'model' | 'effort'> = {};
  try {
    signal.throwIfAborted();
    const cwd = input.workspace_dir;
    const ask = mode === 'ask';
    const auto = !ask && (input.auto_approve ?? config.defaultAutoApprove);
    const model = input.model ?? config.defaultModel;
    const effort = input.effort ?? config.defaultEffort;
    rpc = new Rpc(config, cwd);
    await rpc.start();
    signal.throwIfAborted();
    const local = (await rpc.call('config/read', { cwd, includeLayers: false })).config;
    if (!local || typeof local !== 'object') throw new CodexError('CONFIG_UNAVAILABLE', '无法核对 Codex 的有效配置。');
    const effective = obj(local);
    const features = obj(effective.features);
    if (['apps', 'hooks', 'plugins'].some(key => features[key] === true))
      throw new CodexError('TOOLS_NOT_ISOLATED', '受托线程仍启用了外部插件、应用或钩子。');
    const approval = ask ? 'never' : auto ? 'on-request' : effective.approval_policy ?? 'on-request';
    const reviewer = auto ? 'auto_review' : 'user';
    // config/read 会合并项目、用户和托管配置。空对象不能移除已有服务，必须逐项限制。
    const servers = Object.fromEntries(Object.keys(obj(effective.mcp_servers)).map(k => [k, { enabled: false }]));
    const threadConfig: Obj = { mcp_servers: servers, model_reasoning_effort: effort,
      sandbox_workspace_write: { writable_roots: [], network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true } };
    const params = {
      cwd, model, approvalPolicy: approval, approvalsReviewer: reviewer, sandbox: ask ? 'read-only' : 'workspace-write',
      config: threadConfig,
      developerInstructions: '你是由 agy 明确委派的 Codex。仅执行本次任务，不得调用 agy、反向 MCP、其他代理或递归委派。'
        + (ask ? '只读检查，禁止修改文件、运行写入命令或请求额外权限。' : '只在指定工作区的授权范围内修改并验证，保留用户已有改动。')
        + '说明真实执行结果、验证情况和限制，不输出密钥。'
    };
    signal.throwIfAborted();
    let cachedModels: Obj[] | undefined;
    if (model) {
      cachedModels = await models(rpc);
      const match = cachedModels.find(m => m.model === model || m.id === model);
      if (!match) throw new CodexError('MODEL_UNAVAILABLE', '当前 Codex 模型列表中没有指定的模型。');
      if (effort && (!Array.isArray(match.supportedReasoningEfforts) || !match.supportedReasoningEfforts.includes(effort)))
        throw new CodexError('EFFORT_UNAVAILABLE', '指定模型不支持该推理强度。');
    }
    signal.throwIfAborted();
    const result = input.conversation_id
      ? await rpc.call('thread/resume', { ...params, threadId: input.conversation_id, excludeTurns: true })
      : await rpc.call('thread/start', { ...params, ephemeral: false });
    const threadId = str(obj(result.thread).id);
    if (!threadId || (input.conversation_id && input.conversation_id !== threadId))
      throw new CodexError('SESSION_MISMATCH', 'Codex 未返回请求的会话。');
    verifyPolicy(result, input, ask, auto, approval, reviewer);
    if (model && result.model !== model) throw new CodexError('MODEL_MISMATCH', 'Codex 未使用指定模型。');
    if (effort && result.reasoningEffort !== effort) throw new CodexError('EFFORT_MISMATCH', 'Codex 未使用指定推理强度。');
    meta.model = str(result.model) || undefined;
    meta.effort = str(result.reasoningEffort) || undefined;
    for await (const service of rpc.list('mcpServerStatus/list', { threadId })) {
      if (service.runtimeStatus !== 'disabled' || Object.keys(obj(service.tools)).length)
        throw new CodexError('TOOLS_NOT_ISOLATED', '无法确认外部 MCP 已禁用，停止委派。');
    }
    if (model || effort) {
      const list = cachedModels ?? await models(rpc);
      const match = list.find(m => m.model === result.model || m.id === result.model);
      if (model && !match) throw new CodexError('MODEL_UNAVAILABLE', '当前 Codex 模型列表中没有指定的模型。');
      if (effort && (!match || !Array.isArray(match.supportedReasoningEfforts) || !match.supportedReasoningEfforts.includes(effort)))
        throw new CodexError('EFFORT_UNAVAILABLE', '指定模型不支持该推理强度。');
    }
    signal.throwIfAborted();
    const text = input.context ? input.prompt + '\n\n补充上下文\n' + input.context : input.prompt;
    const execution = await runTurn(rpc, { threadId, input: [{ type: 'text', text, text_elements: [] }],
      model: meta.model, effort: meta.effort, approvalPolicy: approval, approvalsReviewer: reviewer },
      signal, progress, onProgress, ask);
    const executionStarted = Boolean(progress.conversationId);
    if (progress.conversationId) meta.conversationId = progress.conversationId;
    return { ...meta, executionStarted, ...execution,
      ...(progress.partialResponse ? { partialResponse: progress.partialResponse } : {}),
      ...(progress.executionStatus ? { executionStatus: progress.executionStatus } : {}) };
  } catch (error) {
    if (error instanceof CodexError && error.code === 'TURN_START_UNCONFIRMED')
      return { ...meta, executionStarted: false, ...failure(error) };
    const executionStarted = Boolean(progress.conversationId);
    if (progress.conversationId) meta.conversationId = progress.conversationId;
    return { ...meta, executionStarted, executionStatus: progress.executionStatus, partialResponse: progress.partialResponse,
      ...(signal.aborted && !executionStarted ? { status: 'CANCELLED' as const } : failure(error)) };
  } finally { await rpc?.close(); }
}
