import { spawn, spawnSync } from 'node:child_process'

const TASKKILL_TIMEOUT_MS = 5_000
const POWERSHELL_TIMEOUT_MS = 10_000

// PowerShell 5.1 is installed with Windows. Toolhelp32 avoids CIM/WMI, which
// may be disabled even when the process owner can terminate its own children.
const FALLBACK_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class ForgeProcessTree {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
  public struct Entry {
    public uint size, usage, pid;
    public IntPtr heap;
    public uint module, threads, parent;
    public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)] static extern bool Process32First(IntPtr handle, ref Entry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)] static extern bool Process32Next(IntPtr handle, ref Entry entry);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  public static bool Kill(int root) {
    var entries = new List<Entry>();
    IntPtr handle = CreateToolhelp32Snapshot(2, 0);
    if (handle == IntPtr.Zero || handle.ToInt64() == -1) return false;
    try {
      var entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
      if (!Process32First(handle, ref entry)) return false;
      do {
        entries.Add(entry);
        entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
      } while (Process32Next(handle, ref entry));
    } finally { CloseHandle(handle); }
    var seen = new HashSet<int>(); seen.Add(root);
    var descendants = new List<int>();
    bool changed;
    do {
      changed = false;
      foreach (var entry in entries) {
        int pid = (int)entry.pid;
        if (!seen.Contains(pid) && seen.Contains((int)entry.parent)) {
          seen.Add(pid); descendants.Add(pid); changed = true;
        }
      }
    } while (changed);
    descendants.Reverse();
    descendants.Add(root);
    bool success = true;
    foreach (int pid in descendants) {
      try {
        using (var process = Process.GetProcessById(pid)) {
          process.Kill();
          if (!process.WaitForExit(1500)) success = false;
        }
      } catch (ArgumentException) {
        // The process exited after the snapshot.
      } catch {
        success = false;
      }
    }
    return success;
  }
}
'@
Add-Type -TypeDefinition $source -ErrorAction Stop
if (-not [ForgeProcessTree]::Kill(FORGE_TARGET_PID)) { exit 1 }
`

function runKiller(executable: string, args: string[], timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (success: boolean) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(success)
    }
    try {
      const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: 'ignore' })
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(false)
      }, timeoutMs)
      timer.unref?.()
      child.once('error', () => finish(false))
      child.once('close', (code) => finish(code === 0))
    } catch {
      finish(false)
    }
  })
}

export async function killWindowsProcessTree(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (await runKiller('taskkill.exe', ['/PID', String(pid), '/T', '/F'], TASKKILL_TIMEOUT_MS)) return true
  const script = FALLBACK_SCRIPT.replace('FORGE_TARGET_PID', String(pid))
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return runKiller('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], POWERSHELL_TIMEOUT_MS)
}

/** Best effort cleanup when the app's bounded shutdown path cannot await a child. */
export function killWindowsProcessTreeSync(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    const taskkill = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore', timeout: TASKKILL_TIMEOUT_MS,
    })
    if (taskkill.status === 0) return true
    const script = FALLBACK_SCRIPT.replace('FORGE_TARGET_PID', String(pid))
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const fallback = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      shell: false, windowsHide: true, stdio: 'ignore', timeout: POWERSHELL_TIMEOUT_MS,
    })
    return fallback.status === 0
  } catch {
    return false
  }
}
