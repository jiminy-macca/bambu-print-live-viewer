// The sliced plate's pictures, pulled off the printer's SD card.
//
// Every .3mf is a zip, and the slicer puts these inside it:
//   Metadata/plate_<n>.png        the render of the plate — what the page shows
//   Metadata/plate_<n>_small.png  the same, smaller
//   Metadata/top_<n>.png          a top-down view of the plate
//   Metadata/pick_<n>.png         the colour-coded footprint used to pick parts to skip
// Any of them can be had by changing WANTED; only the first is served today.
//
// **This only works for prints started from the SD card.** FTPS exposes the SD card and
// nothing else — no /cache, no .3mf for a cloud job, whose file lives in internal storage
// (print.gcode_file is /data/Metadata/plate_1.gcode) where FTP cannot reach. For a cloud print
// there is simply no picture to fetch and the page carries on without one.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Ftps } from './ftps.js';
import { readEntry } from './zip.js';

const WANTED = (plate) => `Metadata/plate_${plate}.png`;

export class Thumbnails {
  #opts;
  #dir;
  #memo = new Map(); // job key → absolute path, or null when there is nothing to be had
  #busy = new Map(); // job key → in-flight promise, so viewers don't stampede the printer

  constructor({ host, accessCode, fingerprint, dataDir }) {
    this.#opts = { host, accessCode, fingerprint };
    this.#dir = dataDir ? path.join(dataDir, 'thumbs') : '';
    if (this.#dir) fs.mkdirSync(this.#dir, { recursive: true });
  }

  // Resolves to a file path, or null. Never throws: a missing picture is normal.
  async forJob(status) {
    const key = status?.jobKey;
    if (!key || !this.#dir || !this.#opts.host) return null;
    if (this.#memo.has(key)) return this.#memo.get(key);
    if (this.#busy.has(key)) return this.#busy.get(key);

    const job = this.#fetch(key, status)
      .catch((err) => {
        console.log(`[thumbnail] ${err.message}`);
        return null;
      })
      .then((result) => {
        this.#memo.set(key, result); // remember misses too, so we ask the printer once
        this.#busy.delete(key);
        if (this.#memo.size > 40) this.#memo.delete(this.#memo.keys().next().value);
        return result;
      });

    this.#busy.set(key, job);
    return job;
  }

  async #fetch(key, status) {
    const cached = path.join(this.#dir, `${key.replace(/[^\w.-]/g, '_')}.png`);
    try {
      await fsp.access(cached);
      return cached; // already pulled for this job
    } catch { /* not fetched yet */ }

    const ftp = new Ftps({
      host: this.#opts.host,
      user: 'bblp',
      pass: this.#opts.accessCode,
      fingerprint: this.#opts.fingerprint,
    });

    try {
      await ftp.connect();
      const file = await this.#findModel(ftp, status);
      if (!file) return null; // an SD card with no matching .3mf: a cloud print, most likely

      const archive = await ftp.get(file);
      const plate = Number(status.plate) || 1;
      // Fall back to any plate render rather than giving up if the plate number is off.
      const png =
        readEntry(archive, WANTED(plate)) ||
        readEntry(archive, (name) => /^Metadata\/plate_\d+\.png$/.test(name));
      if (!png) return null;

      await fsp.writeFile(cached, png);
      console.log(`[thumbnail] took ${WANTED(plate)} from ${file} (${png.length} bytes)`);
      return cached;
    } finally {
      await ftp.close();
    }
  }

  // The printer names the gcode, not the 3mf, and for a cloud job names a path FTP cannot see.
  // So: look for a .3mf on the card whose name matches the job, and failing that take the most
  // recently written one — which on a printer that has just been told to print from the card
  // is almost always the right file.
  async #findModel(ftp, status) {
    let entries;
    try {
      entries = await ftp.list('/');
    } catch {
      return null;
    }
    const models = entries.filter((e) => !e.isDir && /\.3mf$/i.test(e.name));
    if (!models.length) return null;

    const tidy = (s) => String(s || '').toLowerCase().replace(/\.(3mf|gcode)$/i, '').replace(/[^a-z0-9]/g, '');
    const wanted = tidy(status.job);
    const byName = wanted && models.find((m) => tidy(m.name) === wanted);
    if (byName) return `/${byName.name}`;

    const loose = wanted && models.find((m) => tidy(m.name).includes(wanted) || wanted.includes(tidy(m.name)));
    return `/${(loose || models[models.length - 1]).name}`;
  }
}
