// What a warning code actually means, in words.
//
// The printer reports a fault as two 32-bit words and nothing else. Assembled the way Bambu
// assemble them that is an HMS code — 0300_9600_0003_0001 — which is an excellent thing to
// search for and a useless thing to read. Anyone standing in front of the machine gets a
// sentence on its screen; anyone reading this page got the number.
//
// Bambu publish the sentences. `https://e.bambulab.com/query.php?lang=en` returns every HMS
// code and every print-error code with its text, and it is the same source their own software
// reads. A copy lives in hms-codes.json.gz beside this file: about 2,000 HMS codes and 500
// error codes, 33 KB gzipped, inflated once at startup. Vendored rather than fetched so the
// page explains a fault even with no route to the internet, which is the whole point of a
// LAN-only viewer.
//
// It is a snapshot, so it goes stale as Bambu document new codes — which is exactly where this
// machine sits, being newer than most of the list. So the file can also be refreshed into
// DATA_DIR at runtime, weekly, with the vendored copy as the floor: the two are merged rather
// than swapped, a failed fetch changes nothing, and HMS_REFRESH=false turns the whole thing
// off. Merged, because Bambu withdraw codes as well as add them — see #merge.
//
// What this does NOT do any more is link to the wiki. The page used to send people to
// wiki.bambulab.com/en/h2/troubleshooting/hmscode/<code>, which 404s for every code there is —
// only the /en/x1/ path serves those pages at all. And even on that path most codes have no
// page: of five documented codes spot-checked, one resolved and four 404d. A deep link that is
// usually wrong is worse than no link, so the text is shown in the page and the only link left
// is a wiki search, which at least always lands somewhere.

import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const VENDORED = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hms-codes.json.gz');
const SOURCE = 'https://e.bambulab.com/query.php?lang=en';
const REFRESH_EVERY = 7 * 86_400_000;
// Bambu's list is about 320 KB of JSON. Anything far past that is not the list.
const MAX_DOWNLOAD = 4 * 1024 * 1024;

// Codes this machine has shown that Bambu do not publish a word about. The H2C is newer than
// the list, and a code missing from it is not a code the printer will not raise.
//
// These are transcribed from Bambu's own software — the printer's screen, or their app, both of
// which have a sentence even when the published list does not. They are marked as read off the
// machine rather than published — a different claim, made in a different place, and the page
// says which one it is showing.
//
// These also make the case for never guessing a code's meaning from its neighbours. 9600 is the
// only module in Bambu's entire list with a published front-door code, and 9600 here is the
// chamber one; the door is A700, which appears nowhere in the list at all. Reading the module
// across would have got both of them exactly the wrong way round. Module 2500 below is worse
// still: Bambu's list has no 2500 code of any kind, and nothing in it mentions an eddy current
// sensor, so there was nothing to read across from in the first place.
const OBSERVED = {
  // Both read off this H2C's screen on 2026-12-22, mid-print, chamber at 40°C.
  '0300960000030001': 'The chamber temperature is high or air filtration is enabled. The system '
    + 'has automatically increased exhaust fan speed and noise may rise. If filtration is not '
    + 'enabled, open the front door/top cover or lower the ambient temperature.',
  '0300A70000030001': 'Front door open. Please stay safe while printing. Adjust door behavior '
    + 'in Settings > Print Options.',
  // Raised 2026-12-27 and transcribed from Bambu's own app rather than the printer's screen.
  // The eddy current sensor is how the toolhead finds the bed, so this one is worth acting on:
  // it is fatal severity, and it names the extruder that was printing at the time.
  '030025000001000C': 'An anomalous jump in the right extruder eddy current sensor data has '
    + 'been detected, potentially caused by poor sensor contact or a faulty sensor.',
};

// The low half of the second word. 1, 2 and 3 are all that appear across the whole list — 670,
// 1217 and 134 codes respectively — so there is no fourth level to handle.
const SEVERITY = { 1: 'fatal', 2: 'serious', 3: 'minor' };

export const severityOf = (code) => SEVERITY[(code >>> 0) >>> 16] || null;

export class HmsCodes {
  #file;
  #refresh;
  #table = { ver: '0', hms: {}, err: {} };
  #loaded = null;
  #checkedAt = 0;
  #fetching = false;

