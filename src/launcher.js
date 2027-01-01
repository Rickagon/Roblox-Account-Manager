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
  for (const [pid, g] of adopted) if (g.tracker === String(browserTrackerId) && !pids.includes(pid) && await isStill(pid, g)) pids.push(pid);
  if (!pids.length) return 0;
  const killed = await killProcesses(pids);
  // Roblox's note points at this one, so it has to leave by itself.
  for (const pid of pids.filter(p => !killed.includes(p) && isAlive(p))) await closeNicely(pid);
  await new Promise(r => setTimeout(r, 750)); // let Roblox drop the session
  return pids.filter(p => !isAlive(p)).length;
}

/** Closes a game the way clicking the X twice does (the first click makes it ask "are you sure?"). */
async function closeNicely(pid) {
  for (let i = 0; i < 20 && isAlive(pid); i++) {
    if (i === 0 || i === 4) await ps(`[RamWin]::AskToClose(${Number(pid)})`).catch(() => {});
    await new Promise(r => setTimeout(r, 500));
  }
  if (!isAlive(pid)) return;
  // It won't. Once the note points at a fresh copy, closing it by force is safe.
  const exe = (await snapshotRoblox().catch(() => null))?.procs.find(p => p.pid === pid)?.exe;
  if (exe && await startFreshCopy(exe)) await killProcesses([pid]);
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

/** Roblox processes that are a game or about to be one (not idle background copies). */
async function countGames() {
  return (await snapshotRoblox()).procs.filter(p => !p.tray).length;
}

/**
 * One look at everything Roblox is running:
 * { updating, procs: [{ pid, hasWindow, authBox, tray, copy, exe, startMs }], notes }.
 * "copy" = started as `--launch-to-tray`: Roblox 0.751+ starts a background copy
 * of itself when a client quits. "tray" = a copy without a window.
 * notes: exe -> { pid, ok } or 'unreadable', see launchNote. Rejects if the look fails.
 */
async function snapshotRoblox() {
  const out = await ps(`
$upd = @(Get-Process RobloxPlayerInstaller -ErrorAction SilentlyContinue).Count
"U|$upd"
$procs = @(Get-Process RobloxPlayerBeta -ErrorAction SilentlyContinue)
if (-not $procs.Count) { return }
$vis = @{}; $bad = @{}; $notes = @{}
foreach ($w in [RamWin]::List([int[]]$procs.Id)) {
  $vis[[int]$w.Pid] = $true
  if ($w.Title -match 'Authentication Failed') { $bad[[int]$w.Pid] = $true }
}
$cmd = Get-RobloxCommand $procs
foreach ($p in $procs) {
  $cl = [string]$cmd[[int]$p.Id]; $exe = ''
  if ($cl -match '^\\s*"([^"]+)"' -or $cl -match '^\\s*(\\S+)') { $exe = $matches[1] }
  if ($exe) { $notes[$exe] = $true }
  $ms = 0; try { $ms = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch { }
  "P|{0}|{1}|{2}|{3}|{4}|{5}" -f $p.Id, [int]$vis.ContainsKey([int]$p.Id), [int]$bad.ContainsKey([int]$p.Id), [int]($cl -match '--launch-to-tray'), $ms, $exe
}
foreach ($exe in $notes.Keys) { "N|{0}|{1}" -f $exe, [RamWin]::Note($exe) }`);
  const snap = { updating: false, procs: [], notes: {} };
  for (const line of out.split('\n')) {
    const f = line.trim().split('|');
    if (f[0] === 'U') snap.updating = Number(f[1]) > 0;
    if (f[0] === 'P') snap.procs.push({ pid: Number(f[1]), hasWindow: f[2] === '1', authBox: f[3] === '1', tray: f[4] === '1' && f[2] !== '1', copy: f[4] === '1', exe: f[6] || '', startMs: Number(f[5]) || 0 });
    if (f[0] === 'N' && f[2] === 'unreadable') snap.notes[f[1]] = 'unreadable';
    else if (f[0] === 'N' && f[2] !== 'none') { const [pid, ok] = f[2].split(' ').map(Number); if (pid) snap.notes[f[1]] = { pid, ok: ok === 1 }; }
  }
  return snap;
}

// ---- Roblox's note ----
// Roblox keeps a note of which of its processes hears about the next launch: an
// open game, or the background copy it starts when you close one. Every open
// Roblox keeps that note alive. If the process it names is killed while another
// game is open, every new launch crashes (SingleInstanceGuard, "Invalid window
// handle") until all of Roblox is closed. So it is never killed; a launch that
// goes to a waiting background copy simply opens in there.

/** Is killing this process going to leave the note pointing at nothing? */
function isNoted(snap, pid, leaving = [pid]) {
  const p = snap.procs.find(x => x.pid === pid);
  if (!p || !snap.procs.some(x => !leaving.includes(x.pid) && (x.exe === p.exe || !x.exe || !p.exe))) return false;
  return Object.values(snap.notes || {}).some(n => n === 'unreadable' || n.pid === pid) || !p.exe;
}

/**
 * What the next launch runs into: 'ok', 'dead' (the note names a process that's
 * gone, the launch would crash) or 'used' (it names a leftover whose game is closed).
 */
function launchNote(snap, exe, gameClosed = () => false) {
  const n = (snap.notes || {})[exe];
  if (!n || n === 'unreadable') return 'ok'; // nothing to go wrong, or we can't tell
  const p = snap.procs.find(x => x.pid === n.pid);
  if (!p || !n.ok) return 'dead';
  return !p.hasWindow && gameClosed(p.pid) ? 'used' : 'ok';
}

/** The running Roblox the next launch belongs to ('' = none of it is running, or unclear). */
async function launchExe(snap) {
  const running = [...new Set(snap.procs.map(p => p.exe).filter(Boolean))];
  const { exe } = await getPlayerHandler().catch(() => ({ exe: '' }));
  if (/RobloxPlayerBeta\.exe$/i.test(exe)) return running.find(r => r.toLowerCase() === exe.toLowerCase()) || '';
  return running.length === 1 ? running[0] : '';
}

/**
 * Starts a fresh background copy, the same way Roblox does, and waits until the
 * note names it. Returns its pid, or 0 if that didn't work.
 */
async function startFreshCopy(exe, patience = 20000) {
  const startedAt = Date.now();
  const child = spawn(exe, ['--launch-to-tray'], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: true });
  if (!await new Promise(r => { child.once('spawn', () => r(true)); child.once('error', () => r(false)); })) return 0;
  child.unref();
  while (Date.now() - startedAt < patience) {
    await new Promise(r => setTimeout(r, 400));
    const snap = await snapshotRoblox().catch(() => null);
    if (!snap) continue;
    const fresh = snap.procs.filter(p => p.tray && p.startMs >= startedAt - 1000);
    const n = snap.notes[exe];
    if (n && n.ok && fresh.some(p => p.pid === n.pid)) return n.pid;
    if (!fresh.length && Date.now() - startedAt > 3000) break; // it quit again
  }
  await killProcesses([child.pid]);
  return 0;
}

