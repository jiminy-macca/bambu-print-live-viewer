// The printer's own timelapse videos, matched to the prints that made them.
//
// The H2C writes a timelapse to the SD card whenever the slicer asked for one, so these come off
// the card over FTPS exactly like a plate picture does — nothing is fetched from Bambu's cloud.
// While a print runs the file is a stub called "temp.video"; it is renamed to
// "video_<stamp>.mp4" only when the print ends, so a video appears in the history and never
// mid-print.
//
// Matching a video to a print is the whole problem here, and the filename is a trap. The clock
// that names these files is not the clock that timestamps them: on this printer the names run
// about 2h55m off real time, and the offset is not a timezone. The filesystem's modification
// time, read with MDTM, is accurate UTC and lands on the moment the print finished — measured
// against three known prints it was out by 1s, 1s and 4s. So videos are matched to prints by
// end time, and the names are treated as opaque labels.
//
// Videos are cached on disk on first watch rather than being streamed through from the card
// every time: it keeps the card out of the loop for a re-watch, and it is what lets the page
// seek, since serving a local file means honouring Range requests.

import fs from 'node:fs';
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
// The card is listed at most this often, however many people open the history.
const LIST_TTL = 60_000;
// What the cache is allowed to grow to. Videos run from well under a megabyte to about 20.
const KEEP = 12;
const MAX_BYTES = 400 << 20;

export class Timelapses {
  #opts;
  #dir;
  #listed = { at: 0, videos: [] };
  #listing = null;
  #pending = new Map();

  constructor({ host, accessCode, fingerprint, dataDir }) {
    this.#opts = { host, accessCode, fingerprint };
    this.#dir = path.join(dataDir || './data', 'timelapse');
  }

  async #ftps() {
    const { host, accessCode, fingerprint } = this.#opts;
    return new Ftps({ host, user: 'bblp', pass: accessCode, fingerprint }).connect();
  }

  // The card's finished videos, newest last, each with the real end time from MDTM.
  async #videos() {
    if (Date.now() - this.#listed.at < LIST_TTL) return this.#listed.videos;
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
        // A card that is busy or absent is not an error worth shouting about; the history simply
        // shows no videos. Remembered as empty so it is not retried on every request.
        this.#listed = { at: Date.now(), videos: [] };
        return [];
      } finally {
        await ftps?.close();
      }
    })().finally(() => { this.#listing = null; });
    return this.#listing;
  }

  // key -> video, for the prints given. Each video is claimed by at most one print: the pairs are
  // taken in order of how well they agree, so a near-miss cannot steal a video from the print it
  // actually belongs to.
  async index(prints) {
    const videos = await this.#videos();
    const out = new Map();
    if (!videos.length) return out;

    const pairs = [];
    for (const p of prints) {
      if (!p.key || !p.endedAt) continue;
      for (const v of videos) {
        const off = Math.abs(v.endedAt - p.endedAt);
        if (off <= TOLERANCE) pairs.push({ key: p.key, v, off });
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

  // The video for one print, fetched to the cache if it is not there yet. null if that print has
  // no video — which is the normal answer for a print sliced without one.
  async file(key, prints) {
    const video = (await this.index(prints)).get(key);
    if (!video) return null;
    return this.#ensure(video.name, `${DIR}/${video.name}`, video.bytes);
  }

  // The card writes a still for each video beside it, which makes a poster frame for the player.
  async poster(key, prints) {
    const video = (await this.index(prints)).get(key);
    if (!video) return null;
    const jpg = video.name.replace(/\.mp4$/i, '.jpg');
    return this.#ensure(jpg, `${DIR}/thumbnail/${jpg}`, 0);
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
    } catch { /* not cached yet */ }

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

  // Oldest first out of the cache, by count and by total size. The card keeps the originals, so
  // anything dropped here comes back on the next watch.
  async #prune() {
    let files;
    try {
      files = await fsp.readdir(this.#dir);
    } catch {
      return;
    }
    const stats = [];
    for (const f of files) {
      if (f.endsWith('.part')) continue;
      try {
        const st = await fsp.stat(path.join(this.#dir, f));
        if (st.isFile()) stats.push({ f, mtime: st.mtimeMs, size: st.size });
      } catch { /* vanished under us */ }
    }
    // Videos count against the limits; the posters beside them are a few kilobytes each.
    const videos = stats.filter((s) => s.f.toLowerCase().endsWith('.mp4')).sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    const doomed = [];
    videos.forEach((v, i) => {
      total += v.size;
      if (i >= KEEP || total > MAX_BYTES) doomed.push(v.f);
    });
    for (const f of doomed) {
      await fsp.rm(path.join(this.#dir, f), { force: true });
      await fsp.rm(path.join(this.#dir, f.replace(/\.mp4$/i, '.jpg')), { force: true });
    }
  }
}
