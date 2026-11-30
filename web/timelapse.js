// The printer's own timelapse videos, matched to the prints that made them.
//
// The H2C writes a timelapse to the SD card whenever the slicer asked for one, so these come off
// the card over FTPS exactly like a plate picture does — nothing is fetched from Bambu's cloud.
// While a print runs the file is a stub called "temp.video"; it is renamed to
// "video_<stamp>.mp4" only when the print ends, so a video appears in the history and never
// mid-print.
//
// Videos are COLLECTED, not just cached. When a print ends the server fetches its video within
// the next few minutes and keeps it, so afterwards the page is served from disk and the card is
// not touched again. That matters because the card is the printer's own rotating store: its
// videos are not ours and will not be there forever, and the history outlives them. It also
// means the history still plays when the printer is off.
//
// Matching a video to a print is the whole problem here, and the filename is a trap. The clock
// that names these files is not the clock that timestamps them: on this printer the names run
// about 2h55m off real time, and the offset is not a timezone. The filesystem's modification
// time, read with MDTM, is accurate UTC and lands on the moment the print finished — measured
// against three known prints it was out by 1s, 1s and 4s. So videos are matched to prints by
// end time, and the names are treated as opaque labels.
//
// Serving from a local file is also what lets the page seek, since only a file on disk can
// answer Range requests sensibly.
//
// Videos are filed under the print's END TIME, not its job key. A print started without a cloud
// task behind it reports job_id "0", and every one of them reports the same "0" — so keying on
// that would file every LAN print's video under one entry and show the newest of them against
// all of them. The end time is unique to the millisecond and is already what the matching is
// built on.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { Ftps } from './ftps.js';

const DIR = '/timelapse';
// Only the finished recordings: skips "temp.video" (a print in progress) and the thumbnail dir.
const VIDEO_RE = /^video_[\w-]+\.mp4$/i;
// How far apart a video's end and a print's end may be and still be the same event. The observed
// error is a second or two; this is loose enough for a slow card flush and far tighter than the
// gap between two prints.
const TOLERANCE = 180_000;
// The card is listed at most this often when answering a question. Collection asks for a fresh
// listing instead, because it is specifically looking for a file that has just appeared.
const LIST_TTL = 60_000;
// How long after a print ends to keep trying to collect its video, and how many attempts. The
// file is renamed the moment the print finishes, so the first or second try normally has it;
// the rest of the window is for a card that is busy writing.
const COLLECT_WINDOW = 30 * 60_000;
const MAX_TRIES = 10;
// Fewer goes for a print that had already ended before the server started: this is a backfill
// of whatever is still on the card, not something worth retrying for half an hour.
const BACKFILL_TRIES = 2;
// What the store is allowed to grow to. The history keeps ten prints, so twelve videos always
// covers everything the page can show; the byte cap is a backstop against a run of long prints.
const KEEP = 12;
const MAX_BYTES = 1 << 30;

export class Timelapses {
  #opts;
  #dir;
  #indexFile;
  // end time (as a string) -> filename, for everything collected. Persisted, so a restart
  // does not forget.
  #have = new Map();
  #loaded = null;
  #listed = { at: 0, videos: [] };
  #listing = null;
  #pending = new Map();
  #tries = new Map();
  #collecting = false;

  constructor({ host, accessCode, fingerprint, dataDir }) {
    this.#opts = { host, accessCode, fingerprint };
    this.#dir = path.join(dataDir || './data', 'timelapse');
    this.#indexFile = path.join(this.#dir, 'index.json');
  }

