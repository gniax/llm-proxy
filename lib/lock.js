'use strict';

const fs = require('fs');
const path = require('path');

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

// Proves once for each `id`; every other outcome is a refusal, tried again at the next call.
function proveOnce(prove, stillGood = () => true) {
  let proven = null;
  let proving = null;
  let refused = false;
  return {
    refused: () => refused,
    async ready(id) {
      if (proven?.id === id && stillGood(proven)) return proven;
      proving ||= prove(id).finally(() => { proving = null; });
      try {
        proven = { ...await proving, id };
        refused = false;
        return proven;
      } catch (err) {
        proven = null;
        refused = true;
        throw err instanceof LockError ? err : new LockError(err.message);
      }
    },
  };
}

module.exports = { LockError, binaryId, proveOnce };
