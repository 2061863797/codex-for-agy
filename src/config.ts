import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Config } from './types.js';

// Windows 上的单个根分隔符仍依赖当前盘符，不能作为跨进程路径。
export const absolutePath = z.string().min(1).max(32767).refine(value =>
  !value.includes('\0') && path.isAbsolute(value) &&
  (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value)),
  '必须提供绝对路径');
export const modelName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/);
export const effortName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

const schema = z.object({
  stateDir: absolutePath.optional(),
  codexPath: absolutePath.optional(),
  defaultModel: modelName.optional(),
  defaultEffort: effortName.optional(),
  defaultAutoApprove: z.boolean().default(true)
}).strict();

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODEX_FOR_AGY_CONFIG !== undefined) return env.CODEX_FOR_AGY_CONFIG;
  const home = homedir();
  const base = process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'codex-for-agy')
    : path.join(home, '.config', 'codex-for-agy');
  return path.join(base, 'config.json');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = homedir();
  const local = process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'codex-for-agy')
    : undefined;
  const stateDir = local ? path.join(local, 'state') : path.join(home, '.local', 'state', 'codex-for-agy');
  const explicit = env.CODEX_FOR_AGY_CONFIG;
  const file = resolveConfigPath(env);
  if (!absolutePath.safeParse(file).success) throw new Error('INVALID_CONFIG: 配置文件必须使用绝对路径');

  let raw = '{}';
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (explicit !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('INVALID_CONFIG: 无法读取配置文件 ' + file);
    }
  }
  let values: unknown;
  try {
    values = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('INVALID_CONFIG: 配置文件不是有效的 JSON ' + file);
  }
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    throw new Error('INVALID_CONFIG: 检查配置项 ' + (parsed.error.issues[0].path.join('.') || '或未知字段'));
  }
  const config = parsed.data;
  const resolved = {
    ...config,
    stateDir: env.CODEX_FOR_AGY_STATE_DIR ?? config.stateDir ?? stateDir,
    codexPath: env.CODEX_FOR_AGY_CODEX_PATH ?? config.codexPath
  };
  if (!schema.safeParse(resolved).success) throw new Error('INVALID_CONFIG: stateDir 和 codexPath 必须是绝对路径');
  return resolved;
}