  constructor({ dataDir, refresh = true } = {}) {
    this.#file = path.join(dataDir || './data', 'hms-codes.json.gz');
    this.#refresh = refresh;
    this.#loaded = this.#load();
  }

  static #read(file) {
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
    if (!raw || typeof raw.hms !== 'object' || !raw.hms) throw new Error('not a code table');
    return { ver: String(raw.ver || '0'), hms: raw.hms, err: raw.err || {} };
  }

  // Newer never simply replaces older. Bambu's list is not only added to: the 2026-12-26
  // release dropped 21 codes the 2026-12-21 one explained, including every chamber heater and
  // heatbed acceleration sensor fault — on a machine with a heated chamber. A code they stop
  // publishing is not a code the printer stops raising, so the two tables are merged and the
  // newer wording wins only where both have one. A withdrawn sentence is kept: a description
  // Bambu gave once beats a bare number forever.
  static #merge(older, newer) {
    return {
      ver: newer.ver > older.ver ? newer.ver : older.ver,
      hms: { ...older.hms, ...newer.hms },
      err: { ...older.err, ...newer.err },
    };
  }

  async #load() {
    // The vendored copy is the floor and must always load, so a truncated or rolled-back
    // download cannot make the page less able to explain itself than the day it was deployed.
    let vendored = null;
    let cached = null;
    try {
      vendored = HmsCodes.#read(VENDORED);
    } catch { /* if even this fails, codes simply go unexplained */ }
    try {
      cached = HmsCodes.#read(this.#file);
    } catch { /* nothing cached yet, which is the normal case */ }
    if (vendored && cached) {
      this.#table = cached.ver > vendored.ver
        ? HmsCodes.#merge(vendored, cached)
        : HmsCodes.#merge(cached, vendored);
    } else if (vendored || cached) {
      this.#table = vendored || cached;
    }
  }

  get version() {
    return this.#table.ver;
  }

  // Called as often as you like; goes to the network at most once a week.
  async maybeRefresh() {
    if (!this.#refresh || this.#fetching) return;
    const now = Date.now();
    if (now - this.#checkedAt < REFRESH_EVERY) return;
    this.#checkedAt = now;
    this.#fetching = true;
    try {
      await this.#download();
    } catch { /* the vendored copy still answers; a stale sentence beats a crash */ } finally {
      this.#fetching = false;
    }
  }

  async #download() {
    const res = await fetch(SOURCE, {
      signal: AbortSignal.timeout(20_000),
      // Nothing about this printer, this host or its owner goes out with the request. It asks
      // for a public list of error strings and that is all it is allowed to be.
      headers: { accept: 'application/json' },
      redirect: 'error',
    });
    if (!res.ok) return;
    const body = await res.text();
    if (body.length > MAX_DOWNLOAD) return;
    const data = JSON.parse(body)?.data;
    const hms = data?.device_hms?.en;
    const err = data?.device_error?.en;
    if (!Array.isArray(hms) || !hms.length) return;

    const pick = (list) => Object.fromEntries((list || [])
      .filter((e) => e?.ecode && typeof e.intro === 'string' && e.intro.trim())
      .map((e) => [String(e.ecode).toUpperCase(), e.intro.trim()]));
    const next = {
      ver: String(data.device_hms.ver || '0'),
      hms: pick(hms),
      err: pick(err),
    };
    if (!(next.ver > this.#table.ver)) return;
    // The union, not the download, is what gets kept — see #merge.
    const merged = HmsCodes.#merge(this.#table, next);

    await fsp.mkdir(path.dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await fsp.writeFile(tmp, zlib.gzipSync(JSON.stringify(merged), { level: 9 }));
    await fsp.rename(tmp, this.#file);
    this.#table = merged;
  }

  // The sentence for an HMS code, and where it came from — the two are not the same claim.
  describe(ecode) {
    if (!ecode) return { text: null, source: null };
    const key = String(ecode).toUpperCase();
    const published = this.#table.hms[key];
    if (published) return { text: published, source: 'bambu' };
    if (OBSERVED[key]) return { text: OBSERVED[key], source: 'observed' };
    return { text: null, source: null };
  }

  // print_error lives in its own namespace with its own list.
  describeError(ecode) {
    if (!ecode) return null;
    return this.#table.err[String(ecode).toUpperCase()] || null;
  }
}
