const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Tray, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const { Vault } = require('./src/vault');
const { RobloxClient } = require('./src/roblox');
const { readRamFile } = require('./src/ramImport');
const browser = require('./src/browser');
const launcher = require('./src/launcher');
const updater = require('./src/updater');
const { CHECK, parseModeration, describe, activeText } = require('./src/moderation');

// Keep data OUT of AppData: sandboxed launchers (MSIX-packaged apps) silently
// redirect AppData writes into their own container, which made different
// launches see different account files. A home-folder path is never redirected.
const LEGACY_DIR = path.join(app.getPath('appData'), 'roblox-account-manager-v2');
const SHARED_DIR = path.join(require('os').homedir(), '.roblox-account-manager-v2');
fs.mkdirSync(SHARED_DIR, { recursive: true });
if (!fs.existsSync(path.join(SHARED_DIR, 'accounts.dat'))) {
  // One-time migration from the old AppData location.
  for (const f of ['accounts.dat', 'accounts.dat.bak', 'settings.json', 'recent-games.json']) {
    try { if (fs.existsSync(path.join(LEGACY_DIR, f))) fs.copyFileSync(path.join(LEGACY_DIR, f), path.join(SHARED_DIR, f)); } catch { /* ignore */ }
  }
}
app.setPath('userData', SHARED_DIR);

const DATA_DIR = app.getPath('userData');
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const RECENT_FILE = path.join(DATA_DIR, 'recent-games.json');
const LAUNCH_ERRORS_FILE = path.join(DATA_DIR, 'launch-errors.txt');
const OPEN_GAMES_FILE = path.join(DATA_DIR, 'open-games.json');
const UPDATE_RESULT_FILE = path.join(DATA_DIR, 'update-result.json');
const DEFAULT_RAM_DIR = path.join(app.getPath('downloads'), 'Roblox.Account.Manager.3.6.1', 'Roblox Account Manager');

const DEFAULT_SETTINGS = {
  multiRoblox: true,
  closeLastOnLaunch: true,
  killClosedClients: true,
  labelWindows: true,
  joinDelaySec: 8,
  shuffleJobId: false,
  showPresence: true,
  presenceIntervalSec: 5,
  keepAliveHours: 12,
  maxRecentGames: 30,
  savedPlaceId: '',
  savedJobId: '',
  savedFollowUser: '',
  agingAlert: true,
  maxActiveClients: 20,
  runOnStartup: false,
  startMinimized: false,
  pinnedSites: [],
  theme: 'dark',
  autoKeepAlive: true,
  autoKeepAliveDays: 14,
  lastActiveAt: null,
};

const KEEPALIVE_MODE = process.argv.includes('--keepalive');
// Launched hidden at Windows startup (see syncLoginItem): grab the Multi-Roblox
// lock silently in the background without popping a window in the user's face.
const STARTED_HIDDEN = process.argv.includes('--hidden');
const TASK_NAME = 'RobloxAccountManagerV2 KeepAlive';

let win;
let tray = null;
let isQuitting = false;
let vault;
let settings = { ...DEFAULT_SETTINGS };
let recentGames = [];
const clients = new Map(); // account id -> RobloxClient
let presenceTimer;
let keepAliveTimer;
let moderationTimer;
let joinInProgress = false; // a launch batch is running
let joinCancel = false;     // request to stop the launch queue

// ---------- persistence helpers ----------

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  // Write aside, then swap in: a crash mid-write can't wipe your settings.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
function saveSettings() { writeJson(SETTINGS_FILE, settings); }
function saveRecent() { writeJson(RECENT_FILE, recentGames); }

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** What the renderer is allowed to see. Cookies and passwords never leave the main process unless copied. */
function publicAccount(a) {
  return {
    id: a.id,
    userId: a.userId,
    username: a.username,
    displayName: a.displayName,
    alias: a.alias,
    description: a.description,
    group: a.group,
    valid: a.valid,
    hasPassword: !!a.password,
    lastUse: a.lastUse,
    addedAt: a.addedAt,
    cookieUpdatedAt: a.cookieUpdatedAt,
    avatarUrl: a.avatarUrl || '',
    infraction: describe(a.moderation),
  };
}
function pushAccounts() {
  send('accounts', vault.accounts.map(publicAccount));
}

function log(msg, level = 'info') {
  send('log', { msg, level, at: Date.now() });
  (level === 'error' ? console.error : console.log)(msg);
}

// Ask the renderer for a 2-step verification code (one clean prompt, like the
// rest of the UI) and wait for the answer. Resolves null if cancelled/timed out.
const pending2fa = new Map();
function ask2fa(username) {
  return new Promise(resolve => {
    const reqId = require('crypto').randomUUID();
    pending2fa.set(reqId, resolve);
    send('ask2fa', { reqId, username });
    setTimeout(() => { const r = pending2fa.get(reqId); if (r) { pending2fa.delete(reqId); r(null); } }, 180000);
  });
}

// ---------- Roblox clients with cookie rotation ----------

function clientFor(acc) {
  let c = clients.get(acc.id);
  if (!c || c.cookie !== acc.cookie) {
    c = new RobloxClient(acc.cookie, newCookie => {
      vault.update(acc.id, { cookie: newCookie, cookieUpdatedAt: new Date().toISOString(), valid: true });
      log(`Saved refreshed cookie for ${acc.username}`);
    });
    clients.set(acc.id, c);
  }
  return c;
}

// The account used for general lookups. Roblox refuses those from a warned or
// banned account, so it must not be one of them.
function lookupAccount() {
  return vault.accounts.find(a => a.valid && !a.moderation?.active);
}

function anyValidClient() {
  const acc = lookupAccount();
  return acc ? clientFor(acc) : new RobloxClient('');
}

async function checkAccount(acc, quiet = false) {
  try {
    const user = await clientFor(acc).getAuthenticatedUser();
    const wasInvalid = acc.valid === false;
    vault.update(acc.id, {
      valid: true,
      userId: user.id,
      username: user.name,
      displayName: user.displayName,
      lastChecked: new Date().toISOString(),
    });
    if (wasInvalid) log(`${acc.username}: back online`); // recovered (e.g. after unlocking)
    if (!quiet) await checkModeration(acc).catch(() => false);
    return true;
  } catch (e) {
    if (e.status === 401) {
      vault.update(acc.id, { valid: false, lastChecked: new Date().toISOString() });
      if (!quiet) log(`${acc.username}: session expired, log in again to fix it`, 'error');
      return false;
    }
    // The login works, but Roblox blocks the account: find out what it got.
    if (isModeratedError(e) && (await checkModeration(acc).catch(() => false)) && acc.moderation?.active) {
      vault.update(acc.id, { valid: true, lastChecked: new Date().toISOString() });
      if (!quiet) log(`${acc.username}: ${activeText(acc.moderation)}`, 'error');
      return true;
    }
    if (!quiet) log(`${acc.username}: check failed (${e.message})`, 'error');
    return null;
  }
}

const isModeratedError = e => e.status === 403 && /moderated/i.test(e.message);

// ---------- warnings and bans ----------

const moderationTried = new Map(); // account id -> time of the last attempt

/** Reads the warnings, bans and strikes of an account. False if that didn't work. */
async function checkModeration(acc) {
  moderationTried.set(acc.id, Date.now());
  let raw;
  try { raw = await clientFor(acc).getModeration(acc.userId); }
  catch (e) {
    if (e.status === 429) throw e; // asked too much: the caller decides
    return false;
  }
  const before = acc.moderation;
  const now = parseModeration(raw, before);
  vault.update(acc.id, { moderation: now });
  // Speak up about something new, not about what was already there.
  if (now.active && now.active.since + now.active.title !== (before?.active?.since || '') + (before?.active?.title || '')) {
    log(`${acc.username} got a Roblox ${activeText(now)}`, 'error');
  } else if (before && before.strikesKnown !== false && now.past.length > before.past.length) {
    log(`${acc.username} got a new Roblox strike${now.past[0].rule ? `: ${now.past[0].rule}` : ''}`, 'error');
  }
  return true;
}

// Keeps the warning/ban info fresh in the background, one account at a time.
let moderationBusy = false;
async function refreshModeration() {
  if (moderationBusy) return;
  moderationBusy = true;
  try {
    const age = t => Date.now() - (t || 0);
    const due = vault.accounts.filter(a => {
      if (!a.cookie || age(moderationTried.get(a.id)) < 30 * 60000) return false;
      const m = a.moderation;
      if (m?.check !== CHECK) return true; // never checked, or by a version that looked at less
      // Running warnings and bans every half hour, the rest every 2 hours.
      return age(Date.parse(m.checkedAt || 0)) > (m.active || !m.strikesKnown ? 30 * 60000 : 2 * 3600000);
    });
    for (const acc of due) {
      const was = JSON.stringify(describe(acc.moderation));
      if (await checkModeration(acc) && JSON.stringify(describe(acc.moderation)) !== was) pushAccounts();
      await new Promise(r => setTimeout(r, 700));
    }
  } catch { /* rate limited: the next round continues */ } finally { moderationBusy = false; }
}

