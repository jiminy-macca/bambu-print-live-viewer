// Every spool the printer has ever read, what is left on it, and where it has been.
//
// The AMS reports what is in each slot right now. That answers "what can I print with", and
// nothing else: move a spool to another slot and it looks like a new one, take it out and it
// vanishes, put a fresh one of the same colour in its place and nothing marks the changeover.
// This file keeps the other half — a spool as a thing with a history, independent of the hole
// it is sitting in.
//
// ## Telling one spool from another
//
// A Bambu spool carries an RFID tag, and the AMS reports the tag's own id (`tag_uid`) along
// with the uuid the printer keeps against it (`tray_uuid`). Those are the spool, not the slot,
// so a tagged spool is tracked exactly: it keeps its identity across slots, across AMS units,
// and across being taken out for a week. Both are recorded, the tag preferred, because a tag
// that reads but has no uuid is likelier than the reverse.
//
// A third-party spool has no tag and reports neither, so it has to be matched on what it looks
// like: the filament code, the colour, and — the part that does the real work — its level.
// Spools only ever shrink. So of the tagless records that are not currently sitting in another
// slot, the one this reading belongs to is the one whose last known level is at or just above
// what is being reported now. A reading that is HIGHER than the record by more than
// REPLACED_BY is not that spool at all, it is a new spool of the same kind — which is exactly
// what an auto-reload looks like when a run-out is swapped for a fresh one and the level jumps
// back to 100. See `#matchUntagged`.
//
// That matching is the weaker half of this file and it is marked as such: every spool carries
// `identified`, true when a tag named it and false when it was matched by appearance, so the
// page can say which claim it is making. Every spool here is a tagged one, so the fallback is
// reasoned from the field semantics rather than watched in the wild.
//
// ## Levels and what gets used
//
// `remain` is a whole-number percentage, so on a 1 kg spool one step is 10 g.
//
// The gauge is noisy. The AMS HT was watched reading 22, 25, 26 and 27 for one spool inside an
// hour while printing from it, so the level wanders both ways around the truth. Summing the
// downward steps would charge every one of those dips to the spool and quietly invent filament
// that was never extruded.
//
// So consumption is tracked against a **floor**: the lowest level this spool has ever shown.
// A reading below the floor is filament that has gone, and moves the floor down with it; a
// reading above it is noise and costs nothing. A spool oscillating between 22 and 27 is
// therefore charged once for the fall to 22, not once per dip. The level on display is still
// the latest reading, because that is what the printer currently believes.
//
// A floor on its own is not enough, because the AMS also reports a flat **0 while it is
// re-reading a tag** — which it does to every slot in a unit when any one of them is
// disturbed. Watched live: a spool read 97, then 0, then 92 twenty seconds later. Taken at
// face value that is 970 g off a 1 kg spool.
//
// Rate is no defence against it. Those three readings spanned twenty HOURS of the 97 standing
// still, so by any "could it physically have gone" test the fall had all the time it needed.
// What actually marks the 0 out is that it **does not persist**: it is gone by the next
// reading, where a real level stays put until the next one is printed away.
//
// So a large fall has to be confirmed. The first sighting is held as pending, and only once a
// later reading CONFIRM_AFTER on still agrees with it does it move the floor and get charged.
// A fall of MIN_DROP or less skips that and is taken at once, since ordinary printing arrives
// a point at a time and waiting on each would make the page lag the machine for no benefit.
// An unconfirmed fall is not shown either — the page would otherwise flash 0% at the moment
// the AMS is least sure of itself.
//
// Until a spool has had any consumption recorded, its floor follows the reading UP as well as
// down. A spool whose very first reading is one of those re-reading zeroes would otherwise
// have a floor of 0 forever, and never record using anything again.
//
// What this does NOT do is charge a spool for filament used while it was out of the machine.
// A spool that leaves at 40% and comes back at 25% has the difference recorded against the
// floor as if it had happened here, because there is no way to tell from this end whether it
// went through this printer or another one.
//
// History is thinned to one point per level change, plus one per move between slots, so a
// spool's line is as long as its life is eventful rather than as long as the uptime.
//
// ## Removing a spool
//
// A spool that has been used up or given away can be taken off the list, and nothing is
// destroyed when it is: the record is marked `removed` and kept. Three reasons. The page it
// sits behind is reachable from the internet, so a button that erased history would be an
// erasable history; a spool put back in the AMS proves the removal wrong, and un-marks itself
// on the next reading; and the grand totals would otherwise move backwards whenever somebody
// tidied up. Removed spools keep counting towards what has been used — that filament really
// did go through the machine — and stop counting towards what is on the shelf, which is the
// one number a removal is usually meant to correct.