// Games that opened inside a background copy. Their command line doesn't say
// which account they are, so remember it (also across a restart of the app).
const adopted = new Map(); // pid -> { tracker, startMs }
let adoptedFile = '';
function rememberGamesIn(file) {
  adoptedFile = file;
  try { for (const [pid, g] of JSON.parse(fs.readFileSync(file, 'utf8'))) adopted.set(Number(pid), g); } catch { /* none yet */ }
}
function adoptGame(pid, startMs, tracker) {
  for (const p of [...adopted.keys()]) if (!isAlive(p)) adopted.delete(p);
  adopted.set(Number(pid), { tracker: String(tracker), startMs });
  if (adoptedFile) try { fs.writeFileSync(adoptedFile, JSON.stringify([...adopted])); } catch { /* only for after a restart */ }
}
/** Windows reuses process ids: is this still the same process? */
async function isStill(pid, g) {
  return isAlive(pid) && !!(await snapshotRoblox().catch(() => null))?.procs.some(p => p.pid === pid && Math.abs(p.startMs - g.startMs) < 2000);
}

/** The session log of the background copy started at this time, or ''. */
function copyLog(startMs, dir) {
  let best = '', bestGap = Infinity;
  for (const name of fs.readdirSync(dir)) {
    const m = name.match(/_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z_Player_/);
    if (!m || /CrashHandler/.test(name)) continue;
    const gap = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - startMs;
    if (gap < -2000 || gap > 15000 || Math.abs(gap) >= bestGap) continue;
    if (!readPart(path.join(dir, name)).includes('AppState/TrayMode')) continue;
    best = path.join(dir, name); bestGap = Math.abs(gap);
  }
  return best;
}
/** The first 256 KB of a log, and with `tail` the last 2 MB too. */
function readPart(file, tail = false) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (from, len) => { const b = Buffer.alloc(len); return b.toString('utf8', 0, fs.readSync(fd, b, 0, len, from)); };
    const head = read(0, Math.min(size, 256 * 1024));
    return tail && size > 256 * 1024 ? head + read(Math.max(256 * 1024, size - 2 * 1024 * 1024), Math.min(size - 256 * 1024, 2 * 1024 * 1024)) : head;
  } finally { fs.closeSync(fd); }
}