// Quietly re-check accounts currently marked invalid, so one that recovered
// (e.g. you unlocked it on roblox.com) flips back to valid on its own instead
// of being stuck red until a manual "Check sessions".
async function recheckInvalid() {
  const invalid = vault.accounts.filter(a => a.cookie && a.valid === false).slice(0, 10);
  let changed = false;
  for (const acc of invalid) {
    if ((await checkAccount(acc, true)) === true) changed = true;
    await new Promise(r => setTimeout(r, 800));
  }
  if (changed) { pushAccounts(); pollPresence(); }
}

async function refreshAvatars() {
  try {
    const ids = vault.accounts.filter(a => a.userId).map(a => a.userId);
    const urls = await anyValidClient().getAvatarHeadshots(ids);
    for (const a of vault.accounts) if (urls[a.userId]) a.avatarUrl = urls[a.userId];
    vault.save();
    pushAccounts();
  } catch (e) {
    log(`Could not load avatars: ${e.message}`, 'error');
  }
}

/** Touch each account's session so Roblox can hand us rotated cookies before old ones are retired. */
async function keepAlive(force = false, onProgress) {
  const cutoff = Date.now() - settings.keepAliveHours * 3600 * 1000;
  const due = vault.accounts.filter(a => force || !a.lastChecked || Date.parse(a.lastChecked) < cutoff);
  for (let i = 0; i < due.length; i++) {
    if (onProgress) onProgress(i, due.length, due[i].username);
    await checkAccount(due[i]);
    pushAccounts();
    await new Promise(r => setTimeout(r, 1500));
  }
  markActive();
  return due.length;
}

function markActive() {
  settings.lastActiveAt = new Date().toISOString();
  saveSettings();
}

// ---------- scheduled keep-alive ----------
// A per-user Windows scheduled task starts the app with --keepalive daily and
// at logon. In that mode it quits silently unless the app has gone unused for
// autoKeepAliveDays, in which case it shows a small progress window.

function psRun(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise(resolve => {
    require('child_process').execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true },
      (err, _out, stderr) => resolve(err ? (stderr || err.message).trim() : ''));
  });
}

async function syncScheduledTask() {
  if (!settings.autoKeepAlive) {
    await psRun(`Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue`);
    return;
  }
  const exe = process.execPath.replace(/'/g, "''");
  const args = (app.isPackaged ? '--keepalive' : `"${app.getAppPath()}" --keepalive`).replace(/'/g, "''");
  const err = await psRun(`
$a = New-ScheduledTaskAction -Execute '${exe}' -Argument '${args}'
$t = @((New-ScheduledTaskTrigger -Daily -At 12:00pm), (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME))
$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $a -Trigger $t -Settings $s -Description 'Keeps saved Roblox sessions from expiring when the account manager has not been opened for a while.' -Force | Out-Null
`);
  if (err) log(`Could not set up automatic keep-alive: ${err}`, 'error');
}

function syncLoginItem() {
  try {
    // Start hidden at login so the app can grab the Multi-Roblox lock in the
    // background before any Roblox opens, without flashing a window.
    const args = app.isPackaged ? [] : [app.getAppPath()];
    if (settings.startMinimized) args.push('--hidden');
    app.setLoginItemSettings({ openAtLogin: !!settings.runOnStartup, path: process.execPath, args });
  } catch (e) {
    log(`Could not change the startup setting: ${e.message}`, 'error');
  }
}

function keepAliveDue() {
  const last = Date.parse(settings.lastActiveAt || 0) || 0;
  return Date.now() - last >= settings.autoKeepAliveDays * 24 * 3600 * 1000;
}

async function runKeepAliveMode() {
  const leave = () => {
    if (openAfterKeepAlive) app.relaunch({ args: [...(app.isPackaged ? [] : [app.getAppPath()]), ...openAfterKeepAlive] });
    app.quit();
  };
  if (!keepAliveDue() || !vault.accounts.length) return leave();

  win = new BrowserWindow({
    width: 420,
    height: 170,
    resizable: false,
    maximizable: false,
    backgroundColor: '#0f1115',
    title: 'Roblox Account Manager',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  await win.loadFile(path.join(__dirname, 'renderer', 'keepalive.html'));

  await keepAlive(true, (i, total, name) => send('keepalive', { i, total, name }));
  const dead = vault.accounts.filter(a => !a.valid).length;
  vault.saveNow();
  send('keepalive', { done: true, total: vault.accounts.length, dead });
  setTimeout(leave, openAfterKeepAlive ? 0 : dead ? 15000 : 4000);
}

let presenceBusy = false;
async function pollPresence() {
  if (!settings.showPresence || presenceBusy) return;
  const ids = vault.accounts.filter(a => a.userId && a.valid).map(a => a.userId);
  if (!ids.length) return;
  presenceBusy = true;
  const asker = lookupAccount();
  if (!asker) { presenceBusy = false; return; }
  try {
    const out = {};
    for (let i = 0; i < ids.length; i += 50) {
      const list = await clientFor(asker).getPresence(ids.slice(i, i + 50));
      for (const p of list) out[p.userId] = p;
    }
    send('presence', out);
  } catch (e) {
    console.error('presence', e.message);
    // The account we asked with is logged out or banned: flag it, so the next poll uses
    // another one instead of the status dots staying dead for everybody.
    if (e.status === 401 || isModeratedError(e)) {
      await checkAccount(asker).catch(() => null);
      pushAccounts();
    }
  } finally { presenceBusy = false; }
}

// "Authentication Failed" boxes: leave the box up so you can read it, then as
// soon as you click OK, kill that client so it can't linger in the background
// (Roblox otherwise takes ~10s to quit and then respawns itself in the tray).
const authBoxPids = new Set();
let authWatchTimer = null;
let authWatchUntil = 0;
function noteAuthBoxes(pids) {
  let fresh = 0;
  for (const pid of pids || []) if (!authBoxPids.has(pid)) { authBoxPids.add(pid); fresh++; }
  if (fresh) {
    log(`Roblox refused the login (Authentication Failed 403). This comes from Roblox, not the app. Click OK on the box and that client is closed.`, 'error');
    startAuthWatch(0);
  }
}
function startAuthWatch(ms) {
  authWatchUntil = Math.max(authWatchUntil, Date.now() + ms);
  if (authWatchTimer) return;
  let busy = false;
  authWatchTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await launcher.cleanupRobloxLeftovers();
      const boxes = r.procs.filter(p => p.authBox).map(p => p.pid);
      const showing = new Set(boxes);
      noteAuthBoxes(boxes);
      const closedBox = [...authBoxPids].filter(pid => !showing.has(pid)); // OK was clicked
      if (closedBox.length) {
        const killed = await launcher.killProcesses(closedBox);
        for (const pid of closedBox) {
          authBoxPids.delete(pid);
          if (killed.includes(pid)) seenWithWindow.delete(String(pid));
          else { seenWithWindow.add(String(pid)); windowlessSince.set(String(pid), Date.now()); } // can't go yet: the timer below keeps trying
        }
      }
      if (!authBoxPids.size && Date.now() > authWatchUntil) { clearInterval(authWatchTimer); authWatchTimer = null; }
    } catch { /* transient */ } finally { busy = false; }
  }, 1500);
}

let zombieTimer;
let recheckTimer;
const seenWithWindow = new Set();   // pids that have had a game window at some point
const windowlessSince = new Map();  // pid -> when it went windowless after having a window
const noWindowSince = new Map();    // pid -> first seen with NO window ever (stuck background instance)
function restartTimers() {
  clearInterval(presenceTimer);
  clearInterval(keepAliveTimer);
  clearInterval(zombieTimer);
  clearInterval(recheckTimer);
  clearInterval(moderationTimer);
  moderationTimer = setInterval(refreshModeration, 10 * 60000);
  recheckTimer = setInterval(recheckInvalid, 150000); // heal recovered accounts every ~2.5 min
  presenceTimer = setInterval(pollPresence, Math.max(3, settings.presenceIntervalSec) * 1000);
  keepAliveTimer = setInterval(() => keepAlive(false), 60 * 60 * 1000);
  // Clean up two kinds of leftover clients: ones that had a game window and
  // then lost it (you closed them) but whose process kept running (20s grace),
  // and stuck background instances that never opened a window at all (2.5 min
  // grace, so normal loading is never touched). In-game clients are left alone.
  if (settings.killClosedClients !== false) {
    let busy = false;
    zombieTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        // Roblox's own background copy is closed once no game is open anymore (why
        // not sooner: see cleanupRobloxLeftovers). "Authentication Failed" boxes are
        // handed to the auth watcher.
        const left = await launcher.cleanupRobloxLeftovers();
        noteAuthBoxes(left.procs.filter(p => p.authBox).map(p => p.pid));
        if (left.closed) log(`Closed ${left.closed} Roblox background tray process${left.closed > 1 ? 'es' : ''}`);
        const procs = left.procs.map(p => ({ pid: String(p.pid), hasWindow: p.hasWindow, idle: left.copies.includes(p) }));
        const alive = new Set(procs.map(p => p.pid));
        for (const pid of [...seenWithWindow]) if (!alive.has(pid)) seenWithWindow.delete(pid);
        for (const pid of [...windowlessSince.keys()]) if (!alive.has(pid)) windowlessSince.delete(pid);
        for (const pid of [...noWindowSince.keys()]) if (!alive.has(pid)) noWindowSince.delete(pid);
        const now = Date.now();
        const kill = [];
        for (const p of procs) {
          if (p.hasWindow) { seenWithWindow.add(p.pid); windowlessSince.delete(p.pid); noWindowSince.delete(p.pid); continue; }
          if (seenWithWindow.has(p.pid)) {
            // Had a game window, now gone (X'd out) but the process lingered.
            if (!windowlessSince.has(p.pid)) windowlessSince.set(p.pid, now);
            else if (now - windowlessSince.get(p.pid) >= 20000) kill.push(p.pid); // window gone 20s+
          } else {
            // Never opened a window. Give it time to load; if it never shows one,
            // it's a stuck background instance eating resources -> close it.
            // A background copy is only kept while Roblox needs it for the next launch.
            if (!noWindowSince.has(p.pid)) noWindowSince.set(p.pid, now);
            else if (now - noWindowSince.get(p.pid) >= (p.idle ? 30000 : 150000)) kill.push(p.pid);
          }
        }
        const can = kill.filter(pid => !launcher.isNoted(left, Number(pid), kill.map(Number)));
        if (can.length) {
          const closed = (await launcher.killProcesses(can)).map(String);
          closed.forEach(pid => { seenWithWindow.delete(pid); windowlessSince.delete(pid); noWindowSince.delete(pid); });
          if (closed.length) log(`Closed ${closed.length} leftover Roblox client${closed.length > 1 ? 's' : ''} that didn't exit`);
        }
      } catch { /* transient */ } finally { busy = false; }
    }, 10000);
  }
}

