'use strict';

const QUOTA_PATTERNS = [
  /hit your (?:\w+ )?limit/i,
  /(?:usage|session|weekly|daily|rate|token) limit (?:reached|exceeded|hit)/i,
  /you(?:'|’)ve (?:reached|exceeded|hit) (?:your|the) /i,
  /quota (?:exceeded|exhausted|reached)/i,
  /resource[_ ]exhausted/i,
  /out of (?:credits|quota)/i,
  /insufficient[_ ]quota/i,
  /limit reached/i,
  /too many requests/i,
];
// Only meaningful in a command's own error output: an answer may well talk about a 429.
const ERROR_PATTERNS = [/\b429\b/];

// A long answer mentioning "rate limit" is content, not a quota error.
const MAX_QUOTA_MESSAGE_LENGTH = 600;

function isQuotaMessage(text, { strict = true } = {}) {
  if (!text) return false;
  const value = String(text).trim();
  // strict: the text is a model's answer. Quota messages are short prose, never JSON.
  if (strict && (value.length > MAX_QUOTA_MESSAGE_LENGTH || /^(?:```(?:json)?\s*)?[[{]/.test(value))) return false;
  return [...QUOTA_PATTERNS, ...(strict ? [] : ERROR_PATTERNS)].some((re) => re.test(value));
}

function nextClock(now, hours, minutes) {
  const at = new Date(now);
  at.setHours(hours, minutes, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

function parseResetAt(text, now = Date.now(), fallbackMs = 60 * 60 * 1000) {
  const value = String(text || '');
  const maxMs = 7 * 24 * 60 * 60 * 1000;
  const clamp = (ts) => Math.min(Math.max(ts, now + 60 * 1000), now + maxMs);

  const iso = value.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/);
  if (iso) {
    const ts = Date.parse(iso[1]);
    if (Number.isFinite(ts)) return clamp(ts);
  }

  const epoch = value.match(/(?:\breset[s_]*(?:\s+at)?["':=\s]*|\|)(\d{10})\b/i);
  if (epoch) return clamp(Number(epoch[1]) * 1000);

  const rel = value.match(/\b(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b\s*,?\s*(?:and\s+)?)+)/i);
  if (rel) {
    let ms = 0;
    for (const [, n, unit] of rel[1].matchAll(/(\d+)\s*([a-z]+)/gi)) {
      const u = unit.toLowerCase();
      if (u.startsWith('d')) ms += n * 86400000;
      else if (u.startsWith('h')) ms += n * 3600000;
      else if (u.startsWith('m')) ms += n * 60000;
      else if (u.startsWith('s')) ms += n * 1000;
    }
    if (ms > 0) return clamp(now + ms);
  }

  const clock = value.match(/\b(?:resets?|again|until)\s+(?:at\s+|à\s+)?(\d{1,2})(?:[:h](\d{2}))?\s*([ap]\.?m\.?)?/i);
  if (clock) {
    let hours = Number(clock[1]);
    const minutes = Number(clock[2] || 0);
    const meridiem = (clock[3] || '').toLowerCase().replace(/\./g, '');
    if (meridiem === 'pm' && hours < 12) hours += 12;
    if (meridiem === 'am' && hours === 12) hours = 0;
    if (hours < 24 && minutes < 60) return clamp(nextClock(now, hours, minutes));
  }

  return clamp(now + fallbackMs);
}

class QuotaError extends Error {
  constructor(message, resetAt) {
    super(message);
    this.name = 'QuotaError';
    this.resetAt = resetAt;
  }
}

module.exports = { isQuotaMessage, parseResetAt, QuotaError };
