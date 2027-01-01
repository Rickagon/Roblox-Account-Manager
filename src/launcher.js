// Starting Roblox clients: finding the player, building the roblox-player: URI,
// multi-instance, and closing an account's previous client.

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function ps(script, env = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env: { ...process.env, ...env }, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 20000 }, // never hang a launch on a stuck helper
      (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout.trim())));
  });
}

const versionsDir = () => path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'Versions');

/** Newest fully installed RobloxPlayerBeta.exe, or ''. */
function newestPlayer(dir = versionsDir()) {
  try {
    return fs.readdirSync(dir)
      .map(d => path.join(dir, d, 'RobloxPlayerBeta.exe'))
      .filter(p => fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p), 'RobloxPlayerBeta.dll')))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || '';
  } catch { return ''; }
}

/**
 * The command Windows runs for roblox-player: links. Respects Bloxstrap-style
 * launchers if the user installed one. Returns { exe, args } where args contains "%1".
 * The registry lookup is cached (it's pure latency), but for a standard install
 * the newest version on disk is picked on every launch: Roblox updates while the
 * app is open and leaves the old version's folder behind.
 */
let cachedHandler = null;
async function getPlayerHandler() {
  if (!cachedHandler || !fs.existsSync(cachedHandler.exe)) {
    cachedHandler = null;
    const out = await ps(`(Get-ItemProperty 'Registry::HKEY_CLASSES_ROOT\\roblox-player\\shell\\open\\command' -ErrorAction SilentlyContinue).'(default)'`).catch(() => '');
    const m = out.match(/^"([^"]+)"\s*(.*)$/) || out.match(/^(\S+)\s*(.*)$/);
    if (m && fs.existsSync(m[1])) cachedHandler = { exe: m[1], args: m[2] || '%1' };
  }
  const standard = !cachedHandler || cachedHandler.exe.toLowerCase().startsWith(versionsDir().toLowerCase() + path.sep);
  const newest = standard ? newestPlayer() : '';
  if (newest) return { exe: newest, args: cachedHandler?.args || '%1' };
  if (cachedHandler) return cachedHandler;
  throw new Error('Roblox is not installed (no roblox-player handler found). Install Roblox from roblox.com first.');
}

/**
 * @param {object} o
 * @param {string} o.ticket authentication ticket
 * @param {string} o.browserTrackerId per-account id, lets us find this account's client later
 * @param {'game'|'job'|'follow'|'private'|'app'} o.mode
 * @param {number} [o.placeId]
 * @param {string} [o.jobId]
 * @param {number} [o.userId] user to follow
 * @param {string} [o.accessCode]
 * @param {string} [o.linkCode]
 */
function buildLaunchUri(o) {
  const base = 'https://www.roblox.com/Game/PlaceLauncher.ashx?';
  let launcherUrl = '';
  if (o.mode === 'follow') {
    launcherUrl = `${base}request=RequestFollowUser&userId=${o.userId}`;
  } else if (o.mode === 'private') {
    launcherUrl = `${base}request=RequestPrivateGame&placeId=${o.placeId}&accessCode=${o.accessCode}&linkCode=${o.linkCode || ''}`;
  } else if (o.mode === 'job') {
    launcherUrl = `${base}request=RequestGameJob&browserTrackerId=${o.browserTrackerId}&placeId=${o.placeId}&gameId=${o.jobId}&isPlayTogetherGame=false`;
  } else if (o.mode === 'game') {
    launcherUrl = `${base}request=RequestGame&browserTrackerId=${o.browserTrackerId}&placeId=${o.placeId}&isPlayTogetherGame=false`;
  }

  const parts = [
    'roblox-player:1',
    `launchmode:${o.mode === 'app' ? 'app' : 'play'}`,
    `gameinfo:${o.ticket}`,
    `launchtime:${Date.now()}`,
  ];
  if (launcherUrl) parts.push(`placelauncherurl:${encodeURIComponent(launcherUrl)}`);
  parts.push(`browsertrackerid:${o.browserTrackerId}`, 'robloxLocale:en_us', 'gameLocale:en_us', 'channel:', 'LaunchExp:InApp');
  return parts.join('+');
}