// ---------- joining games ----------

const JOB_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Works out where to join from the Place ID and Job ID fields.
 * The Job ID field is the priority: it holds private/share links or a server ID.
 *   - Job field with a private/share link  -> that private server (place taken from the link)
 *   - Job field with a plain server GUID    -> that exact server (needs a Place ID)
 *   - Job field empty, Place ID present     -> a random public server
 *   - Both empty                            -> nothing
 * Returns { placeId, jobId, linkCode, shareCode } or null when there's nothing to join.
 */
function parseTarget(placeInput, jobInput) {
  const place = String(placeInput || '').trim();
  const job = String(jobInput || '').trim();
  const t = { placeId: 0, jobId: '', linkCode: '', shareCode: '' };

  const placeIdIn = s => s.match(/games\/(\d+)/i)?.[1] || (/^\d+$/.test(s) ? s : '');
  if (placeIdIn(place)) t.placeId = Number(placeIdIn(place));

  // The Job ID field: link, share code, or a server GUID.
  const share = job.match(/share\?[^ ]*\bcode=([\w-]+)/i) || job.match(/[?&]code=([\w-]+)/i);
  const link = job.match(/privateServerLinkCode=([\w-]+)/i);
  if (share) t.shareCode = share[1];
  else if (link) t.linkCode = link[1];
  else if (JOB_GUID.test(job)) t.jobId = job;
  else if (job) throw new Error('The Job ID box needs a server ID or a private/VIP server link');

  const jobPlace = job.match(/games\/(\d+)/i)?.[1];
  if (jobPlace) t.placeId = Number(jobPlace); // a link in the Job box carries its own place

  if (!t.placeId && !t.linkCode && !t.shareCode) return null;
  return t;
}

async function pickRandomServer(client, placeId) {
  let cursor = '';
  const servers = [];
  for (let page = 0; page < 3; page++) {
    const d = await client.getServers(placeId, cursor);
    servers.push(...(d?.data ?? []).filter(s => s.playing < s.maxPlayers));
    cursor = d?.nextPageCursor;
    if (!cursor) break;
  }
  if (!servers.length) return '';
  return servers[Math.floor(Math.random() * servers.length)].id;
}

async function addRecentGame(placeId) {
  if (!placeId) return;
  let entry = recentGames.find(g => g.placeId === placeId);
  if (!entry) {
    entry = { placeId, name: `Place ${placeId}`, iconUrl: '' };
    try {
      const d = await anyValidClient().getPlaceDetails(placeId);
      if (d?.name) entry.name = d.name;
      entry.iconUrl = (await anyValidClient().getPlaceIcon(placeId)) || '';
    } catch { /* keep placeholder name */ }
  }
  recentGames = [entry, ...recentGames.filter(g => g.placeId !== placeId)].slice(0, settings.maxRecentGames);
  saveRecent();
  send('recent', recentGames);
}

// Did the launch really produce a client? 'open' | 'gone' (nothing came up, or it
// died before showing a window) | 'stuck' (see stuckError) | 'stopped' (you pressed Stop).
// untilWindow: keep watching until its window is there, not just the process.
// before: what was running at launch, pid -> { hasWindow, tray }.
// A background copy of Roblox can open the game instead of the client we started;
// onCopy gets that copy, because nothing else says which account it is.
// hitDeadCopy: did Roblox's own log say this launch went to a background copy that's gone?
async function waitForClient(before, { untilWindow = false, patience = 12000, snapshot = launcher.snapshotRoblox, tick = 700, hitDeadCopy = () => false, onCopy = () => {}, tookLaunch = launcher.trayTookLaunch } = {}) {
  if ([...before.values()].some(p => p.tray)) patience = Math.max(patience, 30000);
  let deadline = Date.now() + patience;
  const hardStop = Date.now() + 240000;
  let seen = false;
  let looked = false;
  let saidUpdating = false;
  let copies = [];
  let running = false;
  while (Date.now() < Math.min(deadline, hardStop)) {
    if (joinCancel) return 'stopped';
    await new Promise(r => setTimeout(r, tick));
    const snap = await snapshot().catch(() => null);
    if (!snap) continue;
    looked = true;
    if (snap.updating) {
      // Roblox is installing an update first; it opens the game when that's done.
      if (!saidUpdating) { log('Roblox is updating itself, the game opens after that'); saidUpdating = true; }
      deadline = Date.now() + patience;
      continue;
    }
    copies = snap.procs.filter(p => p.tray);
    const taken = snap.procs.find(p => p.copy && p.hasWindow && !before.get(p.pid)?.hasWindow);
    if (taken) { onCopy(taken); return 'open'; }
    // Ignore the first moment of a new process: when a background copy takes over
    // the game, the process we started exits again after a few seconds.
    const mine = snap.procs.filter(p => !before.has(p.pid) && !p.copy && (p.hasWindow || Date.now() - p.startMs >= 1500));
    running = mine.length > 0;
    if (mine.some(p => p.hasWindow)) return 'open';
    if (hitDeadCopy()) return 'stuck';
    // With a copy around, only a window tells who got the game. Two launches
    // at once into the same copy would lose one of them.
    if (mine.length && !untilWindow && !copies.length) return 'open';
    if (mine.length && !seen) { seen = true; deadline = Date.now() + 30000; } // running, still loading
    if (seen && !copies.length && !snap.procs.some(p => !before.has(p.pid))) return 'gone';
  }
  const late = copies.find(p => tookLaunch(p.startMs));
  if (late) { onCopy(late); return 'open'; }
  // Running but no window yet (slow PC), or we couldn't look at all: never call
  // that a failure, or the retry would open the game twice.
  return running || !looked ? 'open' : 'gone';
}

// Roblox's note points at a process that's gone (see "Roblox's note" in
// launcher.js) and a fresh copy didn't fix it. Then only closing every Roblox
// helps, so the window offers to do that.
function stuckError() {
  const err = new Error("Roblox can't open another game until every Roblox is closed.");
  err.stuck = true;
  return err;
}

