'use strict';

const fs = require('fs');
const path = require('path');
const { QuotaError } = require('./quota');

// The limits of a CLI could not be proven: the call fails before the CLI is asked, and its health for the hourly counts is left alone.
class LockError extends Error {
  constructor(message) {
    super(`refused: ${message}`);
    this.name = 'LockError';
  }
}

// Changes when the CLI is updated.
function binaryId(bin, env = process.env) {
  const file = path.isAbsolute(bin) ? bin : String(env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, bin)).find((f) => fs.existsSync(f));
  try {
    const real = fs.realpathSync(file);
    const { size, mtimeMs } = fs.statSync(real);
    // npm's launcher stays the same when only the package behind it is updated.
    const pkg = path.join(path.dirname(real), '..', 'package.json');
    return [real, size, mtimeMs, fs.existsSync(pkg) ? fs.statSync(pkg).mtimeMs : ''].join('|');
  } catch { throw new LockError(`${path.basename(bin)} is not installed`); }
}

// A failed proof can take 45 s: the refusal is kept this long for the same version. After that /health offers the CLI again and the next call proves it.
const KEEP_REFUSAL_MS = Number(process.env.LIMITS_RETRY_MS || 300000);
const MAX_ROUNDS = 3;

// Proves each installed version once. `identify` names the version: a proof counts only for the version found both before and after it.
// Proofs of one lock share files, so they run one at a time.
function proveOnce({ identify, prove, stillGood = () => true, keepRefusalMs = KEEP_REFUSAL_MS }) {
  let proven = null;
  let refusal = null;
  let proving = null;

  const kept = (id) => refusal?.id === id && Date.now() - refusal.at < keepRefusalMs;

  async function attempt(id) {
    let proof = null;
    let error = null;
    try { proof = await prove(); } catch (err) { error = err instanceof LockError || err instanceof QuotaError ? err : new LockError(err.message); }
    if (identify() !== id) return null;
    proven = proof && { ...proof, id };
    // An exhausted quota says nothing about the limits: the server waits for its reset instead.
    refusal = error instanceof LockError ? { id, error, at: Date.now() } : null;
    return { proven, error };
  }

  return {
    refused() {
      if (!refusal) return false;
      try { return kept(identify()); } catch { return true; }
    },
    async ready() {
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const id = identify();
        if (proven?.id === id && stillGood(proven)) return proven;
        if (kept(id)) throw refusal.error;
        const shared = proving?.id === id;
        if (proving && !shared) {
          await proving.done.catch(() => {});
          continue;
        }
        if (!shared) {
          const mine = { id };
          mine.done = attempt(id).finally(() => { if (proving === mine) proving = null; });
          proving = mine;
        }
        const outcome = await proving.done;
        if (outcome?.error) throw outcome.error;
        if (outcome) return outcome.proven;
      }
      throw new LockError('the installed version kept changing during the check');
    },
  };
}

module.exports = { LockError, binaryId, proveOnce };