async function launchUri(uri) {
  const { exe, args } = await getPlayerHandler();
  // Registry args look like `"%1"` or `--player "%1"`; swap the placeholder for our URI.
  const tokens = (args.match(/"[^"]*"|\S+/g) || ['%1']).map(t => t.replace(/^"|"$/g, ''));
  if (!tokens.some(t => t.includes('%1'))) tokens.push('%1');
  const argv = tokens.map(t => t.replace('%1', uri));
  const child = spawn(exe, argv, { detached: true, stdio: 'ignore', windowsHide: false });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', e => { cachedHandler = null; reject(new Error(`Windows could not start Roblox (${e.code || e.message})`)); });
  });
  child.unref();
  // false for Bloxstrap-style launchers, which take their time to start Roblox.
  return { direct: /^RobloxPlayerBeta\.exe$/i.test(path.basename(exe)) };
}

/** Kills Roblox clients that were started for this browserTrackerId. */
async function closeClientsFor(browserTrackerId) {
  // Fast guard first: Get-Process is near-instant, Get-CimInstance Win32_Process
  // (needed for the command line) is slow (~1s). If no Roblox is running there's
  // nothing to close, so skip the CIM scan entirely - both in one spawn.
  const out = await ps(`
$ProgressPreference='SilentlyContinue'
if (-not (Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)) { return }
Get-CimInstance Win32_Process -Filter "Name='RobloxPlayerBeta.exe'" |
  Where-Object { $_.CommandLine -match ('(-b\\s+|browsertrackerid[:=])' + $env:TRACKER + '\\b') } |
  ForEach-Object { $_.ProcessId }`, { TRACKER: String(browserTrackerId) });
  const pids = out.split(/\s+/).filter(Boolean).map(Number);
  for (const pid of pids) {
    try { process.kill(pid); } catch { /* already gone */ }
  }
  if (pids.length) await new Promise(r => setTimeout(r, 750)); // let Roblox drop the session
  return pids.length;
}

async function countRobloxClients() {
  // Count only clients that actually have a window. A Roblox process lingers for
  // a while after you close its window, so counting all of them would keep the
  // limit "full" long after you've closed clients.
  const out = await ps(`$ProgressPreference='SilentlyContinue'; @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count`);
  const m = String(out).match(/\d+/);
  return m ? Number(m[0]) : 0;
}

/**
 * Force-kill Roblox clients whose window is gone but whose process is still
 * running (what happens when you X out and Roblox fails to exit). Spares clients
 * younger than minAgeSec so ones still loading (no window yet) aren't killed.
 * Returns how many it killed.
 */
/**
 * All RobloxPlayerBeta processes -> [{ pid, hasWindow }]. hasWindow means the
 * process has a VISIBLE top-level window right now - not just a MainWindowHandle,
 * which Roblox keeps set even after you close the window and it drops to the
 * background. Using real visible windows lets the watchdog spot backgrounded
 * clients and close them.
 */
async function listRobloxProcesses() {
  const out = await ps(`
$ProgressPreference='SilentlyContinue'
Add-Type @"
using System;using System.Runtime.InteropServices;
public class RamLP {
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
 public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
}
"@ -ErrorAction SilentlyContinue
$vis = @{}
$cb = [RamLP+EnumWindowsProc]{ param($h,$l)
  if ([RamLP]::IsWindowVisible($h)) { $procId = 0; [RamLP]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null; $vis[[int]$procId] = $true }
  return $true
}
[RamLP]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$out = New-Object System.Collections.ArrayList
Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue | ForEach-Object { $has = 0; if ($vis.ContainsKey([int]$_.Id)) { $has = 1 }; [void]$out.Add(("{0}\`t{1}" -f $_.Id, $has)) }
$out -join "\`n"`);
  return String(out).split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const [pid, w] = l.split('\t');
    return { pid, hasWindow: w === '1' };
  });
}

/**
 * One look at everything Roblox is running:
 * { updating, procs: [{ pid, hasWindow, authBox, tray, startMs }] }.
 * "tray" = started as `--launch-to-tray`: Roblox 0.751+ starts a background copy
 * of itself when a client quits. The slow command-line scan only runs when some
 * Roblox process has no visible window. Rejects if the look fails.
 */