let lastFixAt = 0; // when a fresh copy last got Roblox going again

/**
 * What's running right before a launch. Waits for games that are closing and for
 * the background copy Roblox then starts, and makes sure Roblox's note is good.
 * renew: it looked good but the launch failed, so get a fresh copy anyway.
 */
async function readyToLaunch(renew = false) {
  const closedFor = pid => Date.now() - (windowlessSince.get(String(pid)) ?? Infinity);
  const gameClosed = pid => closedFor(pid) >= 3000;
  for (let i = 0, fixed = false; ; i++) {
    const left = await launcher.cleanupRobloxLeftovers(gameClosed).catch(() => null);
    if (!left) return launcher.listRobloxProcesses().catch(() => []);
    if (joinCancel || !left.procs.length) return left.procs;
    const exe = await launcher.launchExe(left);
    const note = launcher.launchNote(left, exe, gameClosed);
    const bad = exe && !fixed && (renew || note !== 'ok');
    if (!renew) {
      const closing = left.procs.some(p => !p.hasWindow && !p.tray && seenWithWindow.has(String(p.pid)) && !(closedFor(p.pid) >= 10000));
      const starting = left.copies.some(p => Date.now() - p.startMs < 6000 && left.notes[p.exe]?.pid !== p.pid);
      if (i < 16 && (closing || starting || (note === 'dead' && i < 6))) { await new Promise(r => setTimeout(r, 500)); continue; }
    }
    if (!bad) {
      if (fixed && note !== 'ok') throw stuckError();
      return left.procs;
    }
    log('Getting Roblox ready for another game...');
    const pid = await launcher.startFreshCopy(exe);
    if (!pid) throw stuckError();
    lastFixAt = Date.now();
    fixed = true;
    renew = false;
    // The old ones aren't needed anymore.
    await launcher.killProcesses(left.procs.filter(p => left.copies.includes(p) || (!p.hasWindow && gameClosed(p.pid))).map(p => p.pid));
  }
}

/** A background copy opened this account's game: remember that, and check it's really this account. */
function followCopy(acc, copy) {
  launcher.adoptGame(copy.pid, copy.startMs, acc.browserTrackerId);
  let tries = 0;
  const timer = setInterval(() => {
    const id = launcher.joinedAs(copy.startMs);
    if (!id && ++tries < 30) return;
    clearInterval(timer);
    if (!id || id === String(acc.userId)) return;
    const real = vault.accounts.find(a => String(a.userId) === id);
    if (real) launcher.adoptGame(copy.pid, copy.startMs, real.browserTrackerId);
    log(`${acc.username}: Roblox opened this game as ${real ? real.username : 'another account'} instead. Close that window and join again.`, 'error');
  }, 2000);
}

// Keeps the details of failed launches in launch-errors.txt (on this PC only, no
// logins in it), so there is something to look at when Roblox just vanishes.
async function noteFailedLaunch(acc, { attempt, mode, direct, startedAt, before }) {
  try {
    const now = await launcher.snapshotRoblox().catch(() => null);
    const held = await launcher.isLockHeld().catch(() => 'unknown');
    const list = procs => procs.map(p => `${p.pid}${p.hasWindow ? ' window' : ' no window'}${p.copy ? ' background copy' : ''}`).join(', ') || 'none';
    const notes = Object.values(now?.notes || {}).map(n => (n.pid ? `${n.pid}${n.ok ? '' : ' (window gone)'}` : n)).join(', ') || 'nothing';
    const text = [
      `=== ${new Date().toLocaleString()}  v${app.getVersion()}  ${acc.username}  try ${attempt}, ${mode}, ${Math.round((Date.now() - startedAt) / 1000)}s in`,
      `lock: app says ${launcher.isMultiRobloxOwned() ? 'ours' : 'not ours'}, Windows says ${held === true ? 'held' : held === false ? 'FREE' : held}; ${direct ? 'Roblox itself' : 'other launcher'}`,
      `running before: ${list([...before.values()])}`,
      `running after: ${now ? list(now.procs) : 'could not look'}; Roblox's note names ${notes}`,
      ...launcher.robloxSessionNotes(startedAt), '', ''].join('\r\n');
    const old = await fs.promises.readFile(LAUNCH_ERRORS_FILE, 'utf8').catch(() => '');
    await fs.promises.writeFile(LAUNCH_ERRORS_FILE, (old + text).slice(-200000));
  } catch { /* only a note */ }
}

// The app can think it has the Multi-Roblox lock while it doesn't. Ask Windows,
// and take it again if it's gone.
async function recheckLock() {
  if (!settings.multiRoblox || !launcher.isMultiRobloxOwned()) return;
  if (await launcher.isLockHeld().catch(() => true)) return;
  launcher.disableMultiRoblox();
  await ensureMultiRoblox();
}

/**
 * What to show when a launch failed. Roblox words a dead login differently per
 * request ("User must be authenticated to use 'Server' links"), so ask it
 * directly whether the login still works and say that instead.
 */
async function joinErrorText(acc, e) {
  if (e.status === 403) {
    const known = await checkModeration(acc).catch(() => false);
    pushAccounts();
    return known && acc.moderation?.active ? `can't join. ${activeText(acc.moderation)}` : e.message;
  }
  if (e.status !== 401) return e.message;
  const alive = await checkAccount(acc, true); // marks it expired if it is
  pushAccounts();
  return alive === false ? 'login expired. Right-click the account and pick "Log in again", then join.' : e.message;
}

async function joinWith(acc, opts) {
  const client = clientFor(acc);

  // These don't depend on the launch target, so start them now and let them run
  // while we resolve the target below (overlaps a PowerShell call + a network
  // round-trip instead of paying for them one after another):
  //  - close this account's previous client (PowerShell)
  //  - fetch the one-time auth ticket (network)
  const closeP = settings.closeLastOnLaunch
    ? launcher.closeClientsFor(acc.browserTrackerId).catch(() => 0)
    : Promise.resolve(0);
  const ticketP = client.getAuthTicket();
  ticketP.catch(() => {}); // avoid an unhandled rejection while it runs ahead; re-thrown at the await

  const launch = { browserTrackerId: acc.browserTrackerId };

  if (opts.followUser) {
    const userId = /^\d+$/.test(opts.followUser) ? Number(opts.followUser) : await client.getUserIdByName(opts.followUser);
    Object.assign(launch, { mode: 'follow', userId });
  } else {
    const t = parseTarget(opts.placeId, opts.jobId);
    if (!t) throw new Error('Enter a Place ID, or a private/VIP server link in the Job ID box');

    if (t.shareCode) {
      const r = await client.resolveShareLink(t.shareCode);
      t.placeId = r.placeId;
      t.linkCode = r.linkCode;
    }
    if (!t.placeId) throw new Error('Could not work out the place for that link');

    if (t.linkCode) {
      const accessCode = await client.resolvePrivateServerLink(t.placeId, t.linkCode);
      Object.assign(launch, { mode: 'private', placeId: t.placeId, accessCode, linkCode: t.linkCode });
    } else if (t.jobId) {
      Object.assign(launch, { mode: 'job', placeId: t.placeId, jobId: t.jobId });
    } else {
      // Place ID only -> a random public server (falls back to normal matchmaking).
      const jobId = await pickRandomServer(client, t.placeId).catch(() => '');
      Object.assign(launch, jobId ? { mode: 'job', placeId: t.placeId, jobId } : { mode: 'game', placeId: t.placeId });
    }
  }

  // Make sure the old client is gone before launching the new one.
  const closed = await closeP;
  if (closed) log(`${acc.username}: closed previous client`);

  launch.ticket = await ticketP; // re-throws here if the ticket fetch failed

  // Launch, check that a client really came up, and try again if it didn't.
  const startedAt = Date.now();
  let renew = false;
  let wasStuck = false;
  for (let attempt = 1; ; attempt++) {
    const procs = await readyToLaunch(renew); // right before starting, not earlier
    if (joinCancel) return;
    const before = new Map(procs.map(p => [Number(p.pid), p]));
    const { direct } = await launcher.launchUri(launcher.buildLaunchUri(launch));
    vault.update(acc.id, { lastUse: new Date().toISOString() });
    log(`${acc.username}: launching`);

    const result = await waitForClient(before, { untilWindow: opts.untilWindow, patience: direct ? 12000 : 60000, hitDeadCopy: () => launcher.launchHitDeadCopy(Math.max(opts.queuedAt || startedAt, lastFixAt)), onCopy: copy => followCopy(acc, copy) });
    if (result === 'stuck') {
      await noteFailedLaunch(acc, { attempt, mode: launch.mode, direct, startedAt, before });
      if (wasStuck) throw stuckError();
      wasStuck = renew = true;
      launch.ticket = await clientFor(acc).getAuthTicket();
      continue;
    }
    if (result !== 'gone') break;
    renew = procs.some(p => p.tray); // it went to a background copy that did nothing with it
    // Without the lock a second client can't stay open, so trying again is no use.
    if (!launcher.isMultiRobloxOwned() && before.size) {
      const err = new Error('Roblox closed on launch (it was already running without Multi-Roblox). Click "Stop & Close All", make sure the Multi-Roblox pill is ON, then launch again.');
      err.launchCrash = true;
      throw err;
    }
    await noteFailedLaunch(acc, { attempt, mode: launch.mode, direct, startedAt, before });
    if (!direct || attempt >= 3) throw new Error('Roblox closed before the game opened. Close any Roblox still running, then press Join Server again.');
    log(`${acc.username}: Roblox didn't open, trying again`);
    // Start over with nothing remembered, like a restart of the app would.
    launcher.forgetPlayer();
    clients.delete(acc.id);
    await recheckLock();
    // Lost it with games open: launching now would close one of them.
    if (settings.multiRoblox && !launcher.isMultiRobloxOwned() && (await launcher.listRobloxProcesses().catch(() => [])).length) {
      throw new Error('Multi-Roblox turned off by itself. Click the red Multi-Roblox button, then launch again.');
    }
    if (attempt > 1) await new Promise(r => setTimeout(r, 3000));
    if (joinCancel) return;
    launch.ticket = await clientFor(acc).getAuthTicket(); // tickets only work once
  }

  // Watch closely for an "Authentication Failed" box for a bit, so the client is
  // closed the moment you click OK on it.
  startAuthWatch(25000);

  if (settings.labelWindows !== false) startWindowLabeler();
}

