import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { queryCodex } from './codex/index.js';
import { windowsBaseEnv } from './shared/env.js';
import { clean, obj } from './shared/sanitize.js';
import { absolutePath, resolveConfigPath } from './config.js';
import { powershellPath } from './tasks/identity.js';
import { stripExtendedPrefix, TaskError, write } from './tasks/store.js';
import type { Config, ToolResult } from './types.js';

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  languageMode?: () => string;
  query?: (config: Config) => Promise<ToolResult>;
}

const HARDLINK_ERROR_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EMLINK']);

function classifyStateError(error: unknown): { errorCode: string; error: string } {
  if (error instanceof TaskError) return { errorCode: error.code, error: error.message };
  const err = error as NodeJS.ErrnoException & { syscall?: string };
  const code = err?.code ?? '';
  if (HARDLINK_ERROR_CODES.has(code) || (err?.syscall === 'link' && code !== 'EACCES' && code !== 'ENOENT')) {
    return {
      errorCode: 'STATE_HARDLINK_UNAVAILABLE',
      error: '状态目录不支持原子硬链接：' + clean(String(error))
    };
  }
  return {
    errorCode: 'STATE_DIR_UNAVAILABLE',
    error: '状态目录不可用：' + clean(String(error))
  };
}

function probeStateDir(stateDir: string, platform: NodeJS.Platform): Record<string, unknown> {
  try {
    if (!absolutePath.safeParse(stateDir).success) {
      throw new TaskError('INVALID_CONFIG', '状态目录必须为绝对路径。');
    }
    const cleanStateDir = stripExtendedPrefix(path.resolve(stateDir));
    if (platform === 'win32' && cleanStateDir.startsWith('\\\\')) {
      throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC），请使用支持硬链接的本机卷。');
    }
    const jobsDir = path.join(stateDir, 'jobs-v1');
    for (const candidate of [stateDir, jobsDir]) {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) {
        throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录不能是符号链接或非目录：' + candidate);
      }
    }
    let current = jobsDir;
    for (;;) {
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isDirectory()) {
          throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录必须是普通目录：' + current);
        }
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录根路径不存在：' + current);
      }
      current = parent;
    }
    const testedDirectory = stripExtendedPrefix(fs.realpathSync.native(current));
    if (platform === 'win32' && testedDirectory.startsWith('\\\\')) {
      throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC），请使用支持硬链接的本机卷。');
    }
    const scratch = fs.mkdtempSync(path.join(testedDirectory, '.codex-for-agy-doctor-'));
    const probeFile = path.join(scratch, 'probe.json');
    try {
      if (!write(probeFile, { check: true }, true) || write(probeFile, { check: false }, true)
          || fs.readFileSync(probeFile, 'utf8') !== '{"check":true}') {
        throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '硬链接未能无覆盖地发布记录：' + testedDirectory);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    return { ok: true, path: stateDir, testedDirectory, atomicHardLinks: true };
  } catch (error) {
    const classified = classifyStateError(error);
    return { ok: false, path: stateDir, atomicHardLinks: false, ...classified };
  }
}

function probeLanguageMode(env: NodeJS.ProcessEnv): string {
  return childProcess.execFileSync(powershellPath, ['-NoProfile', '-NonInteractive', '-Command',
    "$PSModuleAutoLoadingPreference='None';$ExecutionContext.SessionState.LanguageMode"],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: windowsBaseEnv(env) });
}

function checkPowerShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env, languageMode?: () => string): Record<string, unknown> {
  if (platform !== 'win32') {
    return { ok: true, skipped: true, reason: '仅 Windows 的 Job 监护需要 PowerShell FullLanguage' };
  }
  try {
    const readMode = languageMode ?? (() => {
      try { return probeLanguageMode(env); }
      catch (error) {
        // Windows PowerShell 5.1 首次冷启动可能超时，重试一次以利用已预热的程序集缓存。
        if ((error as NodeJS.ErrnoException)?.code !== 'ETIMEDOUT') throw error;
        return probeLanguageMode(env);
      }
    });
    const mode = readMode().trim();
    if (mode === 'FullLanguage') {
      return { ok: true, path: powershellPath, languageMode: mode };
    }
    return {
      ok: false, path: powershellPath, languageMode: mode, errorCode: 'POWERSHELL_CONSTRAINED',
      error: 'PowerShell 处于受限语言模式（' + mode + '），无法启动 Windows Job 监护。'
    };
  } catch (error) {
    return {
      ok: false, path: powershellPath, errorCode: 'POWERSHELL_UNAVAILABLE',
      error: '无法检测 PowerShell 语言模式：' + clean(error instanceof Error ? error.message : String(error))
    };
  }
}

export async function runDoctor(config: Config, options: DoctorOptions = {}): Promise<ToolResult> {
  const platform = options.platform ?? process.platform;
  const codexReport = options.query ? await options.query(config) : await queryCodex(config, 'doctor');
  const configPath = resolveConfigPath(options.env);
  const configInfo = {
    ok: true, path: configPath, exists: fs.existsSync(configPath),
    defaultModel: config.defaultModel ?? null,
    defaultEffort: config.defaultEffort ?? null,
    defaultAutoApprove: config.defaultAutoApprove
  };
  const stateDirCheck = probeStateDir(config.stateDir, platform);
  const powershell = checkPowerShell(platform, options.env, options.languageMode);

  const account = obj(codexReport.data);
  const needsLogin = account.authenticated === false && account.requiresOpenaiAuth !== false;
  const codexFailure = codexReport.status !== 'SUCCESS' ? codexReport : needsLogin
    ? { errorCode: 'AUTH_REQUIRED', error: '当前 Codex 需要认证，请先完成登录并运行 codex login status。' }
    : undefined;
  const data: Record<string, unknown> = {
    ...account,
    stateDir: config.stateDir,
    ...(codexFailure && { codex: { ok: false, errorCode: codexFailure.errorCode, error: codexFailure.error } }),
    config: configInfo,
    stateDirCheck,
    powershell
  };

  const firstFailure = codexFailure ?? (!stateDirCheck.ok ? stateDirCheck : !powershell.ok ? powershell : undefined);
  if (!firstFailure) return { kind: 'doctor', status: 'SUCCESS', data };
  return {
    kind: 'doctor', status: 'FAILED',
    errorCode: String(firstFailure.errorCode ?? 'DOCTOR_FAILED'),
    error: String(firstFailure.error ?? '自检未通过。'),
    data
  };
}
