// Encrypted account storage. Uses Windows DPAPI (current user) directly, which
// is portable between the dev build and the packaged .exe. Files written by the
// older Electron safeStorage format are read once and migrated.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dpapi = require('./dpapi');
let safeStorage = null;
try { ({ safeStorage } = require('electron')); } catch { /* not in Electron (e.g. tests) */ }

// Synchronous sleep (no busy-wait) so load retries don't spin the CPU.
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* fallback */ } }
}

// Changes that can be written together a bit later; everything else is saved right away.
const MINOR = new Set(['lastChecked', 'lastUse', 'moderation', 'avatarUrl']);

class Vault {
  constructor(dir) {
    this.file = path.join(dir, 'accounts.dat');
    this.backup = this.file + '.bak';
    // Remembers alias/group/notes of removed accounts so they come back if the
    // same account is added again. Not sensitive (no cookies/passwords).
    this.tombFile = path.join(dir, 'removed-meta.json');
    this.tombstones = (() => { try { return JSON.parse(fs.readFileSync(this.tombFile, 'utf8')) || {}; } catch { return {}; } })();
    this.accounts = [];
    this._saveTimer = null;
    this.loadFailed = false;    // true if a file existed but could not be decrypted
    this._migrate = false;      // true if loaded from the old safeStorage format
    this._loadedNonEmpty = false; // true if this session loaded >=1 account (so emptying is a real user action)
  }

  // Does the file on disk currently decode to a non-empty account list?
  _diskHasAccounts() {
    for (const f of [this.file, this.backup]) {
      try {
        if (!fs.existsSync(f) || fs.statSync(f).size === 0) continue;
        const { json } = this._decode(fs.readFileSync(f));
        const arr = JSON.parse(json);
        if (Array.isArray(arr) && arr.length > 0) return true;
      } catch { /* unreadable -> treat as no */ }
    }
    return false;
  }

  _decode(buf) {
    // Preferred: DPAPI. Fallback: old Electron safeStorage format (then migrate).
    try {
      return { json: dpapi.unprotect(buf).toString('utf8'), old: false };
    } catch (e1) {
      if (safeStorage) {
        try { return { json: safeStorage.decryptString(buf), old: true }; }
        catch (e2) { /* fall through */ }
      }
      throw e1;
    }
  }

  _tryLoadOnce() {
    let hadFile = false;
    for (const f of [this.file, this.backup]) {
      if (!fs.existsSync(f) || fs.statSync(f).size === 0) continue;
      hadFile = true;
      try {
        const { json, old } = this._decode(fs.readFileSync(f));
        const parsed = JSON.parse(json);
        if (!Array.isArray(parsed)) throw new Error('not an array');
        this.accounts = parsed;
        // Backfill tracker ids for any older accounts missing one, so window
        // labelling and closing the previous client can match them.
        let backfilled = false;
        for (const a of this.accounts) if (a && !a.browserTrackerId) { a.browserTrackerId = randomTrackerId(); backfilled = true; }
        this.loadFailed = false;
        if (parsed.length > 0) this._loadedNonEmpty = true;
        if (old || backfilled) { this._migrate = true; this.saveNow(); } // re-write as DPAPI / persist tracker backfill
        return { ok: true, hadFile };
      } catch (e) {
        try { fs.appendFileSync(this.file + '.error.log', `[${new Date().toISOString()}] pid ${process.pid} ${f}: ${e.message}\n`); } catch { /* ignore */ }
      }
    }
    return { ok: false, hadFile };
  }