// Label each Roblox window with the exact account running it. The account is
// read from Roblox's own session log (userid), matched to the window by process
// start time, so it's correct no matter what order the games finished loading.
// Titles are re-applied because Roblox resets its own title while loading.
let windowLabelTimer = null;
let windowLabelMisses = 0;
function startWindowLabeler() {
  if (windowLabelTimer) return;
  windowLabelMisses = 0;
  let busy = false; // on a slow PC one look takes longer than 4s: never stack them up
  windowLabelTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (settings.labelWindows === false) return;
      const wins = await launcher.getWindowAccounts(); // [{ hwnd, tracker, title }]
      const apply = {};
      let known = 0;
      for (const w of wins) {
        const acc = vault.accounts.find(a => String(a.browserTrackerId) === String(w.tracker));
        if (!acc) continue;
        known++;
        // Leave the "Authentication Failed" box alone, its title is how it's recognized.
        if (w.title !== acc.username && !/Authentication Failed/.test(w.title)) apply[w.hwnd] = acc.username;
      }
      if (Object.keys(apply).length) await launcher.applyWindowTitles(apply);
      if (known) windowLabelMisses = 0;
      else {
        // No matchable windows a few times in a row -> nothing to label, stop.
        const any = await launcher.listRobloxWindows().catch(() => []);
        if (!any.length && ++windowLabelMisses >= 3) { clearInterval(windowLabelTimer); windowLabelTimer = null; }
      }
    } catch { /* transient */ } finally { busy = false; }
  }, 4000);
}

async function ensureMultiRoblox() {
  // The pill reflects whether the app actually OWNS the lock (multi will work),
  // not merely that it holds a handle.
  if (!settings.multiRoblox || launcher.isMultiRobloxEnabled()) { send('multiRoblox', launcher.isMultiRobloxOwned()); return; }
  const r = await launcher.enableMultiRoblox();
  if (!r.enabled) log('Multi-Roblox could not start. Close the old Roblox Account Manager if it is running, then reopen this app.', 'error');
  else if (!r.owned) log('Multi-Roblox: a Roblox client is already running, so the app could not take the lock first. Close ALL Roblox windows (or Quit this app from the tray and reopen it) - then it will grab the lock and you can launch multiple.', 'error');
  send('multiRoblox', launcher.isMultiRobloxOwned());
}

// If no Roblox is running, (re)grab the lock so the app OWNS it before launches.
async function grabLockIfClear() {
  if (!settings.multiRoblox) return;
  if (launcher.isMultiRobloxOwned()) return; // already own it - skip the process scan + respawn
  // An idle background copy of Roblox must not keep us from taking the lock.
  const { procs } = await launcher.cleanupRobloxLeftovers().catch(() => ({ procs: [{}] }));
  if (procs.length === 0) {
    launcher.disableMultiRoblox();
    await new Promise(r => setTimeout(r, 300));
    await ensureMultiRoblox();
  }
}

// ---------- Auto-update ----------
// Checks the public GitHub repo's latest release on startup. If it's newer, the
// renderer shows an "Update available" banner; installing it is in src/updater.js.
const UPDATE_REPO = 'Rickagon/Roblox-Account-Manager';

function versionParts(v) { return String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0); }
function isNewerVersion(remote, local) {
  const r = versionParts(remote), l = versionParts(local);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    if ((r[i] || 0) !== (l[i] || 0)) return (r[i] || 0) > (l[i] || 0);
  }
  return false;
}

let pendingUpdate = null; // { version, url, size }
let updating = false;
async function checkForUpdate(manual = false) {
  try {
    const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'RobloxAccountManagerV2', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
    const rel = await res.json();
    const asset = (rel.assets || []).find(a => /\.zip$/i.test(a.name));
    if (!asset) throw new Error('the latest release has no downloadable .zip');
    if (isNewerVersion(rel.tag_name, app.getVersion())) {
      pendingUpdate = { version: String(rel.tag_name).replace(/^v/, ''), url: asset.browser_download_url, size: asset.size };
      if (!updating) send('update', pendingUpdate);
    } else if (manual) {
      send('update', { upToDate: true, version: app.getVersion() });
    }
  } catch (e) {
    if (manual) log(`Update check failed: ${e.message}`, 'error');
  }
}

async function applyUpdate() {
  if (!pendingUpdate) throw new Error('No update is available');
  if (!app.isPackaged) throw new Error('Auto-update only works in the installed app, not from source');
  if (updating) return true;
  updating = true;
  const { version, url, size } = pendingUpdate;
  try {
    const dir = updater.makeWorkDir();
    const zip = path.join(dir, 'update.zip');
    await updater.download(url, zip, size, pct => send('updateProgress', `Downloading v${version}: ${pct}%`));
    send('updateProgress', `Installing v${version}, the app will close and reopen by itself`);
    // Resolves only when the installer is running and ready; until then nothing
    // has changed and the app stays open.
    await updater.startInstall({ dir, zip, version, dest: path.dirname(process.execPath), exe: process.execPath, result: UPDATE_RESULT_FILE });
  } catch (e) {
    updating = false;
    throw new Error(`Update didn't install: ${e.message}`);
  }
  setTimeout(() => { isQuitting = true; app.quit(); }, 300);
  return true;
}

// Say how the last update went, once, after the restart.
function reportUpdateResult() {
  const r = updater.takeResult(UPDATE_RESULT_FILE);
  if (!r) return;
  if (r.ok && !isNewerVersion(r.version, app.getVersion())) log(`Updated to v${app.getVersion()}`);
  else log(`The update to v${r.version} couldn't replace some files (code ${r.code}). Press Update now again, or download it from GitHub.`, 'error');
}

// ---------- IPC ----------

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      log(e.message, 'error');
      return { ok: false, error: e.message };
    }
  });
}

