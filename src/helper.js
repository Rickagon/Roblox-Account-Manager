// One PowerShell that stays open and answers every question about Roblox's
// windows and processes. Starting a new one each time meant compiling the window
// code to disk again (about 15 temp files, scanned by the antivirus) every look.

const { spawn } = require('child_process');

const SCRIPT = String.raw`
$ProgressPreference='SilentlyContinue'
Add-Type @"
using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;
public class RamWindow { public long Hwnd; public int Pid; public string Title; }
public class RamWin {
 delegate bool EnumProc(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool SetWindowText(IntPtr h, string t);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
 [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
 [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr OpenFileMapping(uint access, bool inherit, string name);
 [DllImport("kernel32.dll")] static extern IntPtr MapViewOfFile(IntPtr m, uint access, uint high, uint low, UIntPtr bytes);
 [DllImport("kernel32.dll")] static extern bool UnmapViewOfFile(IntPtr v);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 // Roblox's note about which of its processes hears about the next launch. Only
 // ever read: "none", "unreadable" or "<pid> <1 if its window still exists>".
 public static string Note(string exe) {
  IntPtr m = OpenFileMapping(4, false, "Local\\" + exe.Replace('\\', '_').Replace('/', '_') + ".shm");
  if (m == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? "none" : "unreadable";
  IntPtr v = MapViewOfFile(m, 4, 0, 0, UIntPtr.Zero);
  string s = "unreadable";
  if (v != IntPtr.Zero) { s = Marshal.ReadInt32(v, 8) + " " + (IsWindow(new IntPtr(Marshal.ReadInt32(v, 0))) ? 1 : 0); UnmapViewOfFile(v); }
  CloseHandle(m);
  return s;
 }
 // The same as clicking the X.
 public static void AskToClose(int pid) { foreach (RamWindow w in List(new int[] { pid })) PostMessage(new IntPtr(w.Hwnd), 0x112, new IntPtr(0xF060), IntPtr.Zero); }
 // Visible top-level windows of these processes.
 public static RamWindow[] List(int[] pids) {
  List<RamWindow> found = new List<RamWindow>();
  EnumWindows(delegate(IntPtr h, IntPtr l) {
   int pid; GetWindowThreadProcessId(h, out pid);
   if (Array.IndexOf(pids, pid) >= 0 && IsWindowVisible(h)) {
    StringBuilder s = new StringBuilder(256); GetWindowText(h, s, 256);
    RamWindow w = new RamWindow(); w.Hwnd = h.ToInt64(); w.Pid = pid; w.Title = s.ToString(); found.Add(w);
   }
   return true;
  }, IntPtr.Zero);
  return found.ToArray();
 }
}
"@
# A command line never changes, so each Roblox process is only looked up once.
$RamCommands = @{}
function Get-RobloxCommand($procs) {
  $out = @{}; $keys = @{}; $ask = $false
  foreach ($p in $procs) {
    $key = ''; try { $key = "$($p.Id)|$($p.StartTime.Ticks)" } catch { }
    $keys[[int]$p.Id] = $key
    if ($key -and $RamCommands.ContainsKey($key)) { $out[[int]$p.Id] = $RamCommands[$key] } else { $ask = $true }
  }
  if ($ask) {
    if ($RamCommands.Count -gt 200) { $RamCommands.Clear() }
    foreach ($c in @(Get-CimInstance Win32_Process -Filter "Name='RobloxPlayerBeta.exe'")) {
      $id = [int]$c.ProcessId
      if (-not $c.CommandLine -or -not $keys.ContainsKey($id)) { continue }
      $out[$id] = $c.CommandLine
      if ($keys[$id]) { $RamCommands[$keys[$id]] = $c.CommandLine }
    }
  }
  return $out
}
while ($null -ne ($ramLine = [Console]::In.ReadLine())) {
  $ramOk = 1; $ramText = ''
  try {
    $ramAsk = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ramLine)) | ConvertFrom-Json
    foreach ($ramVar in $ramAsk.env.PSObject.Properties) { [Environment]::SetEnvironmentVariable($ramVar.Name, [string]$ramVar.Value) }
    $ramText = @(& ([ScriptBlock]::Create($ramAsk.script)) | ForEach-Object { "$_" }) -join [char]10
  } catch { $ramOk = 0; $ramText = "$_" }
  [Console]::Out.WriteLine("$ramOk " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($ramText)))
  [Console]::Out.Flush()
}`;

const TIMEOUT = 20000;  // never hang a launch on a stuck helper
const MAX_JOBS = 5000;  // then a fresh one, so it can't grow over days

let helper = null; // { child, jobs, text }
let current = null;
const queue = [];

function start() {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const h = { child, jobs: 0, text: '' };
  const gone = e => { if (helper === h) { helper = null; finish(new Error(e?.message || 'The window helper stopped')); } };
  child.on('error', gone);
  child.on('exit', () => gone());
  child.stdin.on('error', () => {}); // it died: 'exit' reports that
  child.stdout.on('data', d => {
    if (helper !== h) return;
    h.text += d;
    const end = h.text.indexOf('\n');
    if (end < 0) return;
    const m = h.text.slice(0, end).trim().match(/^([01]) ?(\S*)$/); // an empty answer is fine
    h.text = h.text.slice(end + 1);
    if (!m) return;
    const answer = Buffer.from(m[2], 'base64').toString('utf8').trim();
    if (m[1] === '1') finish(null, answer); else finish(new Error(answer));
  });
  return h;
}

function stop() {
  const h = helper;
  helper = null;
  if (!h) return;
  h.child.stdin.end(); // it leaves by itself when its input ends
  setTimeout(() => { try { h.child.kill(); } catch { /* already gone */ } }, 1000).unref();
}

// A waiting helper must not keep the app (or a test) from ending.
function keepAwake(h, on) { for (const x of [h.child, h.child.stdin, h.child.stdout]) x[on ? 'ref' : 'unref']?.(); }

function finish(err, value) {
  const job = current;
  if (!job) return;
  current = null;
  clearTimeout(job.timer);
  if (helper) {
    keepAwake(helper, false);
    if (helper.jobs >= MAX_JOBS) stop();
  }
  if (err) job.reject(err); else job.resolve(value);
  next();
}

function next() {
  if (current || !queue.length) return;
  const job = current = queue.shift();
  helper ||= start();
  helper.jobs++;
  keepAwake(helper, true);
  job.timer = setTimeout(() => {
    const h = helper;
    helper = null;
    try { h?.child.kill(); } catch { /* already gone */ }
    finish(new Error('Windows took too long to answer'));
  }, TIMEOUT);
  helper.child.stdin.write(`${Buffer.from(JSON.stringify({ script: job.script, env: job.env }), 'utf8').toString('base64')}\n`);
}

/** Runs a PowerShell script in the helper and returns what it printed. One at a time, in order. */
function ps(script, env = {}) {
  return new Promise((resolve, reject) => {
    queue.push({ script, env, resolve, reject });
    next();
  });
}

module.exports = { ps, stop };