/** The user id a background copy's game was joined with, from Roblox's own log ('' = not yet). */
function joinedAs(startMs, dir = path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'logs')) {
  try { return [...readPart(copyLog(startMs, dir), true).matchAll(/game_join_loadtime:.*?\buserid:(\d+)/g)].pop()?.[1] || ''; } catch { return ''; }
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
    const file = copyLog(startMs, dir);
    return !!file && /web launch, websiteBTId|User open main window|Joining game/.test(readPart(file, true));
  } catch { return false; } // no logs -> treat as idle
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
 * { closed, updating, procs, notes, copies }.
 * Only when nothing else of Roblox runs (see "Roblox's note"); `copies` are the
 * ones left for that reason. Clients showing an "Authentication Failed" box are
 * left open (procs[].authBox) so you can read it.
 */
async function cleanupRobloxLeftovers(gameClosed) {
  const snap = await snapshotRoblox();
  const idle = idleTrays(snap.procs, trayTookLaunch, gameClosed);
  if (idle.length < snap.procs.length) return { closed: 0, ...snap, copies: idle };
  for (const p of idle) { try { process.kill(p.pid); } catch { /* already gone */ } }
  for (let i = 0; i < 20 && idle.some(p => isAlive(p.pid)); i++) await new Promise(r => setTimeout(r, 50));
  return { closed: idle.length, updating: snap.updating, procs: [], notes: {}, copies: [] };
}

/**
 * Force-closes these Roblox processes, except one Roblox's note points at while
 * others are open. Returns the pids it did close; never throws.
 */
async function killProcesses(pids) {
  const want = (pids || []).map(Number).filter(Boolean);
  if (!want.length) return [];
  const snap = await snapshotRoblox().catch(() => null);
  if (!snap) return [];
  const kill = want.filter(pid => snap.procs.some(p => p.pid === pid) && !isNoted(snap, pid, want));
  for (const pid of kill) { try { process.kill(pid); } catch { /* already gone */ } }
  return kill;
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
 * launch in the same second can't be mislabelled as each other. Games inside a
 * background copy don't have it there; those were noted when they opened (adoptGame).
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
  $ms = 0; try { $ms = ([DateTimeOffset]($procs | Where-Object { $_.Id -eq $w.Pid }).StartTime).ToUnixTimeMilliseconds() } catch { }
  "{0}\`t{1}\`t{2}\`t{3}\`t{4}" -f $w.Hwnd, $tid, $w.Pid, $ms, $w.Title
}`);
  return String(out).split('\n').filter(Boolean).map(l => {
    const [hwnd, tracker, pid, startMs, ...title] = l.replace(/\r$/, '').split('\t');
    const g = adopted.get(Number(pid));
    return { hwnd, tracker: tracker || (g && Math.abs(g.startMs - startMs) < 2000 ? g.tracker : ''), title: title.join('\t') };
  }).filter(w => w.tracker);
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
  countGames,
  isNoted,
  launchNote,
  launchExe,
  startFreshCopy,
  rememberGamesIn,
  adoptGame,
  joinedAs,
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
