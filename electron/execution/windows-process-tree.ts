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
using System.Linq;
using System.Runtime.InteropServices;
public static class ForgeProcessTree {
  const uint ACCESS = 0x00101001; // SYNCHRONIZE | QUERY_LIMITED_INFORMATION | TERMINATE
  const uint WAIT_OBJECT_0 = 0;
  const uint WAIT_TIMEOUT = 258;
  const int MAX_ROUNDS = 8;
  const int MAX_WAIT_MS = 500;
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
    public int depth;
    public Target(Entry entry, IntPtr handle, long created, int depth) {
      this.entry = entry; this.handle = handle; this.created = created; this.depth = depth;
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
    var opened = new List<Target>();
    try {
      if (!AddRoot(rootEntry, snapshotAt, opened)) return false;
      bool initiallyFound = false;
      Discover(entries, opened, ref initiallyFound);

      // Stop the root first. It cannot create more children after its retained
      // process handle signals; existing descendants are then drained below.
      Target rootTarget = opened[0];
      // Test probes replace this token with a one-shot marker. Production
      // scripts replace it with an empty string.
      FORGE_AFTER_INITIAL_DISCOVERY
      Terminate(rootTarget);
      WaitForSingleObject(rootTarget.handle, MAX_WAIT_MS);

      // Children may have appeared after any earlier Toolhelp snapshot. Keep
      // every opened handle (PID + creation time) and resnapshot until a full
      // pass discovers no new descendants and all retained handles are dead.
      for (int round = 0; round < MAX_ROUNDS; round++) {
        var current = Snapshot();
        if (current == null) return false;
        bool foundNew = false;
        Discover(current, opened, ref foundNew);

        foreach (var target in opened.OrderByDescending(item => item.depth)) {
          if (target == rootTarget) continue;
          Terminate(target);
        }
        var wait = Stopwatch.StartNew();
        foreach (var target in opened) {
          int remaining = Math.Max(0, MAX_WAIT_MS - (int)wait.ElapsedMilliseconds);
          WaitForSingleObject(target.handle, (uint)remaining);
        }

        // This post-termination snapshot closes the race where a child was
        // spawned while its parent was being terminated. Its creation time
        // must fall inside a retained parent's lifetime before it is admitted.
        bool allExitedBeforeFinalSnapshot = opened.All(item => WaitForSingleObject(item.handle, 0) == WAIT_OBJECT_0);
        current = Snapshot();
        if (current == null) return false;
        foundNew = false;
        bool finalPassOk = Discover(current, opened, ref foundNew);
        bool allExited = opened.All(item => WaitForSingleObject(item.handle, 0) == WAIT_OBJECT_0);
        if (finalPassOk && !foundNew && allExitedBeforeFinalSnapshot && allExited) return true;
      }
      return false;
    } finally {
      foreach (var target in opened) CloseHandle(target.handle);
    }
  }

  static bool AddRoot(Entry entry, long snapshotAt, List<Target> opened) {
    IntPtr handle = OpenProcess(ACCESS, false, (int)entry.pid);
    if (handle == IntPtr.Zero) return false;
    long created, exited, kernel, user;
    if (!GetProcessTimes(handle, out created, out exited, out kernel, out user) || created > snapshotAt) {
      CloseHandle(handle); return false;
    }
    opened.Add(new Target(entry, handle, created, 0));
    return true;
  }

