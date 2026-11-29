// The sliced plate's pictures, pulled off the printer's SD card.
//
// Every .3mf is a zip, and the slicer puts these inside it:
//   Metadata/plate_<n>.png        the render of the plate — what the page shows
//   Metadata/plate_<n>_small.png  the same, smaller
//   Metadata/top_<n>.png          a top-down view of the plate
//   Metadata/pick_<n>.png         the colour-coded footprint used to pick parts to skip
// Any of them can be had by changing WANTED; only the first is served today.
//
// There are two places the .3mf can be, and which one depends on how the job was started:
//
//   from the SD card — FTPS exposes the card and nothing else, so the file is right there.
//   from the cloud   — the card does not hold it at all (print.gcode_file points at internal
//                      storage, /data/Metadata/plate_1.gcode, where FTP cannot reach). But the
//                      printer publishes a presigned HTTPS URL to the job's own .3mf in
//                      print.url, so the picture is fetched from there instead, over ranged
//                      requests that read the plate PNG without downloading the whole archive.
//
// The cloud path is the only outbound request this service makes — everything else happens on
// the LAN. CLOUD_PLATE_FETCH=false turns it off and a cloud print then simply has no picture.
// The URL is a credential: it is never logged and never leaves the server. See httpzip.js.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Ftps } from './ftps.js';
import { readEntry } from './zip.js';
import { readRemoteEntry } from './httpzip.js';

const WANTED = (plate) => `Metadata/plate_${plate}.png`;

// Failures worth repeating. Anything else — a 403 from an expired signature, an archive with no
// plate picture — is settled on the first answer.
const RETRYABLE = /timed out|socket|ECONN|EAI_AGAIN|ETIMEDOUT|network|returned 5\d\d/i;
const MAX_TRIES = 4;

export class Thumbnails {
  #opts;
  #dir;
  #memo = new Map(); // job key → absolute path, or null when there is nothing to be had
  #busy = new Map(); // job key → in-flight promise, so viewers don't stampede the printer
  #tries = new Map(); // job key → attempts so far, for the retryable failures

  #cloudModel;
  #cloudFetch;

  // `cloudModel` is a function rather than a value because the presigned URL changes with every
  // job and must be read at the moment it is needed, not captured at startup.
  constructor({ host, accessCode, fingerprint, dataDir, cloudModel, cloudFetch = true }) {
    this.#opts = { host, accessCode, fingerprint };
    this.#cloudModel = typeof cloudModel === 'function' ? cloudModel : () => null;
    this.#cloudFetch = cloudFetch;
    this.#dir = dataDir ? path.join(dataDir, 'thumbs') : '';
    if (this.#dir) fs.mkdirSync(this.#dir, { recursive: true });
  }

  // Resolves to a file path, or null. Never throws: a missing picture is normal.
  async forJob(status) {
    const key = status?.jobKey;
    if (!key || !this.#dir) return null;
    if (this.#memo.has(key)) return this.#memo.get(key);
    if (this.#busy.has(key)) return this.#busy.get(key);

    const job = this.#fetch(key, status)
      .catch((err) => {
        console.log(`[thumbnail] ${err.message}`);
        // A signed URL that has aged out, or an archive with no picture in it, is final. A
        // timeout or a dropped connection is not, and for a cloud job there is only an hour to
        // get it, so those are worth another go rather than a permanent miss.
        return RETRYABLE.test(err.message) ? undefined : null;
      })
      .then((result) => {
        this.#busy.delete(key);
        if (result === undefined) {
          // Not yet: leave the memo alone so a later call tries again, up to a few times.
          const tries = (this.#tries.get(key) || 0) + 1;
          this.#tries.set(key, tries);
          if (tries >= MAX_TRIES) this.#memo.set(key, null);
          return null;
        }
        this.#memo.set(key, result); // remember misses too, so we ask the printer once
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

    // A cloud job's file is not on the card, so don't send the printer looking for it — and in
    // particular don't let #findModel's "most recent .3mf" fallback hand back a picture from
    // some earlier card print.
    const cloud = this.#cloudModel();
    if (cloud?.printType === 'cloud') {
      if (!this.#cloudFetch) return null;
      // print.url arrives in the job-start message and in no later push, so a server that
      // was not connected when the job began never sees it. Asking again costs nothing.
      if (!cloud.url) return undefined;
      return this.#fromCloud(cached, cloud.url, status);
    }

    if (!this.#opts.host) return null;
    return this.#fromCard(cached, status);
  }

  // The plate picture out of the presigned .3mf, read with ranged requests. The URL is kept out
  // of every log line here: it grants read access to the model for as long as it is valid.
  async #fromCloud(cached, url, status) {
    const plate = Number(status.plate) || 1;
    const png =
      (await readRemoteEntry(url, WANTED(plate))) ||
      (await readRemoteEntry(url, (name) => /^Metadata\/plate_\d+\.png$/.test(name)));
    if (!png) return null;

    await fsp.writeFile(cached, png);
    console.log(`[thumbnail] took ${WANTED(plate)} from the cloud model (${png.length} bytes)`);
    return cached;
  }

  async #fromCard(cached, status) {
    const ftp = new Ftps({
      host: this.#opts.host,
      user: 'bblp',
      pass: this.#opts.accessCode,
      fingerprint: this.#opts.fingerprint,
    });

    try {
      await ftp.connect();
      const file = await this.#findModel(ftp, status);
      if (!file) return null; // no .3mf on the card to match this job

      const archive = await ftp.get(file);
      const plate = Number(status.plate) || 1;
      // Fall back to any plate render rather than giving up if the plate number is off.
      const png =
        readEntry(archive, WANTED(plate)) ||
        readEntry(archive, (name) => /^Metadata\/plate_\d+\.png$/.test(name));
      if (!png) return null;

      await fsp.writeFile(cached, png);
      console.log(`[thumbnail] took ${WANTED(plate)} from the card: ${file} (${png.length} bytes)`);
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
