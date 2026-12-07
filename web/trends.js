// What the printer's sensors have been doing: AMS humidity and temperature, the hotends, the
// bed and the chamber, and how much filament each spool has left.
//
// The printer only ever reports "now", so anything about yesterday has to be written down as it
// happens. This samples the same status the page reads, every 30 seconds, and appends a line
// when something has actually moved — a quiet printer writes one heartbeat line every ten
// minutes rather than 2,880 identical ones a day.
//
// One file per day under <DATA_DIR>/trends/, which makes both reading a range and expiring old
// data a matter of picking filenames. No database, no dependency: the file is JSON lines.

import fsp from 'node:fs/promises';
import path from 'node:path';

const SAMPLE_EVERY = 30_000;
// Write even when nothing moved, so a flat line is a recorded fact rather than an absence.
const HEARTBEAT = 10 * 60_000;
const RETAIN_DAYS = 30;
// The plot is about 530px wide, so more than this is detail no one can see — and payload.
const MAX_POINTS = 500;

// How much a reading must move to be worth a line. Below these the printer is just dithering.
const THRESHOLD = { temp: 0.3, rh: 1, remain: 1 };
const thresholdFor = (key) => {
  if (key.endsWith('.rh')) return THRESHOLD.rh;
  if (key.endsWith('.remain')) return THRESHOLD.remain;
  return THRESHOLD.temp;
};

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export class Trends {
  #dir;
  #last = null;      // the values as last written
  #lastAt = 0;
  #sampledAt = 0;
  #writing = null;
  #prunedOn = null;

  constructor({ dataDir }) {
    this.#dir = path.join(dataDir || './data', 'trends');
  }

  // Everything worth a line, flattened to one map of series key -> number. Keys name the thing
  // rather than its position, so a spool that moves slot keeps its own line on the chart.
  static sample(status) {
    const v = {};
    const put = (k, n) => {
      if (typeof n === 'number' && Number.isFinite(n)) v[k] = Math.round(n * 10) / 10;
    };
    for (const unit of status.ams || []) {
      put(`ams.${unit.id}.rh`, unit.humidity);
      put(`ams.${unit.id}.temp`, unit.temp);
      // Not a sensor, and deliberately not charted — trendMeta gives it no label, and the page
      // draws only the series it has a label for. It is here because humidity.js has to know
      // which hours of history a drying cycle ruined, and this log is the only record of it.
      put(`ams.${unit.id}.dry`, unit.drying ? 1 : 0);
      for (const tray of unit.trays || []) {
        if (!tray.empty) put(`tray.${unit.id}.${tray.id}.remain`, tray.remain);
      }
    }
    for (const e of status.tools?.extruders || []) {
      if (e.present) put(`noz.${e.position}`, e.temp?.now);
    }
    put('bed', status.bed?.now);
    put('chamber', status.chamber);
    return v;
  }

  // Called as often as you like; samples on its own schedule.
  async observe(status) {
    const now = Date.now();
    if (now - this.#sampledAt < SAMPLE_EVERY) return;
    this.#sampledAt = now;
    if (!status?.online) return;

    const v = Trends.sample(status);
    if (!Object.keys(v).length) return;

    const moved = this.#moved(v, now);
    if (!moved) return;
    await this.#append(now, v);
    this.#last = v;
    this.#lastAt = now;
  }

  #moved(v, now) {
    if (!this.#last) return true;
    if (now - this.#lastAt >= HEARTBEAT) return true;
    const keys = new Set([...Object.keys(v), ...Object.keys(this.#last)]);
    for (const k of keys) {
      const a = this.#last[k];
      const b = v[k];
      // A reading appearing or disappearing is itself news — a spool loaded or an AMS unplugged.
      if (a == null || b == null) return true;
      if (Math.abs(a - b) >= thresholdFor(k)) return true;
    }
    return false;
  }

  async #append(t, v) {
    // Serialise writes so two ticks cannot interleave inside one line.
    this.#writing = (this.#writing || Promise.resolve()).then(async () => {
      try {
        await fsp.mkdir(this.#dir, { recursive: true });
        await fsp.appendFile(path.join(this.#dir, `${dayOf(t)}.jsonl`), `${JSON.stringify({ t, v })}\n`);
        await this.#prune();
      } catch { /* a sensor log is not worth failing a request over */ }
    });
    return this.#writing;
  }

  // Whole days at a time, once a day.
  async #prune() {
    const today = dayOf(Date.now());
    if (this.#prunedOn === today) return;
    this.#prunedOn = today;
    const cutoff = dayOf(Date.now() - RETAIN_DAYS * 86_400_000);
    for (const f of await fsp.readdir(this.#dir).catch(() => [])) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && m[1] < cutoff) await fsp.rm(path.join(this.#dir, f), { force: true });
    }
  }

  // The recorded history for the last `hours`, as { key: [[t, value], …] }, thinned to at most
  // MAX_POINTS a series. Thinning keeps the last real reading in each bucket rather than
  // averaging, so every point drawn is a value the printer actually reported.
  async read(hours) {
    const to = Date.now();
    const from = to - Math.max(1, hours) * 3_600_000;
    const series = new Map();

    for (let d = new Date(from); d.getTime() <= to + 86_400_000; d = new Date(d.getTime() + 86_400_000)) {
      const file = path.join(this.#dir, `${dayOf(d.getTime())}.jsonl`);
      let text;
      try {
        text = await fsp.readFile(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue; // a line torn by a power cut
        }
        if (!row || row.t < from || row.t > to) continue;
        for (const [k, value] of Object.entries(row.v || {})) {
          if (typeof value !== 'number') continue;
          if (!series.has(k)) series.set(k, []);
          series.get(k).push([row.t, value]);
        }
      }
    }

    const out = {};
    const bucket = Math.max(1, Math.floor((to - from) / MAX_POINTS));
    for (const [k, points] of series) {
      points.sort((a, b) => a[0] - b[0]);
      if (points.length <= MAX_POINTS) {
        out[k] = points;
        continue;
      }
      const thinned = [];
      let slot = -1;
      for (const p of points) {
        const b = Math.floor((p[0] - from) / bucket);
        if (b === slot) thinned[thinned.length - 1] = p; // last reading in the bucket
        else {
          thinned.push(p);
          slot = b;
        }
      }
      out[k] = thinned;
    }
    // The client needs this: after thinning, consecutive points can legitimately sit a bucket
    // apart, so a "gap in the data" has to be judged against the bucket rather than a fixed
    // number of minutes.
    return { from, to, bucket, series: out };
  }
}
