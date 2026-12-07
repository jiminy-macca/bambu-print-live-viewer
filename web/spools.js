// What was last in each AMS slot — so a slot the printer cannot read still says what is in it.
//
// The printer reads a spool's tag through the slot it sits in, and reports nothing at all when
// it cannot: no material, no colour, no remaining length, just an empty slot. That happens for
// an ordinary reason. A drying cycle turns the spools, so the filament has to come out of the
// feed path first, and from then until it goes back in the AMS has four slots it swears are
// empty and one reader that has gone quiet. The page would show four empty boxes and lose the
// one thing the reader wanted to know: what is in there.
//
// So every reading is written down against its slot, and a slot that has gone quiet is answered
// from memory. The answer is marked as remembered rather than read — see `remembered` below —
// because the two are not the same claim, and a page that shows them identically is lying about
// which one it has. What the printer currently reports is never overwritten by what is
// remembered: a real reading always wins, and a new spool in an old slot replaces the memory as
// soon as its tag is read.
//
// Memories are kept for a month and then dropped, which matches the sensor log's retention. A
// slot emptied for good would otherwise keep a ghost in it forever, and a month is long enough
// that any slot still in use has been read again by then.

import fsp from 'node:fs/promises';
import path from 'node:path';

const WRITE_EVERY = 60_000;
const KEEP_FOR = 30 * 86_400_000;
// Spools only shrink while printing, so an unchanged reading is the normal case and a changed
// one is worth saving. Below this the reading is just the gauge dithering.
const REMAIN_STEP = 1;

export class Spools {
  #file;
  #slots = new Map(); // "unit/slot" -> { material, colour, remain, seenAt }
  #loaded = null;
  #dirty = false;
  #wroteAt = 0;
  #writing = null;

  constructor({ dataDir }) {
    this.#file = path.join(dataDir || './data', 'spools.json');
    // Started in the constructor so a slot that is quiet at startup is answered from the file
    // rather than reading as empty for the first couple of seconds.
    this.#load();
  }

  static #key(unitId, trayId) {
    return `${unitId}/${trayId}`;
  }

  async #load() {
    if (this.#loaded) return this.#loaded;
    this.#loaded = (async () => {
      try {
        const raw = JSON.parse(await fsp.readFile(this.#file, 'utf8'));
        if (raw?.v !== 1 || !raw.slots) return;
        const cutoff = Date.now() - KEEP_FOR;
        for (const [key, s] of Object.entries(raw.slots)) {
          const seenAt = Number(s?.at);
          if (!Number.isFinite(seenAt) || seenAt < cutoff) continue;
          if (typeof s.m !== 'string' || !s.m) continue;
          this.#slots.set(key, {
            material: s.m,
            colour: typeof s.c === 'string' ? s.c : null,
            remain: Number.isFinite(Number(s.r)) ? Number(s.r) : null,
            seenAt,
          });
        }
      } catch { /* no file yet, or a damaged one: the printer is the source of truth anyway */ }
    })();
    return this.#loaded;
  }

  // Write down whatever the printer can currently read. A slot it cannot read is left alone:
  // silence is not evidence that the slot is empty, which is the whole point of this file.
  async observe(status) {
    if (!status?.online || !Array.isArray(status.ams)) return;
    await this.#load();

    const now = Date.now();
    for (const unit of status.ams) {
      for (const tray of unit.trays || []) {
        if (tray.empty || !tray.material) continue;
        const key = Spools.#key(unit.id, tray.id);
        const known = this.#slots.get(key);
        const remain = typeof tray.remain === 'number' ? tray.remain : null;
        const changed = !known
          || known.material !== tray.material
          || known.colour !== (tray.colour || null)
          || (known.remain == null) !== (remain == null)
          || (remain != null && Math.abs(known.remain - remain) >= REMAIN_STEP);
        // seenAt moves on every reading, changed or not — it is the answer to "when did the
        // printer last actually see this?", which is the only thing that makes a remembered
        // spool judgeable. An unchanged reading is not worth a disk write on its own, though,
        // so it updates in memory and waits for the next change to be saved with it.
        this.#slots.set(key, {
          material: tray.material,
          colour: tray.colour || null,
          remain,
          seenAt: now,
        });
        if (changed) this.#dirty = true;
      }
    }

    if (!this.#dirty || this.#writing || now - this.#wroteAt < WRITE_EVERY) return;
    this.#wroteAt = now;
    this.#dirty = false;
    this.#writing = this.#save().finally(() => { this.#writing = null; });
    await this.#writing;
  }

  async #save() {
    const cutoff = Date.now() - KEEP_FOR;
    const slots = {};
    for (const [key, s] of this.#slots) {
      if (s.seenAt < cutoff) {
        this.#slots.delete(key);
        continue;
      }
      slots[key] = { m: s.material, c: s.colour, r: s.remain, at: s.seenAt };
    }
    const body = JSON.stringify({ v: 1, slots }, null, 1);
    await fsp.mkdir(path.dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, this.#file);
  }

  // The AMS units as the printer reports them, with each unreadable slot carrying what was last
  // read from it under `remembered`. The slot's own fields are left exactly as the printer gave
  // them — still empty, still null — so nothing downstream can mistake a memory for a reading;
  // a caller that wants to show one has to reach into `remembered` and say so.
  recall(units) {
    if (!Array.isArray(units)) return units;
    const cutoff = Date.now() - KEEP_FOR;
    return units.map((unit) => ({
      ...unit,
      trays: (unit.trays || []).map((tray) => {
        if (!tray.empty) return tray;
        const s = this.#slots.get(Spools.#key(unit.id, tray.id));
        if (!s || s.seenAt < cutoff) return tray;
        return {
          ...tray,
          remembered: {
            material: s.material,
            colour: s.colour,
            remain: s.remain,
            seenAt: s.seenAt,
          },
        };
      }),
    }));
  }
}