async function snapshotRoblox() {
  const out = await ps(`
$ProgressPreference='SilentlyContinue'
$upd = @(Get-Process RobloxPlayerInstaller -ErrorAction SilentlyContinue).Count
"U|$upd"
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { exit 0 }
Add-Type @"
using System;using System.Text;using System.Runtime.InteropServices;
public class RamCl {
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
 public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
}
"@ -ErrorAction SilentlyContinue
$ids = @{}; foreach ($p in $procs) { $ids[[int]$p.Id] = $true }
$vis = @{}; $bad = @{}; $tray = @{}
$cb = [RamCl+EnumWindowsProc]{ param($h,$l)
  if ([RamCl]::IsWindowVisible($h)) {
    $procId = 0; [RamCl]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
    if ($ids.ContainsKey([int]$procId)) {
      $vis[[int]$procId] = $true
      $sb = New-Object System.Text.StringBuilder 256
      [RamCl]::GetWindowText($h, $sb, 256) | Out-Null
      if ($sb.ToString() -match 'Authentication Failed') { $bad[[int]$procId] = $true }
    }
  }
  return $true
}
[RamCl]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if (@($procs | Where-Object { -not $vis.ContainsKey([int]$_.Id) }).Count) {
  Get-CimInstance Win32_Process -Filter "Name='RobloxPlayerBeta.exe'" | Where-Object { $_.CommandLine -match '--launch-to-tray' } | ForEach-Object { $tray[[int]$_.ProcessId] = $true }
}
foreach ($p in $procs) {
  $ms = 0; try { $ms = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch { }
  "P|{0}|{1}|{2}|{3}|{4}" -f $p.Id, [int]$vis.ContainsKey([int]$p.Id), [int]$bad.ContainsKey([int]$p.Id), [int]$tray.ContainsKey([int]$p.Id), $ms
}
exit 0`);
  const snap = { updating: false, procs: [] };
  for (const line of out.split('\n')) {
    const f = line.trim().split('|');
    if (f[0] === 'U') snap.updating = Number(f[1]) > 0;
    if (f[0] === 'P') snap.procs.push({ pid: Number(f[1]), hasWindow: f[2] === '1', authBox: f[3] === '1', tray: f[4] === '1', startMs: Number(f[5]) || 0 });
  }
  return snap;
}

/**
 * Has this background copy picked up a game? When you launch while one exists,
 * Roblox hands the game to it and it becomes a normal client (its command line
 * still says --launch-to-tray). Its own session log says so before the window
 * shows up. Killing it then is what made launches silently vanish.
 */
function trayTookLaunch(startMs, dir = path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'logs')) {
  if (!startMs) return false;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = name.match(/_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z_Player_/);
      if (!m || /CrashHandler/.test(name)) continue;
      const at = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      if (at < startMs - 2000 || at > startMs + 15000) continue;
      const head = Buffer.alloc(256 * 1024);
      const fd = fs.openSync(path.join(dir, name), 'r');
      let n = 0;
      try { n = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      const text = head.toString('utf8', 0, n);
      if (text.includes('AppState/TrayMode') && /web launch, websiteBTId|User open main window/.test(text)) return true;
    }
  } catch { /* no logs -> treat as idle */ }
  return false;
}

/**
 * Background copies that are safe to close: no window, and no game handed to
 * them, or that game's window is closed again (`gameClosed`).
 */
function idleTrays(procs, tookLaunch = trayTookLaunch, gameClosed = () => false) {
  return procs.filter(p => p.tray && !p.hasWindow && (gameClosed(p.pid) || !tookLaunch(p.startMs)));
}

const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Closes Roblox's idle background copies and returns what's left:
 * { closed, updating, procs }. Clients showing an "Authentication Failed" box
 * are left open (procs[].authBox) so you can read it.
 */