function registerIpc() {
  handle('init', () => {
    return {
      accounts: vault.accounts.map(publicAccount),
      settings,
      recent: recentGames,
      multiRoblox: launcher.isMultiRobloxOwned(),
      defaultRamFile: fs.existsSync(path.join(DEFAULT_RAM_DIR, 'AccountData.json')) ? path.join(DEFAULT_RAM_DIR, 'AccountData.json') : '',
      version: app.getVersion(),
    };
  });

  handle('settings:set', patch => {
    settings = { ...settings, ...patch };
    saveSettings();
    if ('presenceIntervalSec' in patch || 'showPresence' in patch || 'killClosedClients' in patch) restartTimers();
    if ('autoKeepAlive' in patch) syncScheduledTask();
    if ('runOnStartup' in patch || 'startMinimized' in patch) syncLoginItem();
    if ('multiRoblox' in patch) {
      if (patch.multiRoblox) ensureMultiRoblox();
      else { launcher.disableMultiRoblox(); send('multiRoblox', false); }
    }
    return settings;
  });

  handle('account:add', async () => {
    log('Log in to Roblox in the window that opened');
    const r = await browser.login(PROFILES_DIR);
    if (!r) return null;
    const acc = vault.upsert({
      userId: r.user.id,
      username: r.user.name,
      displayName: r.user.displayName,
      cookie: r.cookie,
      password: r.password,
      profileDir: r.profileDir,
      valid: !r.locked,
      cookieUpdatedAt: new Date().toISOString(),
      lastChecked: new Date().toISOString(),
    });
    log(r.locked ? `Added ${acc.username} (account is LOCKED - unlock it on roblox.com, then Check sessions)` : `Added ${acc.username}`, r.locked ? 'error' : 'info');
    pushAccounts();
    refreshAvatars();
    refreshModeration();
    return publicAccount(acc);
  });

  handle('account:relogin', async id => {
    const acc = vault.get(id);
    log(`Log in as ${acc.username} in the window that opened`);
    const r = await browser.login(PROFILES_DIR, { username: acc.username, password: acc.password });
    if (!r) return null;
    // Imported accounts can come without an id: go by the name then.
    const same = acc.userId ? r.user.id === acc.userId : r.user.name.toLowerCase() === String(acc.username).toLowerCase();
    if (!same) throw new Error(`You logged in as ${r.user.name}, not ${acc.username}. Nothing was changed.`);
    vault.update(id, { cookie: r.cookie, password: r.password || acc.password, profileDir: acc.profileDir || r.profileDir, userId: r.user.id, valid: !r.locked, cookieUpdatedAt: new Date().toISOString(), lastChecked: new Date().toISOString() });
    log(r.locked ? `${acc.username}: logged in but the account is LOCKED - unlock it on roblox.com` : `${acc.username}: logged in again`, r.locked ? 'error' : 'info');
    pushAccounts();
    return true;
  });

  handle('account:browser', async (id, url) => {
    const acc = vault.get(id);
    if (!acc.profileDir) vault.update(id, { profileDir: path.join(PROFILES_DIR, acc.id) });
    await browser.openAccount(acc, acc.profileDir, async cookie => {
      // Only if it's still this account: you may have switched to another one in
      // that browser, and its login must not be saved under this name.
      const probe = new RobloxClient(cookie);
      const user = await probe.getAuthenticatedUser().catch(() => null);
      if (!user?.id) return false; // not confirmed (yet)
      if (user.id !== acc.userId) { log(`${acc.username}'s browser is now logged in as ${user.name}, so its login was not saved here`); return; }
      vault.update(id, { cookie: probe.cookie, valid: true, cookieUpdatedAt: new Date().toISOString() });
      log(`${acc.username}: saved refreshed cookie from browser`);
    }, url, settings.pinnedSites || []);
  });

  handle('roblox:arrange', () => launcher.arrangeWindows());

  // One-click fix for the "Multi-Roblox: off" pill. Turns the setting on if it
  // was off, and grabs the lock if nothing is running. If clients ARE running
  // (so the lock is held by a Roblox), it reports back so the UI can confirm
  // before closing them - the caller then uses roblox:closeAll to reclaim.
  handle('multiRoblox:fix', async () => {
    if (!settings.multiRoblox) { settings.multiRoblox = true; saveSettings(); }
    if (launcher.isMultiRobloxOwned()) { send('multiRoblox', true); return { owned: true }; }
    // Count ALL Roblox processes (not just windowed ones) - a client that's still
    // loading, or lingering, can hold the lock without a window.
    const procs = await launcher.listRobloxProcesses().catch(() => []);
    if (procs.length === 0) {
      launcher.disableMultiRoblox();
      await new Promise(r => setTimeout(r, 300));
      await ensureMultiRoblox();
      return { owned: launcher.isMultiRobloxOwned() };
    }
    return { owned: false, needsClose: true, running: procs.length };
  });

  // Close every Roblox client, then re-grab the lock. Used by the fix pill after
  // the user confirms. Reuses the same path as "Stop & Close All".
  handle('multiRoblox:forceFix', async () => {
    joinCancel = true;
    await new Promise(res => require('child_process').exec('taskkill /IM RobloxPlayerBeta.exe /F', () => res()));
    launcher.disableMultiRoblox();
    for (let i = 0; i < 12; i++) {
      if ((await launcher.listRobloxProcesses().catch(() => [{}])).length === 0) break;
      await new Promise(r => setTimeout(r, 250));
    }
    await ensureMultiRoblox();
    return { owned: launcher.isMultiRobloxOwned() };
  });

  handle('account:update', (id, patch) => {
    const allowed = ['alias', 'description', 'group'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    vault.update(id, clean);
    pushAccounts();
  });

  handle('account:updateMany', (ids, patch) => {
    const allowed = ['alias', 'description', 'group'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    for (const id of ids) vault.update(id, clean);
    pushAccounts();
  });

  async function addOneCookie(raw) {
    const cookie = String(raw || '').trim().replace(/^\.ROBLOSECURITY=/, '');
    if (!cookie) return { ok: false, error: 'empty' };
    const probe = new RobloxClient(cookie);
    let user;
    try { user = await probe.getAuthenticatedUser(); }
    catch (e) { return { ok: false, error: e.status === 401 ? 'invalid or expired' : e.message }; }
    if (!user?.id) return { ok: false, error: 'invalid or expired' };
    const acc = vault.upsert({
      userId: user.id, username: user.name, displayName: user.displayName, cookie: probe.cookie, valid: true, // probe.cookie: Roblox may have swapped it just now
      cookieUpdatedAt: new Date().toISOString(), lastChecked: new Date().toISOString(),
    });
    return { ok: true, username: acc.username };
  }

  // Add one or many cookies, one per line.
  handle('account:addCookies', async text => {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error('Paste at least one cookie');
    let added = 0;
    for (const line of lines) {
      const r = await addOneCookie(line);
      if (r.ok) { added++; log(`Added ${r.username}`); }
      else log(`Skipped a cookie (${r.error})`, 'error');
    }
    pushAccounts();
    refreshAvatars();
    // Fetch the online status of the just-added accounts so their dots show
    // right away instead of waiting for a manual "Check sessions". Non-blocking.
    if (added) for (const d of [300, 4000]) setTimeout(pollPresence, d);
    refreshModeration();
    return { added, total: lines.length };
  });

  // Open a login window per "user:pass" line (or blank line = manual login). Sequential.
  // Login windows tiled across the screen, several at once. Each slot is a
  // window position; a worker per slot keeps opening the next login as soon
  // as its window finishes.
  // Always 3 windows stacked per column, filled left-to-right, at the smallest
  // usable size. Concurrency is however many columns of 3 fit across the screen.
  const ROWS = 3;
  function loginSlots(count) {
    const { screen } = require('electron');
    const wa = screen.getPrimaryDisplay().workArea;
    const W = 500;                                   // Chrome won't make a window narrower than ~500px; match it so tiles don't overlap
    const h = Math.floor(wa.height / ROWS);          // three per column, top to bottom
    const maxCols = Math.max(1, Math.floor(wa.width / W));
    const n = Math.min(count, maxCols * ROWS);
    return Array.from({ length: n }, (_, i) => {
      const col = Math.floor(i / ROWS), row = i % ROWS;
      return { x: wa.x + col * W, y: wa.y + row * h, w: W, h };
    });
  }

  handle('account:addLogins', async text => {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    const creds = lines.length ? lines : [''];
    const slots = creds.length > 1 ? loginSlots(creds.length) : [undefined]; // single login keeps the normal size
    let added = 0;
    let next = 0;
    if (creds.length > 1) log(`Opening ${Math.min(slots.length, creds.length)} login windows at a time. Do the "hold" check in each one.`);

    const worker = async slot => {
      // Desync the windows so several automated logins don't hit Roblox from one
      // IP at the exact same instant (a bot signal that can draw captchas).
      if (creds.length > 1) await new Promise(r => setTimeout(r, Math.floor(Math.random() * 1800)));
      while (next < creds.length) {
        const line = creds[next++];
        const idx = line.indexOf(':');
        const username = idx > -1 ? line.slice(0, idx) : line;
        const password = idx > -1 ? line.slice(idx + 1) : '';
        if (creds.length === 1) log(username ? `Logging in ${username}. Solve any check in the window.` : 'Log in in the window that opened');
        try {
          const r = await browser.login(PROFILES_DIR, { username, password, window: slot });
          if (!r) { log(`${username || 'Login'} window closed, skipped`); continue; }
          vault.upsert({
            userId: r.user.id, username: r.user.name, displayName: r.user.displayName,
            cookie: r.cookie, password: r.password, profileDir: r.profileDir, valid: !r.locked,
            cookieUpdatedAt: new Date().toISOString(), lastChecked: new Date().toISOString(),
          });
          added++;
          log(r.locked ? `Added ${r.user.name} (LOCKED - unlock on roblox.com) (${added} of ${creds.length})` : `Added ${r.user.name} (${added} of ${creds.length})`, r.locked ? 'error' : 'info');
          pushAccounts();
        } catch (e) { log(`${username}: login failed: ${e.message}`, 'error'); }
      }
    };
    await Promise.all(slots.map(worker));
    refreshAvatars();
    if (added) for (const d of [300, 4000]) setTimeout(pollPresence, d);
    refreshModeration();
    return { added, total: creds.length };
  });

  handle('account:summary', async id => {
    const acc = vault.get(id);
    return clientFor(acc).getSummary(acc.userId);
  });

  handle('2fa:answer', ({ reqId, code }) => {
    const r = pending2fa.get(reqId);
    if (r) { pending2fa.delete(reqId); r(code || null); }
  });

  handle('account:setDisplayName', async (ids, name) => {
    let ok = 0;
    for (const id of ids) {
      const acc = vault.get(id);
      try { await clientFor(acc).setDisplayName(acc.userId, name, () => ask2fa(acc.username)); vault.update(id, { displayName: name }); ok++; log(`${acc.username}: display name set`); }
      catch (e) { log(`${acc.username}: ${e.message}`, 'error'); }
    }
    pushAccounts();
    return ok;
  });

  handle('account:changePassword', async (ids, current, next) => {
    let ok = 0;
    for (const id of ids) {
      const acc = vault.get(id);
      // Blank "current" field means: use each account's saved password.
      const cur = current || acc.password;
      if (!cur) { log(`${acc.username}: no current password known, skipped`, 'error'); continue; }
      try {
        await clientFor(acc).changePassword(cur, next, () => ask2fa(acc.username));
        vault.update(id, { password: next }); // Roblox rotates the cookie; the client already captured it.
        ok++;
        log(`${acc.username}: password changed`);
      } catch (e) { log(`${acc.username}: ${e.message}`, 'error'); }
    }
    pushAccounts();
    return ok;
  });

  handle('account:setJoinPrivacy', async (ids, value) => {
    for (const id of ids) {
      const acc = vault.get(id);
      try { await clientFor(acc).setJoinPrivacy(value, () => ask2fa(acc.username)); log(`${acc.username}: join privacy set to ${value}`); }
      catch (e) { log(`${acc.username}: ${e.message}`, 'error'); }
    }
    return true;
  });

  handle('place:info', async placeId => {
    const d = await anyValidClient().getPlaceDetails(Number(placeId));
    return d ? { name: d.name, builder: d.builder } : null;
  });

  // Work out the place (id + name) from whatever is in the Place ID / Job ID
  // boxes, resolving a share link or private/VIP link to its place.
  handle('place:resolve', async ({ placeId, jobId }) => {
    const client = anyValidClient();
    let id = 0;
    try {
      const t = parseTarget(placeId, jobId);
      if (t) {
        if (t.shareCode) id = (await client.resolveShareLink(t.shareCode)).placeId;
        else id = t.placeId;
      }
    } catch { /* bad/partial link -> no place yet */ }
    if (!id) return null;
    const d = await client.getPlaceDetails(id).catch(() => null);
    return { placeId: id, name: d?.name || `Place ${id}` };
  });

  handle('account:setPassword', (id, password) => {
    vault.update(id, { password });
    pushAccounts();
  });

  handle('account:remove', async (ids, doLogout = true) => {
    // Confirmation is handled by an in-app dialog in the renderer.
    for (const id of ids) {
      const acc = vault.get(id);
      if (!acc) continue;
      if (doLogout && acc.valid && acc.cookie) {
        try { await clientFor(acc).logout(); log(`${acc.username}: logged out`); }
        catch (e) { log(`${acc.username}: log out failed (${e.message})`, 'error'); }
      }
      // Clean up the leftover browser profile folder.
      const dir = acc.profileDir || path.join(PROFILES_DIR, acc.id);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      clients.delete(id);
      vault.remove(id);
      pushAccounts();
    }
    return true;
  });

  handle('account:reorder', ids => { vault.reorder(ids); pushAccounts(); });

  handle('account:copy', (id, what) => {
    const acc = vault.get(id);
    const value = {
      username: acc.username,
      password: acc.password,
      cookie: acc.cookie,
      userId: String(acc.userId),
      combo: acc.password ? `${acc.username}:${acc.password}` : '',
    }[what];
    if (!value) throw new Error(`No ${what === 'combo' ? 'password' : what} saved for ${acc.username}`);
    clipboard.writeText(value);
    return true;
  });

  // Copy a field from several accounts at once, one per line (e.g. user:pass combos).
  handle('account:copyMany', (ids, what) => {
    const lines = ids.map(id => {
      const acc = vault.get(id);
      if (!acc) return '';
      return { username: acc.username, password: acc.password, cookie: acc.cookie, userId: String(acc.userId), combo: acc.password ? `${acc.username}:${acc.password}` : '' }[what] || '';
    }).filter(Boolean);
    if (!lines.length) throw new Error('Nothing to copy');
    clipboard.writeText(lines.join('\n'));
    return lines.length;
  });

  handle('account:check', async ids => {
    for (const id of ids) {
      const acc = vault.get(id);
      if (acc) await checkAccount(acc);
      pushAccounts();
    }
  });

  handle('join', async ({ ids, placeId, jobId, followUser }) => {
    // Guard against an accidental second click while a batch is still launching.
    if (joinInProgress) { log('Already launching - ignoring the extra Join click.'); return; }
    joinInProgress = true;
    joinCancel = false;
    send('joining', true);
    try {
      await grabLockIfClear(); // own the lock first if nothing is running yet
      await ensureMultiRoblox();

      // Don't cancel a Roblox that's already running. If the app doesn't hold the
      // single-instance lock (a client started before the app grabbed it), a new
      // launch would hand off to that running client and close it. Refuse instead.
      if (!launcher.isMultiRobloxOwned()) {
        const running = await launcher.countRobloxClients().catch(() => 0);
        if (running > 0) {
          log('Not launching - a Roblox client is already running and the app doesn\'t hold the Multi-Roblox lock, so launching now would close your current game. Fully close Roblox (or Quit this app from the tray and reopen it) first, then Join again.', 'error');
          return;
        }
      }

      const accounts = ids.map(id => vault.get(id)).filter(Boolean);
      const queuedAt = Date.now();
      const max = Math.max(1, settings.maxActiveClients || 20);
      for (let i = 0; i < accounts.length; i++) {
        if (joinCancel) { log('Launch queue stopped.'); break; }
        // Cap how many Roblox clients run at once. Count EVERY Roblox process,
        // not just ones with a window yet - otherwise clients still loading (no
        // window) don't count and the app blows past the limit (e.g. 51 at once).
        for (let waited = 0; (await launcher.countGames().catch(() => 0)) >= max; waited += 1.5) {
          if (joinCancel) break;
          if (waited === 0) log(`Reached the ${max}-client limit - close a Roblox window to launch ${accounts[i].username}`);
          if (waited >= 120) { log(`Still at the ${max}-client limit after 2 min; stopping.`, 'error'); joinCancel = true; break; }
          await new Promise(r => setTimeout(r, 1500));
        }
        if (joinCancel) { log('Launch queue stopped.'); break; }
        try {
          // The last (or only) one holds nobody up, so watch it until its window is there.
          await joinWith(accounts[i], { placeId, jobId, followUser, queuedAt, untilWindow: i === accounts.length - 1 });
        } catch (e) {
          log(`${accounts[i].username}: ${await joinErrorText(accounts[i], e)}`, 'error');
          if (e.stuck) return { stuck: true }; // the same for every account after this one
          // A single-instance crash will hit every remaining account too - stop
          // the batch so the user isn't spammed, and point them at the one fix.
          if (e.launchCrash) { joinCancel = true; log('Stopped the queue. Hit Stop & Close All, confirm Multi-Roblox is ON (green), then launch again.', 'error'); }
        }
        if (i < accounts.length - 1) {
          // Interruptible delay between accounts so Stop takes effect promptly.
          for (let t = 0; t < settings.joinDelaySec * 1000 && !joinCancel; t += 200) await new Promise(r => setTimeout(r, 200));
        }
      }
      pushAccounts();
      for (const delay of [4000, 9000, 15000]) setTimeout(pollPresence, delay);
    } finally {
      joinInProgress = false;
      send('joining', false);
    }
  });

  handle('servers', async ({ placeId, cursor }) => {
    const client = anyValidClient();
    const [page, details] = await Promise.all([
      client.getServers(Number(placeId), cursor || ''),
      cursor ? null : client.getPlaceDetails(Number(placeId)).catch(() => null),
    ]);
    return { ...page, name: details?.name };
  });

  handle('recent:remove', placeId => {
    recentGames = recentGames.filter(g => g.placeId !== placeId);
    saveRecent();
    return recentGames;
  });

  handle('import:pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select RAM AccountData.json',
      defaultPath: DEFAULT_RAM_DIR,
      filters: [{ name: 'RAM account data', extensions: ['json', 'backup'] }],
      properties: ['openFile'],
    });
    return r.canceled ? '' : r.filePaths[0];
  });

  handle('import:ram', async (file, password) => {
    const list = await readRamFile(file, password || '');
    let added = 0;
    let updated = 0;
    for (const a of list) {
      const exists = vault.findExisting(a);
      if (exists) { vault.mergeImport(exists, a); updated++; }
      else { vault.upsert(a); added++; }
    }

    // Bring over RAM's recent games list and a few settings if they're next to it.
    const dir = path.dirname(file);
    const ramRecent = readJson(path.join(dir, 'RecentGames.json'), []);
    for (const g of ramRecent) {
      const d = g?.Details;
      if (d?.placeId && !recentGames.some(r => r.placeId === d.placeId)) recentGames.push({ placeId: d.placeId, name: d.name || `Place ${d.placeId}`, iconUrl: '' });
    }
    recentGames = recentGames.slice(0, settings.maxRecentGames);
    saveRecent();
    send('recent', recentGames);

    vault.saveNow();
    pushAccounts();
    log(`Imported ${added} new and updated ${updated} accounts from RAM. Checking which sessions still work...`);
    keepAlive(true).then(() => {
      const dead = vault.accounts.filter(a => !a.valid).length;
      log(dead ? `Done. ${dead} account(s) need "Log in again".` : 'Done. All sessions work.');
      refreshAvatars();
    });
    return { added, updated };
  });

  handle('open:repo', () => { shell.openExternal('https://github.com/Rickagon/Roblox-Account-Manager'); });

  handle('update:check', () => checkForUpdate(true));
  handle('update:apply', () => applyUpdate());
  handle('clipboard:write', text => { clipboard.writeText(String(text || '')); return true; });
  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch, electron: process.versions.electron }));

  handle('open:external', url => {
    if (/^https:\/\/(www\.)?roblox\.com\//.test(url)) shell.openExternal(url);
  });

  handle('roblox:closeAll', async () => {
    joinCancel = true; // stop any launch queue in progress
    const out = await launcher.countRobloxClients().catch(() => 0);
    await new Promise(res => require('child_process').exec('taskkill /IM RobloxPlayerBeta.exe /F', () => res()));

    // Nothing is running now, so re-grab the single-instance lock: this is the
    // one-click way to fix Multi-Roblox when a client had taken the lock first.
    if (settings.multiRoblox) {
      launcher.disableMultiRoblox();
      // Wait for the clients to actually exit before claiming the lock.
      for (let i = 0; i < 12; i++) {
        if ((await launcher.listRobloxProcesses().catch(() => [{}])).length === 0) break;
        await new Promise(r => setTimeout(r, 250));
      }
      await ensureMultiRoblox();
      if (launcher.isMultiRobloxOwned()) log('Multi-Roblox lock re-claimed - you can launch multiple clients now.');
    }
    return out;
  });
}

