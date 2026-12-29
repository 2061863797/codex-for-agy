import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { windowsBaseEnv } from '../shared/env.js';
import { clean } from '../shared/sanitize.js';
import { powershellPath, requireSelfIdentity } from './identity.js';

// 在 worker 启动 App Server 前创建守护进程。守护进程自身不属于这个 Job，
// 它只持有本次 worker 的进程句柄，任何时候都不按一个可被复用的 PID 杀进程。
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
try {
Import-Module -Name ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
using System.Runtime.InteropServices;
using System.ComponentModel;

public static class WorkerJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attr, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, byte[] info, uint length);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int type, [Out] byte[] info, uint length, IntPtr read);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    public static void Monitor(int pid, string started, string file, string token, long until) {
        using (var worker = Process.GetProcessById(pid)) {
            var handle = worker.Handle;
            if (worker.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() != started)
                throw new Exception("Worker identity mismatch");
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
            try {
                // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags.
                var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
                BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
                if (!SetInformationJobObject(job, 9, limits, (uint)limits.Length)
                    || !AssignProcessToJobObject(job, handle)) throw new Win32Exception();
                File.WriteAllText(file + ".arming", token);
                File.Move(file + ".arming", file + ".armed");
                var stop = DateTime.MaxValue;
                while (!worker.WaitForExit(100)) {
                    if (stop == DateTime.MaxValue && (File.Exists(file + ".cancel")
                         || until > 0 && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= until))
                        stop = DateTime.UtcNow.AddSeconds(15);
                    if (DateTime.UtcNow >= stop) break;
                }
                // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses.
                var info = new byte[48];
                for (var i=0; i<400; ++i) {
                    if (!QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero)) throw new Win32Exception();
                    if (BitConverter.ToUInt32(info, 40) == 0) {
                        var observed = DateTime.UtcNow;
                        for (var attempt = 0; attempt < 5; ++attempt) {
                            try {
                                if (File.Exists(file + ".stopped") && File.ReadAllText(file + ".stopped") == token) return;
                                if (!File.Exists(file + ".stopping") || File.ReadAllText(file + ".stopping") != token) {
                                    File.WriteAllText(file + ".stopping", token);
                                    File.SetLastWriteTimeUtc(file + ".stopping", observed);
                                }
                                File.Move(file + ".stopping", file + ".stopped");
                                break;
                            } catch (Exception e) {
                                if (attempt == 4 || !(e is IOException || e is UnauthorizedAccessException)) throw;
                                Thread.Sleep(25);
                            }
                        }
                        return;
                    }
                    if (i == 0) TerminateJobObject(job, 1);
                    Thread.Sleep(25);
                }
            } finally { CloseHandle(job); }
        }
    }
}
'@
    [WorkerJob]::Monitor([int]$env:CFA_WORKER_PID, $env:CFA_WORKER_TIME, $env:CFA_FILE, $env:CFA_TOKEN, [long]$env:CFA_DEADLINE)
} catch {
    [IO.File]::WriteAllText($env:CFA_FILE + '.job-error', $_.Exception.Message)
    throw
}
`;

function jobEnv(file: string, token: string, deadline?: number): NodeJS.ProcessEnv {
  return {
    ...windowsBaseEnv(process.env, { systemPowerShellModules: true }),
    CFA_WORKER_PID: String(process.pid),
    CFA_WORKER_TIME: requireSelfIdentity() ?? '',
    CFA_FILE: file,
    CFA_TOKEN: token,
    CFA_DEADLINE: String(deadline ?? 0)
  };
}

export function readJobError(file: string): string | undefined {
  const target = file + '.job-error';
  try {
    const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1n) return;
    const fd = fs.openSync(target, 'r');
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) return;
      const buffer = Buffer.alloc(4096);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return clean(buffer.toString('utf8', 0, bytes)).slice(0, 512) || undefined;
    } finally { fs.closeSync(fd); }
  } catch { /* 诊断不可读时保留原退出判定。 */ }
}

export async function armJob(file: string, token: string, deadline?: number): Promise<void> {
  if (process.platform !== 'win32') return;
  // Windows PowerShell 在 DETACHED_PROCESS 下可能直接退出；由独立 Node 持有其标准句柄。
  const host = "const r=require('node:child_process').spawnSync(process.argv[1],process.argv.slice(2),{windowsHide:true});process.exitCode=r.status??1";
  const watcher = spawn(process.execPath, ['-e',host,powershellPath,'-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(supervisor, 'utf16le').toString('base64')], {
    stdio: 'ignore', windowsHide: true, detached: true,
    env: jobEnv(file, token, deadline)
  });
  let failure: Error | undefined;
  watcher.once('error', error => { failure = error; });
  watcher.unref();
  const deadlineAt = Date.now() + 30_000;
  while (Date.now() < deadlineAt) {
    if (failure) throw failure;
    if (watcher.exitCode !== null) {
      const detail = readJobError(file) ?? String(watcher.exitCode);
      throw new Error('Windows Job 初始化失败 ' + detail);
    }
    try {
      if (fs.lstatSync(file + '.armed').isFile() && fs.readFileSync(file + '.armed', 'utf8') === token) return;
    } catch { /* 等待原子发布完成 */ }
    await sleep(25);
  }
  throw new Error('Windows Job 初始化超时');
}

export function stopped(file: string, token: string): boolean {
  if (process.platform !== 'win32') return true;
  try {
    return fs.lstatSync(file + '.stopped').isFile() && fs.readFileSync(file + '.stopped', 'utf8') === token;
  } catch { return false; }
}

// 旧版可能在删除目录登记和正文之后才遇到被占用的 .armed。
// 没有任务记录可供比对时，只接受同一任务的两份原生 UUID 退出凭据。
export function confirmedJobPair(file: string, expected?: string): boolean {
  if (process.platform !== 'win32') return false;
  try {
    const armed = fs.lstatSync(file + '.armed', { bigint: true });
    const receipt = fs.lstatSync(file + '.stopped', { bigint: true });
    if (!armed.isFile() || !receipt.isFile() || armed.size !== 36n || receipt.size !== 36n
      || (armed.dev === receipt.dev && armed.ino === receipt.ino)) return false;
    const token = fs.readFileSync(file + '.armed', 'utf8');
    if (expected !== undefined && token !== expected) return false;
    return /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(token) && stopped(file, token);
  } catch { return false; }
}
