// Pure formatting helpers for the morning report. No I/O, no clock, no locale.
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '{': '&#123;', '}': '&#125;', '`': '&#96;' };
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const UNAVAILABLE = 'Unavailable';

// Escapes for both text and quoted-attribute contexts. Braces are escaped so that data can never
// look like a template placeholder.
export const esc = value => String(value ?? '').replace(CONTROL, '').replace(/[&<>"'{}`]/g, c => ENTITIES[c]);

export const isCount = value => Number.isSafeInteger(value) && value >= 0;
export const plural = (n, one, many = `${one}s`) => (n === 1 ? one : many);

export function formatInt(value) {
  return isCount(value) ? String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : UNAVAILABLE;
}

// 1,000,000 micros = $1. Integer arithmetic only, so small estimates keep their precision.
export function formatUsdMicros(micros) {
  if (!isCount(micros)) return UNAVAILABLE;
  const whole = Math.floor(micros / 1000000);
  let fraction = String(micros % 1000000).padStart(6, '0').replace(/0+$/, '');
  fraction = fraction.padEnd(2, '0');
  return `$${formatInt(whole)}.${fraction}`;
}

export function formatDuration(ms) {
  if (!isCount(ms)) return UNAVAILABLE;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours} h ${String(minutes).padStart(2, '0')} min`;
  return `${minutes} min ${String(seconds).padStart(2, '0')} s`;
}

function parse(value) {
  if (typeof value !== 'string') return null;
  // Modern Asia/Kolkata has a fixed UTC+05:30 offset. Never use the viewer's time zone.
  const ms = Date.parse(value) + 330 * 60000;
  return Number.isFinite(ms) ? new Date(ms) : null;
}
export function formatDateTime(value) {
  const date = parse(value);
  return date ? `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 19)} IST` : UNAVAILABLE;
}
export function formatDay(value) {
  const date = parse(value);
  return date ? `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}` : UNAVAILABLE;
}
export function formatClock(value) {
  const date = parse(value);
  return date ? date.toISOString().slice(11, 19) : UNAVAILABLE;
}

export const shortSha = value => (typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) ? value.slice(0, 7) : null);
export const safeToken = value => (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value) ? value : null);

// Used for progress bars. The label is exact (it may exceed 100%); the bar width is clamped.
export function percent(used, limit) {
  if (!isCount(used) || !isCount(limit)) return null;
  if (limit === 0) return { label: used === 0 ? '0%' : 'over a zero budget', width: used === 0 ? 0 : 100, over: used > 0 };
  const exact = Math.round((used / limit) * 1000) / 10;
  return { label: `${exact}%`, width: Math.max(0, Math.min(100, exact)), over: used > limit };
}

// Every status maps to an allowlisted CSS tone, an icon and a text label (never colour alone).
// Anything unrecognised falls back to a neutral "unverified" badge, never a green one.
export const STATUS = {
  passed: ['ok', '✓', 'Passed'], failed: ['bad', '✗', 'Failed'], pending: ['warn', '◔', 'Pending'],
  cancelled: ['warn', '⊘', 'Cancelled'], stale: ['warn', '↻', 'Stale'], unavailable: ['neutral', '?', 'Unavailable'],
  rate_limited: ['warn', '⏳', 'Rate limited'], unverified: ['neutral', '?', 'Unverified'],
  success: ['ok', '✓', 'Succeeded'], partial: ['warn', '◐', 'Partially successful'], rejected: ['bad', '✗', 'Rejected'],
  skipped: ['neutral', '–', 'Skipped'], not_attempted: ['neutral', '–', 'Not attempted'],
  reconciliation: ['bad', '!', 'Reconciliation required'], reconciliation_required: ['bad', '!', 'Reconciliation required'],
  candidate: ['ok', '✓', 'Candidate ready'], regression_passed: ['ok', '✓', 'Regression passed'],
  published: ['ok', '✓', 'Published'], planned: ['ok', '✓', 'Planned'], ready: ['ok', '✓', 'Ready'],
  no_eligible_findings: ['neutral', '–', 'No eligible findings'], verified: ['ok', '✓', 'Verified'],
  open: ['neutral', '○', 'Open'], closed: ['neutral', '●', 'Closed'], merged: ['neutral', '●', 'Merged']
};

export function badge(key, label) {
  const [tone, icon, text] = STATUS[key] ?? STATUS.unverified;
  return `<span class="badge b-${tone}"><i aria-hidden="true">${icon}</i> ${esc(label ?? text)}</span>`;
}
