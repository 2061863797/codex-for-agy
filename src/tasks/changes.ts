import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Task } from './store.js';

// 只读检查不刷新 Git 索引，不启动用户的文件系统监控。快照不完整时省略变化结论。
export function snapshot(cwd: string) {
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  });
  try {
    cwd = git('rev-parse', '--show-toplevel').trimEnd();
    const head = git('rev-parse', '--verify', '--quiet', 'HEAD');
    const status = git('status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all').split('\0').filter(Boolean);
    const staged = git('diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff').split('\0');
    const index = new Map<string, string>(), files = new Map<string, string>();
    for (let n = 0; n + 1 < staged.length; n += 2) index.set(staged[n + 1], staged[n]);
    if (status.length > 2000) return;
    let budget = 64 * 1024 * 1024;
    for (const entry of status) {
      const name = entry.slice(3), file = path.join(cwd, name);
      let digest = '';
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() && !stat.isSymbolicLink()) return;
        if ((budget -= stat.size) < 0) return;
        digest = createHash('sha256').update(stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file)).digest('hex');
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return; }
      files.set(name, entry.slice(0, 2) + digest + (index.get(name) ?? ''));
    }
    return { head, files };
  } catch { return; }
}

export function reportChanges(task: Task, before: ReturnType<typeof snapshot>): void {
  if (!before) return;
  const after = snapshot(task.workspaceDir);
  if (!after) return;
  const names = new Set([...before.files.keys(), ...after.files.keys()]);
  const changed = [...names].filter(name => before.files.get(name) !== after.files.get(name));
  if (before.head !== after.head) changed.unshift('HEAD');
  task.workspaceChanged = changed.length > 0;
  if (changed.length) task.workspaceChangeSummary = changed.slice(0, 20);
}
