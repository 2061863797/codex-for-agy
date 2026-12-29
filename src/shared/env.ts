import { tmpdir } from 'node:os';
import { win32 as path } from 'node:path';

export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = env[name];
  if (exact?.trim()) return exact;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && env[key]?.trim()) return env[key];
  }
}

export function deleteEnvKeys(env: NodeJS.ProcessEnv, names: readonly string[], caseInsensitive = true): void {
  if (!caseInsensitive) {
    for (const name of names) delete env[name];
    return;
  }
  const keys = new Set(names.map(key => key.toLowerCase()));
  for (const key of Object.keys(env)) if (keys.has(key.toLowerCase())) delete env[key];
}

export function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return envValue(env, 'SystemRoot') ?? envValue(env, 'WINDIR') ?? 'C:\\Windows';
}

export function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return path.join(windowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function windowsBaseEnv(input: NodeJS.ProcessEnv, options: { systemPowerShellModules?: boolean } = {}): NodeJS.ProcessEnv {
  const root = windowsSystemRoot(input);
  const temp = envValue(input, 'TEMP') ?? envValue(input, 'TMP') ?? tmpdir();
  const base: NodeJS.ProcessEnv = {
    SystemRoot: root,
    WINDIR: envValue(input, 'WINDIR') ?? root,
    ComSpec: envValue(input, 'ComSpec') ?? path.join(root, 'System32', 'cmd.exe'),
    PATHEXT: envValue(input, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD',
    TEMP: temp,
    TMP: envValue(input, 'TMP') ?? temp
  };
  for (const name of ['PATH', 'APPDATA']) {
    const value = envValue(input, name);
    if (value) base[name] = value;
  }
  if (options.systemPowerShellModules) {
    base.PSModulePath = path.join(path.dirname(windowsPowerShellPath(input)), 'Modules');
  }
  // Windows 子进程只会收到同名键中的一个，先移除不同大小写的旧值。
  const env = { ...input };
  deleteEnvKeys(env, Object.keys(base));
  return { ...env, ...base };
}