  load() {
    // Retry a few times: another instance closing may be mid-write, which is
    // transient. Never conclude "empty" from a single racy read.
    let hadFile = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = this._tryLoadOnce();
      if (r.ok) return;
      hadFile = hadFile || r.hadFile;
      if (!r.hadFile) break;           // no file at all -> genuinely empty, don't wait
      sleepSync(200);                  // a file exists but wouldn't decode -> wait and retry
    }
    this.loadFailed = hadFile;         // a file exists but never decoded -> guard against wipe
    this.accounts = [];
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    // Nothing could be read and nothing was added: leave the file for a restart.
    if (this.loadFailed && !this.accounts.length) return;
    // Safety: never wipe. Only write an empty vault if this session actually
    // loaded accounts and the user removed them all - never because a load
    // failed or returned empty while good data still sits on disk.
    if (this.accounts.length === 0 && !this._loadedNonEmpty && this._diskHasAccounts()) {
      console.error('Refusing to overwrite existing accounts with an empty vault.');
      return;
    }
    // The file on disk could not be read this session: put it aside before the
    // first write, so newly added accounts can't replace the ones in there.
    if (this.loadFailed) {
      for (const f of [this.file, this.backup]) if (fs.existsSync(f)) fs.copyFileSync(f, `${f}.unreadable-${Date.now()}`);
      this.loadFailed = false;
    }
    const data = dpapi.protect(Buffer.from(JSON.stringify(this.accounts), 'utf8'));
    const tmp = `${this.file}.${process.pid}.tmp`;
    // Back up atomically first (tmp + rename) so a reader never sees a half-copied backup.
    if (this.accounts.length > 0 && fs.existsSync(this.file) && fs.statSync(this.file).size > 0) {
      const btmp = `${this.backup}.${process.pid}.tmp`;
      fs.copyFileSync(this.file, btmp);
      fs.renameSync(btmp, this.backup);
    }
    // Atomic replace of the main file.
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, this.file);
    this._dirty = false;
  }

  /**
   * Debounced save so cookie rotations during a batch don't hammer the disk.
   * `minor`: nothing that hurts to lose (times, strikes), so it can wait for more.
   */
  save(minor = false) {
    this._dirty = true;
    if (this._saveTimer && (minor || !this._minorSave)) return;
    clearTimeout(this._saveTimer); // something important came in: don't wait for the slow one
    this._minorSave = minor;
    this._saveTimer = setTimeout(() => {
      try { this.saveNow(); }
      catch (e) { // e.g. file briefly locked by a virus scan: keep it pending, try again
        console.error('Saving accounts failed, retrying:', e.message);
        this._saveTimer = setTimeout(() => { this._saveTimer = null; this.save(); }, 5000);
      }
    }, minor ? 30000 : 500);
  }

  /** Flush a pending save immediately (used on quit). No-op if nothing changed. */
  flush() {
    if (this._dirty || this._saveTimer) this.saveNow();
  }

  get(id) {
    return this.accounts.find(a => a.id === id);
  }

  findByUserId(userId) {
    return this.accounts.find(a => a.userId === userId);
  }

  /** The saved account an imported one refers to (old files can lack the id). */
  findExisting({ userId, username }) {
    if (userId) return this.findByUserId(userId) || this.accounts.find(a => !a.userId && sameName(a, username));
    return this.accounts.find(a => sameName(a, username));
  }

  /**
   * Import into an account we already have. The imported file is usually older:
   * it fills gaps and can revive an expired account, but never replaces a
   * working login or anything you've typed in here.
   */
  mergeImport(acc, data) {
    const blank = v => v === undefined || v === null || v === '' || v === 0;
    for (const [k, v] of Object.entries(data)) if (blank(acc[k]) && !blank(v)) acc[k] = v;
    if ((!acc.group || acc.group === 'Default') && data.group) acc.group = data.group;
    if (acc.valid === false && data.cookie) { acc.cookie = data.cookie; acc.valid = data.valid !== false; }
    this.save();
    return acc;
  }

  /** Adds or updates (matched by Roblox userId). Returns the stored account. */
  upsert(data) {
    let acc = data.userId ? this.findByUserId(data.userId) : null;
    if (acc) {
      for (const [k, v] of Object.entries(data)) {
        // Don't wipe user-entered info with empty values from a fresh login.
        if (v === undefined || v === '' || v === null) continue;
        if (k === 'profileDir' && acc.profileDir) continue; // keep its browser (history, other logins)
        acc[k] = v;
      }
    } else {
      acc = {
        id: crypto.randomUUID(),
        userId: 0,
        username: '',
        displayName: '',
        cookie: '',
        password: '',
        alias: '',
        description: '',
        group: 'Default',
        fields: {},
        browserTrackerId: randomTrackerId(),
        valid: true,
        lastUse: null,
        addedAt: new Date().toISOString(),
        cookieUpdatedAt: new Date().toISOString(),
        ...data,
      };
      // Bring back alias/group/notes from a previous removal of this account.
      const tomb = data.userId && this._tombFor(data.userId);
      if (tomb) {
        if (!acc.alias) acc.alias = tomb.alias || '';
        if (!acc.description) acc.description = tomb.description || '';
        if (!acc.group || acc.group === 'Default') acc.group = tomb.group || 'Default';
        delete this.tombstones[data.userId];
        this._saveTombstones();
      }
      this.accounts.push(acc);
    }
    // Every account needs a tracker id: it's how launched clients are matched
    // back to their account (window titles, closing the old client). RAM imports
    // can arrive without one, and `...data` above can override the default.
    if (!acc.browserTrackerId) acc.browserTrackerId = randomTrackerId();
    this.save();
    return acc;
  }

  update(id, patch) {
    const acc = this.get(id);
    if (!acc) return null;
    const changed = Object.keys(patch).filter(k => JSON.stringify(acc[k]) !== JSON.stringify(patch[k]));
    Object.assign(acc, patch);
    if (changed.length) this.save(changed.every(k => MINOR.has(k)));
    return acc;
  }

  _tombFor(userId) { return this.tombstones[userId] || this.tombstones[String(userId)] || null; }
  _saveTombstones() { try { fs.writeFileSync(this.tombFile, JSON.stringify(this.tombstones)); } catch { /* ignore */ } }

  remove(id) {
    const acc = this.accounts.find(a => a.id === id);
    if (acc && acc.userId && (acc.alias || acc.description || (acc.group && acc.group !== 'Default'))) {
      this.tombstones[acc.userId] = { alias: acc.alias || '', description: acc.description || '', group: acc.group || 'Default' };
      this._saveTombstones();
    }
    this.accounts = this.accounts.filter(a => a.id !== id);
    this.save();
  }

  reorder(ids) {
    const byId = new Map(this.accounts.map(a => [a.id, a]));
    const ordered = ids.map(id => byId.get(id)).filter(Boolean);
    const rest = this.accounts.filter(a => !ids.includes(a.id));
    this.accounts = [...ordered, ...rest];
    this.save();
  }
}

const sameName = (a, name) => !!name && String(a.username).toLowerCase() === String(name).toLowerCase();

function randomTrackerId() {
  const r = (min, max) => Math.floor(Math.random() * (max - min)) + min;
  return `${r(100000, 175000)}${r(100000, 900000)}`;
}

module.exports = { Vault, randomTrackerId };
