// Turns Roblox's moderation answers into what the app shows on an account:
// a running warning or ban, and the strikes that are on its record.

const UNIT = { hour: 'h', day: 'd', month: 'mo', year: 'y' };
// Goes up when a check looks at more: older results are then checked again first.
const CHECK = 2;
// Strikes that were taken back (appeal won, or closed by Roblox) don't count.
const COUNTS = new Set(['VIOLATION_STATE_INITIATED', 'VIOLATION_STATE_APPEAL_ACTIVE', 'VIOLATION_STATE_APPEAL_DENIED']);
const RATING = { fair: 'Fair', at_risk: 'At risk', critical: 'Critical', banned: 'Banned' };

const isoOrEmpty = s => (s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : '');

/** "Ban 1 Day" -> { badge: '1d ban', title: '1 day ban' } */
function punishmentName(type) {
  const t = String(type || '').trim();
  const ban = t.match(/^Ban (\d+) (Hour|Day|Month|Year)s?$/i);
  if (ban) {
    const unit = ban[2].toLowerCase();
    return { kind: 'ban', badge: `${ban[1]}${UNIT[unit]} ban`, title: `${ban[1]} ${unit} ban` };
  }
  if (/^warn/i.test(t)) return { kind: 'warn', badge: 'Warning', title: 'Warning' };
  if (/^delete/i.test(t)) return { kind: 'deleted', badge: 'Banned', title: 'Permanent ban' };
  if (/^ban/i.test(t)) return { kind: 'ban', badge: 'Banned', title: 'Ban' };
  return { kind: 'other', badge: 'Restricted', title: t || 'Restricted by Roblox' };
}

/** VIOLATION_TYPE_CHEATING_AND_EXPLOITS -> "Cheating and exploits" */
function ruleNames(keys) {
  return Object.keys(keys || {})
    .filter(k => !/_(NONE|INVALID)$/.test(k))
    .map(k => k.replace(/^VIOLATION_TYPE_/, '').replace(/_/g, ' ').toLowerCase())
    .map(s => s.charAt(0).toUpperCase() + s.slice(1))
    .join(', ');
}

/**
 * @param notApproved v1/not-approved: the punishment waiting on the account, {} if none
 * @param standing    v1/account-standing, or null if it couldn't be read
 * @param violations  the strikes list, or null if it couldn't be read
 * @param restriction v2/not-approved restriction (locks and such), if any
 * @param previous    the last result, used for parts that couldn't be read now
 */
function parseModeration({ notApproved, standing, violations, restriction }, previous = null) {
  let active = null;
  if (notApproved?.punishmentTypeDescription) {
    active = {
      ...punishmentName(notApproved.punishmentTypeDescription),
      since: isoOrEmpty(notApproved.beginDate),
      until: isoOrEmpty(notApproved.endDate),
      note: String(notApproved.messageToUser || '').trim(),
    };
  } else if (restriction) {
    active = { ...punishmentName(''), since: isoOrEmpty(restriction.startTime), until: isoOrEmpty(restriction.endTime), note: '' };
  }
  const past = violations
    ? violations.filter(v => COUNTS.has(v.state)).map(v => ({ rule: ruleNames(v.abuse_type_keys), at: isoOrEmpty(v.create_time), note: String(v.user_note || '').trim() }))
    : previous?.past || [];
  return {
    active,
    past: past.sort((a, b) => b.at.localeCompare(a.at)),
    // Only say "0 strikes" when Roblox really sent the list.
    strikesKnown: !!violations || !!previous?.strikesKnown,
    check: CHECK,
    standing: standing?.statusInfo?.status || previous?.standing || '',
    checkedAt: new Date().toISOString(),
  };
}

const day = iso => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const dayTime = iso => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const short = s => (s.length > 260 ? `${s.slice(0, 257)}...` : s);

/** One line for the log: "1 day ban, ends Jan 1, 6:21 PM (Cheating and exploits)". */
function activeText(mod) {
  const a = mod?.active;
  if (!a) return '';
  const over = a.until && Date.parse(a.until) <= Date.now();
  const when = !a.until ? '' : over ? ', now over' : `, ends ${dayTime(a.until)}`;
  const rule = mod.past[0]?.rule;
  const canReturn = a.kind === 'warn' || over;
  if (a.kind === 'other') return `${a.title}${a.since ? ` since ${day(a.since)}` : ''}${when}. Open its browser to see why`;
  return `${a.title}${when}${rule ? ` (${rule})` : ''}${canReturn ? '. Open its browser and press Continue on the Roblox page to play again' : ''}`;
}

/** What the interface shows: { badge, level: 'bad'|'warn'|'ok', active, deleted, lines }, or null if nothing is known yet. */
function describe(mod) {
  if (!mod || (!mod.active && !mod.past.length && !(mod.strikesKnown && mod.check === CHECK))) return null;
  const lines = [];
  if (mod.active) {
    lines.push(activeText(mod));
    if (mod.active.note) lines.push(`Roblox says: ${short(mod.active.note)}`);
  }
  const n = mod.past.length;
  if (n) {
    lines.push(`${n} strike${n > 1 ? 's' : ''} on record:`);
    for (const p of mod.past.slice(0, 5)) lines.push(`${p.at ? `${day(p.at)}: ` : ''}${p.rule || 'Broke the rules'}`);
    if (n > 5) lines.push(`and ${n - 5} more`);
    if (!mod.active && mod.past[0].note) lines.push(`Latest: ${short(mod.past[0].note)}`);
  } else if (mod.strikesKnown) {
    lines.push('0 strikes on record');
  }
  if (RATING[mod.standing]) lines.push(`Roblox rates this account: ${RATING[mod.standing]}`);
  if (mod.checkedAt) lines.push(`Checked ${dayTime(mod.checkedAt)}`);
  const serious = mod.standing === 'critical' || mod.standing === 'at_risk';
  const clean = !mod.active && !n && !serious;
  return {
    badge: mod.active ? mod.active.badge : `${n} strike${n === 1 ? '' : 's'}`,
    level: clean ? 'ok' : (mod.active ? mod.active.kind !== 'warn' : serious) ? 'bad' : 'warn',
    active: !!mod.active,
    deleted: mod.active?.kind === 'deleted',
    lines,
  };
}

module.exports = { CHECK, parseModeration, describe, activeText };