async function cleanupRobloxLeftovers(gameClosed) {
  const snap = await snapshotRoblox();
  const idle = idleTrays(snap.procs, trayTookLaunch, gameClosed);
  for (const p of idle) { try { process.kill(p.pid); } catch { /* already gone */ } }
  for (let i = 0; i < 20 && idle.some(p => isAlive(p.pid)); i++) await new Promise(r => setTimeout(r, 50));
  return { closed: idle.length, updating: snap.updating, procs: snap.procs.filter(p => !idle.includes(p)) };
}

/** Force-kill the given process ids. */
async function killProcesses(pids) {
  if (!pids || !pids.length) return;
  // Some of them may already be gone; that's fine, never throw for it.
  await ps(`$ProgressPreference='SilentlyContinue'; Stop-Process -Id ${pids.map(Number).filter(Boolean).join(',')} -Force -ErrorAction SilentlyContinue; exit 0`).catch(() => {});
}

// Each client we launch carries its account's browserTrackerId in its command
// line, so a window is matched to its account by reading that tracker id back
// off the process - exact and unique, no launch-order or start-time guessing.

/**
 * What Roblox wrote about its own start and end since `sinceMs`, newest session
 * last. Only lines about windows, the lock and quitting; ids and keys are cut out.
 */
function robloxSessionNotes(sinceMs, dir = path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'logs')) {
  const out = [];
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!/_Player_/.test(name) || /CrashHandler/.test(name)) continue;
      const file = path.join(dir, name);
      const st = fs.statSync(file);
      if (st.birthtimeMs < sinceMs - 1000) continue;
      const head = Buffer.alloc(Math.min(st.size, 1024 * 1024));
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      const lines = head.toString('utf8').split(/\r?\n/)
        .filter(l => /Systray\]|WndProcessCheck\]|SingleSurfaceApp\] (setStage|shutDown|returnToLuaApp:)|AppState\/TrayMode|web launch|Joining game|Authentication|error code/i.test(l) && !/MutexWaitResultLoop/.test(l))
        .map(l => l.replace(/^\S*T(\d\d:\d\d:\d\d)[^ ]*/, '$1').replace(/https?:\S+/g, '(link)').replace(/(ticket|code|token)([=:" ]+)\S+/gi, '$1$2(cut)').replace(/[\w-]{28,}/g, '(cut)').replace(/\b\d{6,}/g, '(id)').replace(/(\d{1,3}\.){3}\d{1,3}/g, '(ip)').slice(0, 160))
        .filter((l, i, all) => l.slice(8) !== all[i - 1]?.slice(8));
      out.push(`session ${name.match(/_Player_(\w+?)_/)?.[1] || ''}`, ...(lines.length > 24 ? [...lines.slice(0, 8), '...', ...lines.slice(-15)] : lines));
    }
  } catch { /* no logs */ }
  return out.slice(-80);
}

/** Visible top-level windows owned by RobloxPlayerBeta -> [{ hwnd, title }]. */
async function listRobloxWindows() {
  const out = await ps(`
$ProgressPreference='SilentlyContinue'
Add-Type @"
using System;using System.Text;using System.Runtime.InteropServices;
public class RamEnum {
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
 public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
}
"@ -ErrorAction SilentlyContinue
$lines = New-Object System.Collections.ArrayList
$cb = [RamEnum+EnumWindowsProc]{ param($h,$l)
  if ([RamEnum]::IsWindowVisible($h)) {
    $procId = 0
    [RamEnum]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'RobloxPlayerBeta') {
      $sb = New-Object System.Text.StringBuilder 256
      [RamEnum]::GetWindowText($h, $sb, 256) | Out-Null
      [void]$lines.Add(("{0}\`t{1}" -f ([Int64]$h), $sb.ToString()))
    }
  }
  return $true
}
[RamEnum]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$lines -join "\`n"`);
  return String(out).split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const i = l.indexOf('\t');
    return i === -1 ? { hwnd: l, title: '' } : { hwnd: l.slice(0, i), title: l.slice(i + 1) };
  });
}

