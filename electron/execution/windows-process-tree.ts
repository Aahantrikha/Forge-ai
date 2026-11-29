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
  const uint ACCESS = 0x00101001; // SYNCHRONIZE | QUERY_LIMITED_INFORMATION | TERMINATE
  const uint WAIT_OBJECT_0 = 0;
  const uint WAIT_TIMEOUT = 258;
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
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr handle, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

  sealed class Target {
    public Entry entry;
    public IntPtr handle;
    public long created;
    public Target(Entry entry, IntPtr handle, long created) {
      this.entry = entry; this.handle = handle; this.created = created;
    }
  }

  static List<Entry> Snapshot() {
    var entries = new List<Entry>();
    IntPtr handle = CreateToolhelp32Snapshot(2, 0);
    if (handle == IntPtr.Zero || handle.ToInt64() == -1) return null;
    try {
      var entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
      if (!Process32First(handle, ref entry)) return null;
      do {
        entries.Add(entry);
        entry = new Entry(); entry.size = (uint)Marshal.SizeOf(typeof(Entry));
      } while (Process32Next(handle, ref entry));
    } finally { CloseHandle(handle); }
    return entries;
  }

  public static bool Kill(int root) {
    long snapshotAt = DateTime.UtcNow.ToFileTimeUtc();
    var entries = Snapshot();
    if (entries == null) return false;
    Entry rootEntry = entries.Find(e => e.pid == (uint)root);
    if (rootEntry.pid != (uint)root) return false;
    var seen = new HashSet<int>(); seen.Add(root);
    var ordered = new List<Entry>(); ordered.Add(rootEntry);
    bool changed;
    do {
      changed = false;
      foreach (var entry in entries) {
        int pid = (int)entry.pid;
        if (!seen.Contains(pid) && seen.Contains((int)entry.parent)) {
          seen.Add(pid); ordered.Add(entry); changed = true;
        }
      }
    } while (changed);
    var opened = new Dictionary<int, Target>();
    bool success = true;
    try {
      foreach (var entry in ordered) {
        int pid = (int)entry.pid;
        Target parent = null;
        if (pid != root && !opened.TryGetValue((int)entry.parent, out parent)) {
          success = false; continue;
        }
        IntPtr process = OpenProcess(ACCESS, false, pid);
        if (process == IntPtr.Zero) { success = false; continue; }
        long created, exited, kernel, user;
        long parentCreated, parentExited, parentKernel, parentUser;
        if (!GetProcessTimes(process, out created, out exited, out kernel, out user) || created > snapshotAt ||
            (parent != null && (created < parent.created ||
              (WaitForSingleObject(parent.handle, 0) == WAIT_OBJECT_0 &&
               GetProcessTimes(parent.handle, out parentCreated, out parentExited, out parentKernel, out parentUser) &&
               created > parentExited)))) {
          CloseHandle(process); success = false; continue;
        }
        opened.Add(pid, new Target(entry, process, created));
      }
      // A reused PID can point at a different process after the first snapshot.
      // Holding its handle pins the identity while this second snapshot checks PPID.
      var current = Snapshot();
      if (current == null) return false;
      var currentParents = new Dictionary<int, int>();
      foreach (var entry in current) currentParents[(int)entry.pid] = (int)entry.parent;
      var valid = new HashSet<int>();
      foreach (var entry in ordered) {
        int pid = (int)entry.pid;
        Target target;
        if (!opened.TryGetValue(pid, out target)) continue;
        if (pid != root && !valid.Contains((int)entry.parent)) { success = false; continue; }
        int actualParent;
        uint state = WaitForSingleObject(target.handle, 0);
        if (state != WAIT_OBJECT_0 &&
            (!currentParents.TryGetValue(pid, out actualParent) || actualParent != (int)target.entry.parent)) {
          success = false; continue;
        }
        valid.Add(pid);
      }
      for (int i = ordered.Count - 1; i >= 0; --i) {
        int pid = (int)ordered[i].pid;
        Target target;
        if (!valid.Contains(pid) || !opened.TryGetValue(pid, out target)) continue;
        uint state = WaitForSingleObject(target.handle, 0);
        if (state == WAIT_TIMEOUT && !TerminateProcess(target.handle, 1)) success = false;
        else if (state != WAIT_TIMEOUT && state != WAIT_OBJECT_0) success = false;
      }
      var wait = Stopwatch.StartNew();
      foreach (int pid in valid) {
        var target = opened[pid];
        int remaining = Math.Max(0, 3000 - (int)wait.ElapsedMilliseconds);
        if (WaitForSingleObject(target.handle, (uint)remaining) != WAIT_OBJECT_0) success = false;
      }
      return success;
    } finally {
      foreach (var target in opened.Values) CloseHandle(target.handle);
    }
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