  static bool Discover(List<Entry> entries, List<Target> opened, ref bool foundNew) {
    bool success = true;
    bool changed;
    do {
      changed = false;
      foreach (var entry in entries) {
        int pid = (int)entry.pid;
        int parentPid = (int)entry.parent;
        if (pid == 0 || pid == parentPid) continue;
        if (opened.Any(item => (int)item.entry.pid == pid && IsSameProcess(item.handle, pid))) continue;
        if (!opened.Any(item => (int)item.entry.pid == parentPid)) continue;

        IntPtr process = OpenProcess(ACCESS, false, pid);
        if (process == IntPtr.Zero) {
          if (opened.Any(item => (int)item.entry.pid == parentPid) && IsStillListed(pid, parentPid)) success = false;
          continue;
        }
        long created, exited, kernel, user;
        if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) {
          CloseHandle(process);
          if (opened.Any(item => (int)item.entry.pid == parentPid) && IsStillListed(pid, parentPid)) success = false;
          continue;
        }

        Target parent = null;
        int parentMatches = 0;
        foreach (var candidate in opened) {
          if ((int)candidate.entry.pid != parentPid || !ContainsCreation(candidate, created)) continue;
          parent = candidate; parentMatches++;
        }
        if (parentMatches != 1) { CloseHandle(process); continue; }

        // The opened PID may have been reused since the snapshot. The pinned
        // parent lifetime check above is the identity proof: a replacement
        // process created after that parent's exit cannot be its descendant.
        if (opened.Any(item => (int)item.entry.pid == pid && item.created == created)) {
          CloseHandle(process); continue;
        }
        opened.Add(new Target(entry, process, created, parent.depth + 1));
        foundNew = true;
        changed = true;
      }
    } while (changed);
    return success;
  }

  static bool ContainsCreation(Target parent, long childCreated) {
    long created, exited, kernel, user;
    if (!GetProcessTimes(parent.handle, out created, out exited, out kernel, out user) || childCreated < created) return false;
    uint state = WaitForSingleObject(parent.handle, 0);
    return state == WAIT_TIMEOUT || (state == WAIT_OBJECT_0 && childCreated <= exited);
  }

  static bool IsSameProcess(IntPtr handle, int pid) {
    if (WaitForSingleObject(handle, 0) != WAIT_TIMEOUT) return false;
    // A live PID cannot be reused while this handle pins the process object.
    return true;
  }

  static bool IsStillListed(int pid, int parentPid) {
    var current = Snapshot();
    return current != null && current.Any(entry => (int)entry.pid == pid && (int)entry.parent == parentPid);
  }

  static bool Terminate(Target target) {
    uint state = WaitForSingleObject(target.handle, 0);
    if (state == WAIT_OBJECT_0) return true;
    if (state == WAIT_TIMEOUT && TerminateProcess(target.handle, 1)) return true;
    if (state == WAIT_TIMEOUT) {
      try {
        // The retained handle pins this process identity while .NET opens its
        // termination handle, so a recycled PID cannot target another job.
        using (var process = Process.GetProcessById((int)target.entry.pid)) process.Kill();
        return true;
      } catch {
        // The process may have exited while the second handle was opened.
      }
    }
    return WaitForSingleObject(target.handle, 0) == WAIT_OBJECT_0;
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
  return runKiller('powershell.exe', fallbackPowerShellArgs(pid), POWERSHELL_TIMEOUT_MS)
}

/** Encoded fallback invocation, with an optional test-only synchronization marker. */
export function fallbackPowerShellArgs(pid: number, afterInitialDiscoveryMarker?: string): string[] {
  const marker = afterInitialDiscoveryMarker
    ? `System.IO.File.WriteAllText(${JSON.stringify(afterInitialDiscoveryMarker)}, "ready"); System.Threading.Thread.Sleep(1000);`
    : ''
  const script = FALLBACK_SCRIPT
    .replace('FORGE_TARGET_PID', String(pid))
    .replace('FORGE_AFTER_INITIAL_DISCOVERY', marker)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
}

/** Best effort cleanup when the app's bounded shutdown path cannot await a child. */
export function killWindowsProcessTreeSync(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    const taskkill = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore', timeout: TASKKILL_TIMEOUT_MS,
    })
    if (taskkill.status === 0) return true
    const fallback = spawnSync('powershell.exe', fallbackPowerShellArgs(pid), {
      shell: false, windowsHide: true, stdio: 'ignore', timeout: POWERSHELL_TIMEOUT_MS,
    })
    return fallback.status === 0
  } catch {
    return false
  }
}
