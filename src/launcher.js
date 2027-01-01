// Starting Roblox clients: finding the player, building the roblox-player: URI,
// multi-instance, and closing an account's previous client.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ps } = require('./helper');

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
  const out = await ps(`
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return }
$cmd = Get-RobloxCommand $procs
$procs | Where-Object { $cmd[[int]$_.Id] -match ('(-b\\s+|browsertrackerid[:=])' + $env:TRACKER + '\\b') } | ForEach-Object { $_.Id }`, { TRACKER: String(browserTrackerId) });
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
  const out = await ps(`@(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count`);
  const m = String(out).match(/\d+/);
  return m ? Number(m[0]) : 0;
}

/**
 * All RobloxPlayerBeta processes -> [{ pid, hasWindow }]. hasWindow means the
 * process has a VISIBLE top-level window right now - not just a MainWindowHandle,
 * which Roblox keeps set even after you close the window and it drops to the
 * background. Using real visible windows lets the watchdog spot backgrounded
 * clients and close them.
 */
async function listRobloxProcesses() {
  const out = await ps(`
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return }
$vis = @{}; foreach ($w in [RamWin]::List([int[]]$procs.Id)) { $vis[[int]$w.Pid] = $true }
foreach ($p in $procs) { "{0}\`t{1}" -f $p.Id, [int]$vis.ContainsKey([int]$p.Id) }`);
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
$upd = @(Get-Process RobloxPlayerInstaller -ErrorAction SilentlyContinue).Count
"U|$upd"
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return }
$vis = @{}; $bad = @{}; $tray = @{}
foreach ($w in [RamWin]::List([int[]]$procs.Id)) {
  $vis[[int]$w.Pid] = $true
  if ($w.Title -match 'Authentication Failed') { $bad[[int]$w.Pid] = $true }
}
$hidden = @($procs | Where-Object { -not $vis.ContainsKey([int]$_.Id) })
if ($hidden.Count) {
  $cmd = Get-RobloxCommand $hidden
  foreach ($p in $hidden) { if ($cmd[[int]$p.Id] -match '--launch-to-tray') { $tray[[int]$p.Id] = $true } }
}
foreach ($p in $procs) {
  $ms = 0; try { $ms = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch { }
  "P|{0}|{1}|{2}|{3}|{4}" -f $p.Id, [int]$vis.ContainsKey([int]$p.Id), [int]$bad.ContainsKey([int]$p.Id), [int]$tray.ContainsKey([int]$p.Id), $ms
}`);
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
 * Background copies that do nothing: no window, and no game handed to
 * them, or that game's window is closed again (`gameClosed`).
 */
function idleTrays(procs, tookLaunch = trayTookLaunch, gameClosed = () => false) {
  return procs.filter(p => p.tray && !p.hasWindow && (gameClosed(p.pid) || !tookLaunch(p.startMs)));
}

const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Closes Roblox's idle background copies and returns what's left:
 * { closed, updating, procs, copies }.
 *
 * Only when nothing else of Roblox runs. Roblox writes down which copy gets the
 * next launch, and every open game keeps that note alive: close the copy while a
 * game is open, and each new client crashes (SingleInstanceGuard, "Invalid window
 * handle") until all of Roblox is closed. `copies` are the ones left for that reason. Clients showing an "Authentication Failed" box
 * are left open (procs[].authBox) so you can read it.
 */
async function cleanupRobloxLeftovers(gameClosed) {
  const snap = await snapshotRoblox();
  const idle = idleTrays(snap.procs, trayTookLaunch, gameClosed);
  if (idle.length < snap.procs.length) return { closed: 0, updating: snap.updating, procs: snap.procs, copies: idle };
  for (const p of idle) { try { process.kill(p.pid); } catch { /* already gone */ } }
  for (let i = 0; i < 20 && idle.some(p => isAlive(p.pid)); i++) await new Promise(r => setTimeout(r, 50));
  return { closed: idle.length, updating: snap.updating, procs: [], copies: [] };
}

/** Force-kill the given process ids. */
async function killProcesses(pids) {
  if (!pids || !pids.length) return;
  // Some of them may already be gone; that's fine, never throw for it.
  await ps(`Stop-Process -Id ${pids.map(Number).filter(Boolean).join(',')} -Force -ErrorAction SilentlyContinue`).catch(() => {});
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
        .filter(l => /RBXCRASH|NoReload|Systray\]|WndProcessCheck\]|SingleSurfaceApp\] (setStage|shutDown|returnToLuaApp:)|AppState\/TrayMode|web launch|Joining game|Authentication|error code/i.test(l) && !/MutexWaitResultLoop/.test(l))
        .map(l => l.replace(/^\S*T(\d\d:\d\d:\d\d)[^ ]*/, '$1').replace(/https?:\S+/g, '(link)').replace(/(ticket|code|token)([=:" ]+)\S+/gi, '$1$2(cut)').replace(/[\w-]{28,}/g, '(cut)').replace(/\b\d{6,}/g, '(id)').replace(/(\d{1,3}\.){3}\d{1,3}/g, '(ip)').slice(0, 160))
        .filter((l, i, all) => l.slice(8) !== all[i - 1]?.slice(8));
      out.push(`session ${name.match(/_Player_(\w+?)_/)?.[1] || ''}`, ...(lines.length > 24 ? [...lines.slice(0, 8), '...', ...lines.slice(-15)] : lines));
    }
  } catch { /* no logs */ }
  return out.slice(-80);
}

/** Did a client started since `sinceMs` crash because its launch went to a copy that's gone? */
function launchHitDeadCopy(sinceMs, dir = path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'logs')) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/_Player_/.test(name) || /CrashHandler/.test(name)) continue;
      const st = fs.statSync(path.join(dir, name));
      if (st.birthtimeMs < sinceMs - 1000 || st.size > 64 * 1024) continue; // it dies within its first lines
      if (/RBXCRASH.*SingleInstanceGuard/.test(fs.readFileSync(path.join(dir, name), 'utf8'))) return true;
    }
  } catch { /* no logs */ }
  return false;
}

/** Visible top-level windows owned by RobloxPlayerBeta -> [{ hwnd, title }]. */
async function listRobloxWindows() {
  const out = await ps(`
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return }
foreach ($w in [RamWin]::List([int[]]$procs.Id)) { "{0}\`t{1}" -f $w.Hwnd, $w.Title }`);
  return String(out).split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const i = l.indexOf('\t');
    return i === -1 ? { hwnd: l, title: '' } : { hwnd: l.slice(0, i), title: l.slice(i + 1) };
  });
}

/** Apply { hwnd: title } to those windows in one call. */
async function applyWindowTitles(map) {
  if (!map || !Object.keys(map).length) return;
  await ps(`