/** Apply { hwnd: title } to those windows in one call. */
async function applyWindowTitles(map) {
  if (!map || !Object.keys(map).length) return;
  await ps(`
$ProgressPreference='SilentlyContinue'
Add-Type @"
using System;using System.Runtime.InteropServices;
public class RamSet { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool SetWindowText(IntPtr h, string t); }
"@ -ErrorAction SilentlyContinue
$m = $env:RAM_TITLES | ConvertFrom-Json
foreach ($prop in $m.PSObject.Properties) {
  [RamSet]::SetWindowText([IntPtr][Int64]$prop.Name, [string]$prop.Value) | Out-Null
}`, { RAM_TITLES: JSON.stringify(map) });
}

/**
 * Map each visible Roblox game window to the browserTrackerId of the account
 * running it, read straight from the client's command line (every client we
 * launch carries "browsertrackerid:<id>"). Returns [{hwnd, tracker}]. This is
 * exact and unique per account - no start-time guessing, so two clients that
 * launch in the same second can't be mislabelled as each other.
 */
async function getWindowAccounts() {
  const out = await ps(`
$ProgressPreference='SilentlyContinue'
Add-Type @"
using System;using System.Runtime.InteropServices;
public class RamWA {
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
 public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
}
"@ -ErrorAction SilentlyContinue

$wins = New-Object System.Collections.ArrayList
$cb = [RamWA+EnumWindowsProc]{ param($h,$l)
  if ([RamWA]::IsWindowVisible($h)) {
    $procId = 0
    [RamWA]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'RobloxPlayerBeta') { [void]$wins.Add([pscustomobject]@{ hwnd=[Int64]$h; procId=$procId }) }
  }
  return $true
}
[RamWA]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
if ($wins.Count -eq 0) { return }

$cmd = @{}
Get-CimInstance Win32_Process -Filter "Name='RobloxPlayerBeta.exe'" | ForEach-Object {
  $cmd[[int]$_.ProcessId] = $_.CommandLine
}

$lines = New-Object System.Collections.ArrayList
foreach ($w in $wins) {
  $cl = $cmd[[int]$w.procId]
  if (-not $cl) { continue }
  $tid = $null
  if ($cl -match 'browsertrackerid[:=](\\d+)') { $tid = $matches[1] }
  elseif ($cl -match '-b\\s+(\\d+)') { $tid = $matches[1] }
  if ($tid) { [void]$lines.Add(("{0}\`t{1}" -f $w.hwnd, $tid)) }
}
$lines -join "\`n"`);
  return String(out).split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const i = l.indexOf('\t');
    return i === -1 ? null : { hwnd: l.slice(0, i), tracker: l.slice(i + 1) };
  }).filter(Boolean);
}

/** Tile every visible Roblox window into a grid across the primary monitor. */
async function arrangeWindows() {
  const out = await ps(`
$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type @"
using System;using System.Runtime.InteropServices;
public class RamArr {
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
 [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
 public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
}
"@ -ErrorAction SilentlyContinue

$wins = New-Object System.Collections.ArrayList
$cb = [RamArr+EnumWindowsProc]{ param($h,$l)
  if ([RamArr]::IsWindowVisible($h)) {
    $procId = 0
    [RamArr]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'RobloxPlayerBeta') { [void]$wins.Add([Int64]$h) }
  }
  return $true
}
[RamArr]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$n = $wins.Count
if ($n -eq 0) { return 0 }
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$cols = [int][math]::Ceiling([math]::Sqrt($n))
$rows = [int][math]::Ceiling($n / $cols)
$cw = [int][math]::Floor($wa.Width / $cols)
$ch = [int][math]::Floor($wa.Height / $rows)
for ($i=0; $i -lt $n; $i++) {
  $col = $i % $cols
  $row = [int][math]::Floor($i / $cols)
  $x = $wa.X + $col * $cw
  $y = $wa.Y + $row * $ch
  [RamArr]::ShowWindow([IntPtr][Int64]$wins[$i], 9) | Out-Null
  [RamArr]::MoveWindow([IntPtr][Int64]$wins[$i], [int]$x, [int]$y, [int]$cw, [int]$ch, $true) | Out-Null
}
$n`);
  const m = String(out).match(/\d+/);
  return m ? Number(m[0]) : 0;
}