import fsp from 'node:fs/promises';
import path from 'node:path';

const WRITE_EVERY = 60_000;
// A level this much above a record's floor is a different spool, not that spool refilled. It
// has to clear the gauge's own wandering — 5 points of it were seen on the AMS HT — and sit
// well below a fresh-spool jump, which lands at or near 100 from wherever the old one ran out.
// The cost of setting it too high is only on tagless spools, and only when one is swapped out
// while still nearly full; a tagged spool never takes this path.
const REPLACED_BY = 12;
// How far a reading may sit BELOW a record's last level and still be the same spool. A spool
// used in another printer, or spliced by hand, comes back lower; this is generous because the
// alternative — inventing a second record for a spool that simply went away and came back —
// is the worse mistake, and a tagged spool never takes this path at all.
const DRIFT_DOWN = 100;
// Points per spool. A spool is one point per level step, so a 1 kg spool run to nothing is
// about a hundred, and the rest is slot moves.
const MAX_POINTS = 400;
// Spools are kept far longer than the sensor log: the whole point is the ones NOT in the AMS.
const KEEP_FOR = 2 * 365 * 86_400_000;
const MAX_SPOOLS = 300;
// A fall of this many points or fewer is taken at once: that is what ordinary printing looks
// like, and holding it back would only make the page lag the machine.
const MIN_DROP = 3;
// A bigger fall has to still be there this much later before it counts. The re-reading zero
// was gone within twenty seconds; a level that is real does not go anywhere.
const CONFIRM_AFTER = 60_000;
// How far a confirming reading may sit from the one it confirms. The gauge dithers by a couple
// of points on the AMS HT, and two readings either side of the truth still agree that the
// truth is down there.
const CONFIRM_TOL = 3;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export class Stock {
  #file;
  #spools = new Map(); // key -> record
  #loaded = null;
  #dirty = false;
  #wroteAt = 0;
  #writing = null;
  #seq = 0;
  #now;

  // `now` exists so the time-dependent part of this file — whether a drop could physically
  // have happened yet — can be tested without waiting out the clock.
  constructor({ dataDir, now }) {
    this.#file = path.join(dataDir || './data', 'stock.json');
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#load();
  }

  async #load() {
    if (this.#loaded) return this.#loaded;
    this.#loaded = (async () => {
      try {
        const raw = JSON.parse(await fsp.readFile(this.#file, 'utf8'));
        if (![1, 2].includes(raw?.v) || !raw.spools) return;
        const migrate = raw.v === 1;
        const cutoff = this.#now() - KEEP_FOR;
        for (const [key, s] of Object.entries(raw.spools)) {
          const lastSeen = Number(s?.lastSeen);
          if (!Number.isFinite(lastSeen) || lastSeen < cutoff) continue;
          if (typeof s.material !== 'string' || !s.material) continue;
          this.#spools.set(key, {
            key,
            tag: typeof s.tag === 'string' ? s.tag : null,
            uuid: typeof s.uuid === 'string' ? s.uuid : null,
            identified: !!s.identified,
            material: s.material,
            type: typeof s.type === 'string' ? s.type : null,
            colour: typeof s.colour === 'string' ? s.colour : null,
            code: typeof s.code === 'string' ? s.code : null,
            sku: typeof s.sku === 'string' ? s.sku : null,
            weight: Number.isFinite(Number(s.weight)) ? Number(s.weight) : null,
            remain: Number.isFinite(Number(s.remain)) ? Number(s.remain) : null,
            floor: Number.isFinite(Number(s.floor)) ? Number(s.floor) : null,
            pending: null,
            used: Number.isFinite(Number(s.used)) ? Number(s.used) : 0,
            slot: typeof s.slot === 'string' ? s.slot : null,
            firstSeen: Number(s.firstSeen) || lastSeen,
            lastSeen,
            removed: Number(s.removed) || null,
            points: Array.isArray(s.points)
              ? s.points
                .filter((pt) => Array.isArray(pt) && Number.isFinite(Number(pt[0])))
                .slice(-MAX_POINTS)
                .map((pt) => [Number(pt[0]), pt[1] == null ? null : Number(pt[1]), pt[2] ?? null])
              : [],
          });
          if (migrate && Stock.#repair(this.#spools.get(key))) this.#dirty = true;
          const n = Number(String(key).split('#')[1]);
          if (Number.isFinite(n) && n >= this.#seq) this.#seq = n + 1;
        }
      } catch { /* no file yet, or a damaged one: it rebuilds from what the printer reports */ }
      // A migration writes itself back at once rather than waiting for the next reading, so
      // the file on disk stops claiming to be the version it no longer is.
      if (this.#dirty) {
        this.#dirty = false;
        this.#wroteAt = this.#now();
        await this.#save().catch(() => { /* read-only data dir: the repair still holds in memory */ });
      }
    })();
    return this.#loaded;
  }

  // Undo the damage done by versions 0.24 and 0.25, which believed the 0 the AMS reports while
  // re-reading a tag. A spool it hit is recognisable: a floor of 0 under a level that is
  // plainly not 0, which cannot happen any other way, since the floor is the lowest level ever
  // seen and a level only climbs back above it on a re-read.
  //
  // The history is the record of what was actually seen, so it can be replayed. Dropping the
  // zeroes and running the floor rule over what is left — charge from the first reading down to
  // the lowest seen since — gives back the figure the spool should have had. One spool here
  // went from 970 g used to 50, which is what 97% to 92% of a 1 kg spool really is.
  static #repair(spool) {
    if (!spool || spool.floor !== 0 || !(spool.remain > MIN_DROP)) return false;
    const kept = spool.points.filter((pt) => pt[1] !== 0);
    const levels = kept.map((pt) => pt[1]).filter((n) => Number.isFinite(n));
    if (!levels.length) return false;
    spool.points = kept;
    spool.floor = Math.min(...levels, spool.remain);
    spool.used = ((levels[0] - Math.min(...levels)) / 100) * (spool.weight || 1000);
    return true;
  }

  // A tagged spool's key never changes, so the tag is the key. A tagless one gets a counter,
  // because "PLA Basic in black" is a description of a product and may well name two spools.
  static #tagKey(tray) {
    if (tray.tag) return `t:${tray.tag}`;
    if (tray.uuid) return `u:${tray.uuid}`;
    return null;
  }

  static #family(tray) {
    return `${tray.code || tray.material || '?'}|${tray.colour || '?'}`;
  }

  // Which tagless record, if any, this reading continues. Candidates are the records of the
  // same kind and colour that are not currently accounted for by another slot; among those,
  // the one whose last level sits closest at or above this reading. A reading above the
  // record's level by more than REPLACED_BY is a different spool — the fresh one that an
  // auto-reload just swapped in — and matches nothing here.
  #matchUntagged(tray, slotKey, claimed) {
    const family = Stock.#family(tray);
    const remain = typeof tray.remain === 'number' ? tray.remain : null;
    let best = null;
    for (const s of this.#spools.values()) {
      if (s.identified || claimed.has(s.key)) continue;
      if (Stock.#family(s) !== family) continue;
      // A record already sitting in a different slot is that other spool, not this one.
      if (s.slot && s.slot !== slotKey && claimed.has(s.key)) continue;
      const level = s.floor ?? s.remain;
      if (remain != null && level != null) {
        if (remain > level + REPLACED_BY) continue;
        if (remain < level - DRIFT_DOWN) continue;
      }
      // Prefer the record already in this slot, then the closest level above the reading.
      const score = (s.slot === slotKey ? -1000 : 0)
        + (remain != null && level != null ? Math.abs(level - remain) : 50);
      if (!best || score < best.score) best = { spool: s, score };
    }
    return best?.spool || null;
  }

  // Read the AMS and bring every spool in it up to date. Slots the printer cannot read are
  // skipped entirely: a drying cycle makes every slot go quiet, and a spool is not gone just
  // because nothing can see it. Spools.recall's `remembered` is deliberately not used here —
  // a memory is not a reading, and a ledger built partly from its own past is a rumour.
  async observe(status) {
    if (!status?.online || !Array.isArray(status.ams)) return;
    await this.#load();

    const now = this.#now();
    const claimed = new Set();
    const present = new Set();

    for (const unit of status.ams) {
      for (const tray of unit.trays || []) {
        if (tray.empty || !tray.material) continue;
        const slotKey = `${unit.id}/${tray.id}`;
        const remain = typeof tray.remain === 'number' ? clamp(tray.remain, 0, 100) : null;

        let spool = null;
        const tagKey = Stock.#tagKey(tray);
        if (tagKey) {
          spool = this.#spools.get(tagKey) || null;
        } else {
          spool = this.#matchUntagged(tray, slotKey, claimed);
        }

        if (!spool) {
          const key = tagKey || `k:${Stock.#family(tray)}#${this.#seq++}`;
          spool = {
            key,
            tag: tray.tag || null,
            uuid: tray.uuid || null,
            identified: !!tagKey,
            material: tray.material,
            type: tray.type || null,
            colour: tray.colour || null,
            code: tray.code || null,
            sku: tray.sku || null,
            weight: tray.weight || null,
            remain,
            floor: remain,
            pending: null,
            used: 0,
            slot: slotKey,
            firstSeen: now,
            lastSeen: now,
            removed: null,
            points: [[now, remain, slotKey]],
          };
          this.#spools.set(key, spool);
          this.#dirty = true;
        } else {
          // Only a new low is filament that went through the nozzle, and only if the clock
          // says it could have gone. Anything above the floor is the gauge wandering, and
          // costs nothing — except while nothing has been used yet, when a higher reading is
          // taken as the truth about a spool that was first read mid-scan.
          let believable = remain != null;
          if (remain != null) {
            const charge = (to) => {
              const grams = ((spool.floor - to) / 100) * (spool.weight || tray.weight || 1000);
              spool.used += grams;
              spool.floor = to;
              spool.pending = null;
              this.#dirty = true;
            };
            if (spool.floor == null) {
              spool.floor = remain;
            } else if (remain >= spool.floor) {
              spool.pending = null;
              if (spool.used === 0 && remain > spool.floor) spool.floor = remain;
            } else if (spool.floor - remain <= MIN_DROP) {
              charge(remain);
            } else {
              const held = spool.pending;
              const agrees = held && Math.abs(held.remain - remain) <= CONFIRM_TOL;
              if (agrees && now - held.at >= CONFIRM_AFTER) {
                charge(remain);
              } else {
                // Either the first sighting of this fall, or one that disagrees with the last
                // sighting — which is what the re-reading zero does. Held, not believed.
                if (!agrees) spool.pending = { remain, at: now };
                believable = false;
              }
            }
          }
          const moved = spool.slot !== slotKey;
          const stepped = believable && spool.remain !== remain;
          if (moved || stepped) {
            spool.points.push([now, believable ? remain : spool.remain, slotKey]);
            if (spool.points.length > MAX_POINTS) spool.points.splice(0, spool.points.length - MAX_POINTS);
            this.#dirty = true;
          }
          // Everything the printer can read wins over what was written down, except the tag,
          // which a record keeps once it has one.
          spool.material = tray.material;
          spool.type = tray.type || spool.type;
          spool.colour = tray.colour || spool.colour;
          spool.code = tray.code || spool.code;
          spool.sku = tray.sku || spool.sku;
          spool.weight = tray.weight || spool.weight;
          spool.tag = spool.tag || tray.tag || null;
          spool.uuid = spool.uuid || tray.uuid || null;
          if (believable) spool.remain = remain;
          spool.slot = slotKey;
          spool.lastSeen = now;
          // Back in the machine, so it was not gone after all. A reading always beats a tidy-up.
          if (spool.removed) {
            spool.removed = null;
            this.#dirty = true;
          }
        }
        claimed.add(spool.key);
        present.add(spool.key);
      }
    }

    // A spool that is no longer in any slot keeps its level and its history; it just stops
    // being somewhere. Done after the loop so a spool that moved slots is not briefly homeless.
    for (const s of this.#spools.values()) {
      if (s.slot && !present.has(s.key)) {
        s.slot = null;
        this.#dirty = true;
      }
    }

    if (!this.#dirty || this.#writing || now - this.#wroteAt < WRITE_EVERY) return;
    this.#wroteAt = now;
    this.#dirty = false;
    this.#writing = this.#save().finally(() => { this.#writing = null; });
    await this.#writing;
  }

  async #save() {
    const cutoff = this.#now() - KEEP_FOR;
    const all = [...this.#spools.values()]
      .filter((s) => {
        if (s.lastSeen >= cutoff) return true;
        this.#spools.delete(s.key);
        return false;
      })
      .sort((a, b) => b.lastSeen - a.lastSeen);
    // If it ever grows past the cap, the ones dropped are those longest out of the machine.
    for (const s of all.slice(MAX_SPOOLS)) this.#spools.delete(s.key);

    const spools = {};
    for (const s of all.slice(0, MAX_SPOOLS)) {
      spools[s.key] = {
        tag: s.tag, uuid: s.uuid, identified: s.identified,
        material: s.material, type: s.type, colour: s.colour, code: s.code, sku: s.sku,
        weight: s.weight, remain: s.remain, floor: s.floor, used: Math.round(s.used),
        slot: s.slot, firstSeen: s.firstSeen, lastSeen: s.lastSeen, removed: s.removed,
        points: s.points,
      };
    }
    const body = JSON.stringify({ v: 2, spools }, null, 1);
    await fsp.mkdir(path.dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, this.#file);
  }

  // The ledger, loaded first so the dialog is not empty for the first minute after a restart.
  // Loaded spools come first, each with where it is; the rest follow by when they were last
  // seen. `names` maps an AMS id to what that unit is called, so the page need not know.
  // Take a spool off the list, or put it back. Nothing is deleted either way — see the note on
  // removal at the top. Returns false for a key that is not there, so a stale page cannot make
  // the server pretend it did something.
  async setRemoved(key, removed) {
    await this.#load();
    const spool = this.#spools.get(key);
    if (!spool) return false;
    const want = removed ? (spool.removed || this.#now()) : null;
    if (spool.removed === want) return true;
    spool.removed = want;
    this.#dirty = false;
    this.#wroteAt = this.#now();
    await this.#save();
    return true;
  }

  async read(names = {}) {
    await this.#load();
    const spools = [...this.#spools.values()]
      .map((s) => {
        const [unit, slot] = s.slot ? s.slot.split('/') : [null, null];
        return {
          key: s.key,
          identified: s.identified,
          material: s.material,
          type: s.type,
          colour: s.colour,
          code: s.code,
          sku: s.sku,
          weight: s.weight,
          remain: s.remain,
          used: Math.round(s.used),
          loaded: !!s.slot,
          unit: unit == null ? null : (names[unit] || `AMS ${unit}`),
          slot: slot == null ? null : Number(slot) + 1,
          firstSeen: s.firstSeen,
          lastSeen: s.lastSeen,
          removed: s.removed || null,
          moves: new Set(s.points.map((pt) => pt[2]).filter(Boolean)).size,
          points: s.points.map(([at, remain]) => [at, remain]),
        };
      })
      .sort((a, b) => (b.loaded ? 1 : 0) - (a.loaded ? 1 : 0) || b.lastSeen - a.lastSeen);

    const live = spools.filter((s) => !s.removed);
    return {
      spools: live,
      removed: spools.filter((s) => s.removed).sort((a, b) => b.removed - a.removed),
      // Grams, over every spool this has ever watched, removed ones included — the running
      // total of what has gone through the machine since the ledger started, not since the
      // printer was new. Taking a spool off the list does not un-print what it printed.
      used: spools.reduce((sum, s) => sum + s.used, 0),
      // What is on the shelf: everything with a level that has not been removed.
      stock: live.reduce((sum, s) => sum
        + (s.remain != null ? (s.remain / 100) * (s.weight || 1000) : 0), 0),
    };
  }
}