$m = $env:RAM_TITLES | ConvertFrom-Json
foreach ($prop in $m.PSObject.Properties) { [void][RamWin]::SetWindowText([IntPtr][Int64]$prop.Name, [string]$prop.Value) }`, { RAM_TITLES: JSON.stringify(map) });
}

/**
 * Map each visible Roblox game window to the browserTrackerId of the account
 * running it, read straight from the client's command line (every client we
 * launch carries "browsertrackerid:<id>"). Returns [{hwnd, tracker, title}]. This is
 * exact and unique per account - no start-time guessing, so two clients that
 * launch in the same second can't be mislabelled as each other.
 */
async function getWindowAccounts() {
  const out = await ps(`
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return }
$wins = [RamWin]::List([int[]]$procs.Id)
if (-not $wins.Count) { return }
$cmd = Get-RobloxCommand $procs
foreach ($w in $wins) {
  $cl = $cmd[[int]$w.Pid]; $tid = $null
  if ($cl -match 'browsertrackerid[:=](\\d+)') { $tid = $matches[1] }
  elseif ($cl -match '-b\\s+(\\d+)') { $tid = $matches[1] }
  if ($tid) { "{0}\`t{1}\`t{2}" -f $w.Hwnd, $tid, $w.Title }
}`);
  return String(out).split('\n').filter(Boolean).map(l => {
    const [hwnd, tracker, ...title] = l.replace(/\r$/, '').split('\t');
    return { hwnd, tracker, title: title.join('\t') };
  });
}

/** Tile every visible Roblox window into a grid across the primary monitor. */
async function arrangeWindows() {
  const out = await ps(`
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return 0 }
$wins = @([RamWin]::List([int[]]$procs.Id) | ForEach-Object { $_.Hwnd })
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
  [void][RamWin]::ShowWindow([IntPtr][Int64]$wins[$i], 9)
  [void][RamWin]::MoveWindow([IntPtr][Int64]$wins[$i], [int]$x, [int]$y, [int]$cw, [int]$ch, $true)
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
if (-not [System.Threading.Mutex]::TryOpenExisting('ROBLOX_singletonMutex', [ref]$m)) { 'FREE'; return }
$got = $false
try { $got = $m.WaitOne(0) } catch { $got = $true }
if ($got) { $m.ReleaseMutex() }
$m.Dispose() # the helper stays open: an open handle would keep the lock's name taken
if ($got) { 'FREE' } else { 'HELD' }`);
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
  launchHitDeadCopy,
};