// ---- Multi-Roblox ----
// Roblox refuses to start a second client while "ROBLOX_singletonMutex" is
// held by another Roblox. Grabbing it ourselves first makes every client
// believe it's the only one. Nothing is injected into Roblox.

let mutexHolder = null;
let mutexStopping = false;
let mutexOwned = false; // true only if WE created the lock (grabbed it before any Roblox)

// A background PowerShell process holds Roblox's single-instance handles for the
// whole session. It keeps a handle whether or not it created them, so even if a
// Roblox is already running (it owns them first) the handles stay alive once we
// hold them, letting extra clients launch.
function spawnHolder() {
  const script = `
$c1=$false; $c2=$false
$m = [System.Threading.Mutex]::new($true, 'ROBLOX_singletonMutex', [ref]$c1)
try { $e = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::AutoReset, 'ROBLOX_singletonEvent', [ref]$c2) } catch { }
# Our own previous holder can still be letting go. With no Roblox open, just wait for it.
if (-not $c1 -and -not (Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)) {
  try { $c1 = $m.WaitOne(4000) } catch [System.Threading.AbandonedMutexException] { $c1 = $true }
}
if ($c1) { [Console]::Out.WriteLine('OWNED') } else { [Console]::Out.WriteLine('EXISTS') }
[Console]::Out.Flush()
[void][Console]::In.ReadLine()
try { $m.ReleaseMutex() } catch { }
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
}

function enableMultiRoblox() {
  if (mutexHolder) return Promise.resolve({ enabled: true, owned: mutexOwned });
  mutexStopping = false;
  const child = spawnHolder();
  mutexHolder = child;
  child.on('exit', () => {
    if (mutexHolder !== child) return;
    mutexHolder = null;
    mutexOwned = false;
    // Persistent: if it dies unexpectedly, grab the lock again.
    if (!mutexStopping) setTimeout(() => { if (!mutexHolder && !mutexStopping) enableMultiRoblox(); }, 1000);
  });
  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    child.stdout.once('data', buf => { if (mutexHolder === child) mutexOwned = buf.toString().includes('OWNED'); finish({ enabled: true, owned: mutexOwned }); });
    child.on('exit', () => finish({ enabled: false, owned: false }));
    setTimeout(() => finish({ enabled: !!mutexHolder, owned: mutexOwned }), 9000);
  });
}

function disableMultiRoblox() {
  if (!mutexHolder) return;
  mutexStopping = true;
  mutexOwned = false;
  const child = mutexHolder;
  mutexHolder = null;
  try { child.stdin.end('\n'); } catch { /* ignore */ }
  setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 1000);
}

function isMultiRobloxEnabled() {
  return !!mutexHolder;
}

/** Is the lock really being held right now? Asks Windows instead of trusting our own flag. */
async function isLockHeld() {
  const out = await ps(`
$m = $null
if (-not [System.Threading.Mutex]::TryOpenExisting('ROBLOX_singletonMutex', [ref]$m)) { 'FREE'; exit 0 }
$got = $false
try { $got = $m.WaitOne(0) } catch { $got = $true }
if ($got) { $m.ReleaseMutex(); 'FREE' } else { 'HELD' }
exit 0`);
  return !out.includes('FREE');
}

/** Forget where Roblox is installed, so the next launch looks it up again. */
function forgetPlayer() { cachedHandler = null; }

// True only when the app grabbed the single-instance lock BEFORE any Roblox
// started. When false, launching a new client while one is running would cancel
// the running one, so joins must be blocked.
function isMultiRobloxOwned() {
  return mutexOwned;
}

module.exports = {
  getPlayerHandler,
  buildLaunchUri,
  launchUri,
  closeClientsFor,
  countRobloxClients,
  listRobloxProcesses,
  snapshotRoblox,
  idleTrays,
  trayTookLaunch,
  newestPlayer,
  cleanupRobloxLeftovers,
  killProcesses,
  listRobloxWindows,
  applyWindowTitles,
  getWindowAccounts,
  arrangeWindows,
  enableMultiRoblox,
  disableMultiRoblox,
  isMultiRobloxEnabled,
  isMultiRobloxOwned,
  isLockHeld,
  forgetPlayer,
  robloxSessionNotes,
};