// ---------- app lifecycle ----------

function createWindow() {
  // Give the app its own taskbar identity so Windows uses our icon, not electron.exe's.
  if (process.platform === 'win32') app.setAppUserModelId('com.ic3.robloxaccountmanager.v2');
  win = new BrowserWindow({
    width: 900,
    height: 480,
    minWidth: 820,
    minHeight: 420,
    show: !STARTED_HIDDEN, // launched at startup with --hidden: stay in the tray
    backgroundColor: '#0f1115',
    title: 'Roblox Account Manager',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.platform === 'win32') win.setIcon(path.join(__dirname, 'assets', 'icon.ico'));

  // Closing the window hides it to the tray instead of quitting, so the app
  // keeps holding the Multi-Roblox lock for the whole session. Real exit is
  // via the tray's Quit (or before-quit), which sets isQuitting first.
  win.on('close', e => {
    if (!isQuitting) { e.preventDefault(); win.hide(); }
  });
}

// Bring the window back from the tray (recreating it if it was destroyed).
function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Tray icon: the app lives here while the window is closed, so it can hold the
// Multi-Roblox lock in the background.
function buildTray() {
  if (tray) return;
  try {
    tray = new Tray(path.join(__dirname, 'assets', 'icon.ico'));
  } catch { return; } // no tray (e.g. missing icon) -> app still runs
  tray.setToolTip('Roblox Account Manager');
  const menu = Menu.buildFromTemplate([
    { label: 'Open Roblox Account Manager', click: showWindow },
    { type: 'separator' },
    { label: 'Quit (releases Multi-Roblox lock)', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}

/**
 * The app is already running. If that one is an older version in another folder
 * (it lives in the tray, so people download the new one and only ever get the
 * old window back), offer to close it and open this one instead.
 */
async function replaceOlderCopy() {
  const old = await updater.otherCopyVersion(process.execPath);
  if (!old || !isNewerVersion(app.getVersion(), old)) return;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: 'Roblox Account Manager',
    message: 'The old version is still running',
    detail: `Version ${old} is open in the background. Close it and open version ${app.getVersion()}? Your accounts stay.`,
    buttons: [`Open version ${app.getVersion()}`, 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return;
  if (await updater.closeOtherCopies(process.execPath)) { app.relaunch(); return; }
  dialog.showErrorBox('Roblox Account Manager', "The old version couldn't be closed. Right-click its icon by the clock, click Quit, then open this one again.");
}

let openAfterKeepAlive = null; // args to reopen the app with after a keep-alive run

// The daily background check starts at logon too, right when "run on startup"
// starts the app. When it has nothing to do it must leave before taking the
// single-instance lock, or the real app would see it, think it's already
// running, and close: no app, no Multi-Roblox lock.
if (KEEPALIVE_MODE) {
  settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
  if (!keepAliveDue()) process.exit(0);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Startup and background runs never ask anything, they just leave.
  if (KEEPALIVE_MODE || STARTED_HIDDEN || !app.isPackaged) app.quit();
  else app.whenReady().then(replaceOlderCopy).catch(e => console.error(e.message)).finally(() => app.quit());
} else {
  app.on('second-instance', (_e, argv) => {
    if (argv.includes('--keepalive')) return; // app is already open, its own timer keeps sessions alive
    // You (or Windows startup) opened the app during the background check: open
    // it for real as soon as that check is done.
    if (KEEPALIVE_MODE) { openAfterKeepAlive = argv.includes('--hidden') ? ['--hidden'] : []; return; }
    if (!argv.includes('--hidden')) showWindow();
  });

  app.whenReady().then(async () => {
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
    settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
    recentGames = readJson(RECENT_FILE, []);
    launcher.rememberGamesIn(OPEN_GAMES_FILE);
    vault = new Vault(DATA_DIR);
    vault.load();

    if (KEEPALIVE_MODE) {
      runKeepAliveMode();
      return;
    }

    markActive();
    syncScheduledTask();
    syncLoginItem();
    registerIpc();
    createWindow();
    buildTray();
    restartTimers();

    if (settings.multiRoblox) ensureMultiRoblox();
    win.webContents.once('did-finish-load', () => {
      setTimeout(reportUpdateResult, 1500); // after the page has hooked up its log
      if (vault.loadFailed) setTimeout(() => log('Your saved accounts could not be read. The file is kept safe, nothing will be overwritten. Restart the app, and if this stays, keep the .roblox-account-manager-v2 folder.', 'error'), 2000);
      pollPresence();
      keepAlive(false);
      if (vault.accounts.some(a => !a.avatarUrl)) refreshAvatars();
      setTimeout(refreshModeration, 5000);
      if (app.isPackaged) setTimeout(() => checkForUpdate(false), 3000); // quiet auto-check on startup
    });
  });

  app.on('before-quit', async () => {
    isQuitting = true; // let the window's close handler destroy it instead of hiding
    launcher.disableMultiRoblox();
    if (vault) vault.flush(); // only writes if there were unsaved changes -> avoids racing a reopen's read
    await browser.closeAll();
  });

  // The window normally hides to the tray (not destroyed), so this only fires on
  // a real quit. Stay alive in the tray otherwise so the lock keeps being held.
  app.on('window-all-closed', () => { if (isQuitting) app.quit(); });
}
