// Keeps track of the job on the bed and the ones before it.
//
// The printer reports no start time and no history of its own — it will tell you a job is 28%
// done with 11 hours left, and nothing about when it began. So this watches the status go by,
// pins a start time to each job id, and writes finished jobs to a file so the page can show
// what has been printed lately.
//
// Everything is kept in one small JSON file, rewritten atomically. There is no database here
// on purpose: it is a list of at most a few dozen short records.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const MAX_HISTORY = 50;

// A job seen for the first time part-way through can still have its start worked out: at p per
// cent with r minutes left, the whole job is r / (1 - p/100), so it began that much minus r
// ago. Rough — the printer's own estimate is what it is — but much better than "unknown", and
// it is marked as an estimate wherever it is shown.
export function elapsedFromProgress(percent, remainingMin) {
  if (percent == null || remainingMin == null) return null;
  if (percent <= 0 || percent >= 100 || remainingMin <= 0) return null;
  const fraction = percent / 100;
  return Math.round(remainingMin * (fraction / (1 - fraction)));
}

export class JobLog {
  #path;
  #current = null; // { key, name, startedAt, startEstimated }
  #history = [];
  #last = null; // the most recent status while a job was running
  #writing = false;
  #dirty = false;

  constructor({ path: filePath }) {
    this.#path = filePath;
    this.#load();
  }

  #load() {
    if (!this.#path) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.#path, 'utf8'));
      this.#history = Array.isArray(raw.history) ? raw.history : [];
      // A job that was running when the service stopped is picked up again if it is still the
      // one on the bed, so a restart doesn't lose its start time.
      this.#current = raw.current || null;
    } catch {
      // No file yet, or it is unreadable; start empty rather than refusing to run.
    }
  }

  async #save() {
    if (!this.#path) return;
    this.#dirty = true;
    if (this.#writing) return;
    this.#writing = true;
    while (this.#dirty) {
      this.#dirty = false;
      const body = JSON.stringify({ current: this.#current, history: this.#history }, null, 1);
      try {
        const tmp = `${this.#path}.tmp`;
        await fsp.writeFile(tmp, body);
        await fsp.rename(tmp, this.#path); // atomic: never a half-written file
      } catch (err) {
        console.log(`[jobs] could not save history: ${err.message}`);
        break;
      }
    }
    this.#writing = false;
  }

  // Called with every status snapshot, viewers or not.
  observe(s) {
    if (!s || !s.online) return; // nothing can be concluded while the link is down

    const key = s.jobKey;
    const running = s.active && key;

    if (running && this.#current?.key !== key) {
      if (this.#current) this.#finish('superseded');
      const estimatedElapsed = elapsedFromProgress(s.percent, s.remaining);
      this.#current = {
        key,
        name: s.job,
        // Caught at the start: now. Caught mid-print: wound back from the progress.
        startedAt: Date.now() - (estimatedElapsed || 0) * 60_000,
        startEstimated: estimatedElapsed != null,
        provenance: s.provenance || null,
      };
      this.#save();
    }

    if (running) {
      // Keep the name and figures fresh; they are what gets filed when it ends.
      if (this.#current.name !== s.job && s.job) {
        this.#current.name = s.job;
        this.#save();
      }
      this.#last = s;
      return;
    }

    // Not running. If something was, it has just ended.
    if (this.#current) this.#finish(s.state === 'FAILED' ? 'failed' : s.state === 'FINISH' ? 'finished' : 'stopped');
  }

  #finish(outcome) {
    const job = this.#current;
    const last = this.#last;
    this.#current = null;
    this.#last = null;
    if (!job) return;

    const endedAt = Date.now();
    this.#history.unshift({
      key: job.key,
      name: job.name || last?.job || 'Unnamed print',
      startedAt: job.startedAt,
      startEstimated: !!job.startEstimated,
      endedAt,
      seconds: Math.max(0, Math.round((endedAt - job.startedAt) / 1000)),
      outcome,
      layers: last?.layers ?? null,
      percent: last?.percent ?? null,
      provenance: job.provenance || last?.provenance || null,
    });
    this.#history.length = Math.min(this.#history.length, MAX_HISTORY);
    this.#save();
  }

  current() {
    if (!this.#current) return null;
    return {
      startedAt: this.#current.startedAt,
      startEstimated: this.#current.startEstimated,
    };
  }

  recent(n = 10) {
    return this.#history.slice(0, n);
  }
}

export function historyPath() {
  const dir = process.env.DATA_DIR || '';
  return dir ? path.join(dir, 'history.json') : '';
}
