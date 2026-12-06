// Total print time — an odometer, because the printer does not keep one.
//
// The only cumulative counter anywhere in the data is device.nozzle.info[].p_t: seconds of
// printing, counted per hotend. Nothing reports a machine total, and asking for one is not an
// option either — every command in the `print` namespace comes back "mqtt message verify
// failed" (err 84033543) over a LAN connection, signed-cloud-only, whether or not a statistics
// command exists behind it.
//
// Summing the hotends fitted right now is nearly the answer. It is wrong in one way that
// matters: the counter belongs to the hotend, not to the machine, so taking one out of the bay
// makes the total go DOWN, which is not a thing an odometer does. So each hotend's figure is
// written down against its serial, and the total is the sum over every hotend this printer has
// ever reported — those in the bay, the one on the carriage, and any now in a drawer.
//
// Each serial's own figure only ever rises. A counter that resets keeps its high-water mark
// rather than dragging the total backwards, and a genuinely new hotend arrives with a new
// serial and starts from nothing.
//
// What it cannot know is what the printer did before this service first saw it — but p_t does,
// which is the whole reason the odometer is built on it rather than on observed jobs.

import fsp from 'node:fs/promises';
import path from 'node:path';

// The file only matters for hotends that have left the machine; for everything else the
// printer is still the source of truth, so a lazy write loses nothing worth having.
const WRITE_EVERY = 60_000;

export class Odometer {
  #file;
  #hotends = new Map(); // serial -> { seconds, diameter, type }
  #loaded = null;
  #dirty = false;
  #wroteAt = 0;
  #writing = null;

  constructor({ dataDir }) {
    this.#file = path.join(dataDir || './data', 'odometer.json');
    // Started here so the total is whole by the time anything asks for it, rather than
    // climbing from zero for the first couple of seconds after a restart.
    this.#load();
  }

  async #load() {
    if (this.#loaded) return this.#loaded;
    this.#loaded = (async () => {
      try {
        const raw = JSON.parse(await fsp.readFile(this.#file, 'utf8'));
        if (raw?.v !== 1 || !raw.hotends) return;
        for (const [serial, h] of Object.entries(raw.hotends)) {
          const seconds = Number(h?.s);
          if (!Number.isFinite(seconds) || seconds < 0) continue;
          this.#hotends.set(serial, { seconds, diameter: h.d ?? null, type: h.t ?? null });
        }
      } catch { /* no file yet, or a damaged one: start from what the printer says */ }
    })();
    return this.#loaded;
  }

  // Every hotend in a status, by serial. The dock in use carries the details of the hotend
  // that came out of it — the same one that is on the carriage — so this must dedupe, or that
  // hotend's hours would be counted twice.
  static #hotendsIn(status) {
    const found = new Map();
    const take = (t) => {
      if (!t?.serial || typeof t.printSeconds !== 'number') return;
      if (!found.has(t.serial)) found.set(t.serial, t);
    };
    for (const e of status.tools?.extruders || []) take(e);
    for (const b of status.tools?.bay || []) take(b);
    return found;
  }

  async observe(status) {
    if (!status?.online || !status.tools) return;
    await this.#load();

    for (const [serial, t] of Odometer.#hotendsIn(status)) {
      const known = this.#hotends.get(serial);
      // Only ever upwards: a counter that goes backwards is a reset, not time un-printed.
      if (known && t.printSeconds <= known.seconds) {
        if (known.diameter !== t.diameter || known.type !== t.type) {
          known.diameter = t.diameter;
          known.type = t.type;
          this.#dirty = true;
        }
        continue;
      }
      this.#hotends.set(serial, { seconds: t.printSeconds, diameter: t.diameter, type: t.type });
      this.#dirty = true;
    }

    const now = Date.now();
    if (!this.#dirty || this.#writing || now - this.#wroteAt < WRITE_EVERY) return;
    this.#wroteAt = now;
    this.#dirty = false;
    this.#writing = this.#save().finally(() => { this.#writing = null; });
    await this.#writing;
  }

  async #save() {
    const hotends = {};
    for (const [serial, h] of this.#hotends) {
      hotends[serial] = { s: h.seconds, d: h.diameter, t: h.type };
    }
    const body = JSON.stringify({ v: 1, hotends }, null, 1);
    await fsp.mkdir(path.dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, this.#file);
  }

  // The total, plus where each contribution came from. Serials stay here: the page has no use
  // for them, and the figure reads the same without.
  read(status) {
    const here = new Map();
    for (const e of status?.tools?.extruders || []) if (e.serial) here.set(e.serial, `${e.side} extruder`);
    for (const b of status?.tools?.bay || []) {
      // The dock in use is empty — its hotend is on the carriage, and named as such above.
      if (b.serial && !b.inUse && !here.has(b.serial)) here.set(b.serial, `Slot ${b.slot}`);
    }

    let seconds = 0;
    const hotends = [];
    for (const [serial, h] of this.#hotends) {
      seconds += h.seconds;
      hotends.push({ seconds: h.seconds, diameter: h.diameter, where: here.get(serial) || null });
    }
    hotends.sort((a, b) => b.seconds - a.seconds);
    return { seconds, hotends };
  }
}