  async #ftps() {
    const { host, accessCode, fingerprint } = this.#opts;
    return new Ftps({ host, user: 'bblp', pass: accessCode, fingerprint }).connect();
  }

  // What has been collected, checked against the files actually on disk so a hand-emptied
  // directory cannot leave the index claiming videos that are gone.
  async #load() {
    if (this.#loaded) return this.#loaded;
    this.#loaded = (async () => {
      let raw;
      try {
        raw = JSON.parse(await fsp.readFile(this.#indexFile, 'utf8'));
      } catch {
        return;
      }
      // Version 1 filed videos under the job key; anything without the marker is ignored and
      // re-filed under the end time instead. That costs one listing — the files themselves are
      // already on disk and are not fetched again.
      if (raw?.v !== 2 || !raw.byEnd) return;
      for (const [key, name] of Object.entries(raw.byEnd)) {
        if (typeof name !== 'string' || !VIDEO_RE.test(name)) continue;
        try {
          const st = await fsp.stat(path.join(this.#dir, name));
          if (st.size > 0) this.#have.set(key, name);
        } catch { /* collected once, since removed */ }
      }
    })();
    return this.#loaded;
  }

  async #save() {
    try {
      await fsp.mkdir(this.#dir, { recursive: true });
      await fsp.writeFile(
        this.#indexFile,
        JSON.stringify({ v: 2, byEnd: Object.fromEntries(this.#have) }, null, 1),
      );
    } catch { /* the videos are still there; the index rebuilds on the next collection */ }
  }

  // The card's finished videos, newest last, each with the real end time from MDTM.
  async #videos(fresh = false) {
    if (!fresh && Date.now() - this.#listed.at < LIST_TTL) return this.#listed.videos;
    // One listing at a time: a page opening in three tabs should not mean three FTPS sessions.
    if (this.#listing) return this.#listing;
    this.#listing = (async () => {
      if (!this.#opts.host) return [];
      let ftps;
      try {
        ftps = await this.#ftps();
        const names = (await ftps.list(DIR))
          .filter((e) => !e.isDir && VIDEO_RE.test(e.name))
          .map((e) => ({ name: e.name, bytes: e.size }));
        const videos = [];
        for (const v of names) {
          const endedAt = await ftps.mdtm(`${DIR}/${v.name}`);
          if (endedAt) videos.push({ ...v, endedAt: endedAt.getTime() });
        }
        videos.sort((a, b) => a.endedAt - b.endedAt);
        this.#listed = { at: Date.now(), videos };
        return videos;
      } catch {
        // A card that is busy, or a printer that is off, is not an error worth shouting about:
        // anything already collected still plays. Remembered as empty so it is not retried on
        // every request.
        this.#listed = { at: Date.now(), videos: [] };
        return [];
      } finally {
        await ftps?.close();
      }
    })().finally(() => { this.#listing = null; });
    return this.#listing;
  }

  // end time -> video on the card, for the prints given. Each video is claimed by at most one
  // print: the pairs are taken in order of how well they agree, so a near-miss cannot steal a
  // video from the print it actually belongs to.
  async index(prints, { fresh = false } = {}) {
    const videos = await this.#videos(fresh);
    const out = new Map();
    if (!videos.length) return out;

    const pairs = [];
    for (const p of prints) {
      if (!p.endedAt) continue;
      for (const v of videos) {
        const off = Math.abs(v.endedAt - p.endedAt);
        if (off <= TOLERANCE) pairs.push({ key: String(p.endedAt), v, off });
      }
    }
    pairs.sort((a, b) => a.off - b.off);
    const taken = new Set();
    for (const { key, v } of pairs) {
      if (out.has(key) || taken.has(v.name)) continue;
      out.set(key, v);
      taken.add(v.name);
    }
    return out;
  }

  // The end times already held locally. Answering the history from this means the common case
  // costs no FTPS session at all.
  async known() {
    await this.#load();
    return new Set(this.#have.keys());
  }

  // Called on a timer. Picks at most one print per call that has ended, has no video yet and is
  // still worth trying, and goes and gets it — one FTPS session at a time, never in parallel
  // with another.
  async collect(prints) {
    if (this.#collecting || !this.#opts.host) return;
    await this.#load();
    const now = Date.now();

    for (const p of prints) {
      if (!p.endedAt || this.#have.has(String(p.endedAt))) continue;
      const limit = now - p.endedAt <= COLLECT_WINDOW ? MAX_TRIES : BACKFILL_TRIES;
      const state = this.#tries.get(String(p.endedAt)) || { n: 0, next: 0 };
      if (state.n >= limit || now < state.next) continue;

      state.n += 1;
      // 10s, 20s, 40s … up to five minutes between goes.
      state.next = now + Math.min(300_000, 10_000 * 2 ** (state.n - 1));
      this.#tries.set(String(p.endedAt), state);

      this.#collecting = true;
      try {
        await this.#collectOne(p);
      } finally {
        this.#collecting = false;
      }
      return; // one per tick
    }
  }

  async #collectOne(print) {
    // A fresh listing, not the cached one: this is looking for a file that has just appeared.
    const id = String(print.endedAt);
    const video = (await this.index([print], { fresh: true })).get(id);
    if (!video) return;
    const file = await this.#ensure(video.name, `${DIR}/${video.name}`, video.bytes);
    if (!file) return;
    // Best effort — a missing poster frame costs nothing but a blank first frame.
    await this.#ensure(video.name.replace(/\.mp4$/i, '.jpg'), `${DIR}/thumbnail/${video.name.replace(/\.mp4$/i, '.jpg')}`, 0);
    this.#have.set(id, video.name);
    await this.#save();
  }

  // The video for one print. Served from the store when it is there, which is the normal case
  // once collection has run; otherwise fetched from the card now. null means this print has no
  // video, which is the right answer for one sliced without a timelapse.
  async file(id, prints) {
    return this.#local(id, prints, false);
  }

  async poster(id, prints) {
    return this.#local(id, prints, true);
  }

  async #local(key, prints, wantPoster) {
    await this.#load();
    const named = this.#have.get(key);
    if (named) {
      const name = wantPoster ? named.replace(/\.mp4$/i, '.jpg') : named;
      const local = path.join(this.#dir, name);
      try {
        const st = await fsp.stat(local);
        if (st.size > 0) return local;
      } catch { /* gone from the store; fall through and fetch it again */ }
    }
    const video = (await this.index(prints)).get(key);
    if (!video) return null;
    const name = wantPoster ? video.name.replace(/\.mp4$/i, '.jpg') : video.name;
    const remote = wantPoster ? `${DIR}/thumbnail/${name}` : `${DIR}/${name}`;
    const got = await this.#ensure(name, remote, wantPoster ? 0 : video.bytes);
    if (got && !wantPoster) {
      this.#have.set(key, video.name);
      await this.#save();
    }
    return got;
  }

  // Downloads once, however many requests arrive at once. Written to a temporary name and moved
  // into place, so a half-finished file is never served and an interrupted fetch leaves nothing
  // behind to be mistaken for a complete one.
  async #ensure(name, remote, bytes) {
    const local = path.join(this.#dir, name);
    try {
      const stat = await fsp.stat(local);
      if (stat.size > 0 && (!bytes || stat.size === bytes)) return local;
      await fsp.rm(local, { force: true }); // truncated by an earlier failure
    } catch { /* not held yet */ }

    if (this.#pending.has(name)) return this.#pending.get(name);
    const job = (async () => {
      if (!this.#opts.host) return null;
      await fsp.mkdir(this.#dir, { recursive: true });
      const tmp = `${local}.part`;
      let ftps;
      try {
        ftps = await this.#ftps();
        await ftps.getToFile(remote, tmp);
        await fsp.rename(tmp, local);
        await this.#prune();
        return local;
      } catch {
        await fsp.rm(tmp, { force: true });
        return null;
      } finally {
        await ftps?.close();
      }
    })().finally(() => { this.#pending.delete(name); });
    this.#pending.set(name, job);
    return job;
  }

  // Oldest first out of the store, by count and by total size. KEEP is larger than the ten
  // prints the history shows, so nothing still on the page is ever dropped.
  async #prune() {
    let files;
    try {
      files = await fsp.readdir(this.#dir);
    } catch {
      return;
    }
    const stats = [];
    for (const f of files) {
      if (f.endsWith('.part') || f === 'index.json') continue;
      try {
        const st = await fsp.stat(path.join(this.#dir, f));
        if (st.isFile()) stats.push({ f, mtime: st.mtimeMs, size: st.size });
      } catch { /* vanished under us */ }
    }
    // Videos count against the limits; the posters beside them are a few kilobytes each.
    const videos = stats.filter((s) => VIDEO_RE.test(s.f)).sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    const doomed = [];
    videos.forEach((v, i) => {
      total += v.size;
      if (i >= KEEP || total > MAX_BYTES) doomed.push(v.f);
    });
    if (!doomed.length) return;
    for (const f of doomed) {
      await fsp.rm(path.join(this.#dir, f), { force: true });
      await fsp.rm(path.join(this.#dir, f.replace(/\.mp4$/i, '.jpg')), { force: true });
    }
    const gone = new Set(doomed);
    for (const [key, name] of this.#have) if (gone.has(name)) this.#have.delete(key);
    await this.#save();
  }
}
