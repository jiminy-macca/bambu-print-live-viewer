// The printer camera page.
//
// Serves the static page and proxies the HLS stream from mediamtx (the "cam" service), which
// pulls the H2C's LAN camera over RTSPS. The browser only ever talks to this server, so the
// printer's access code never leaves the host and nothing needs CORS.
//
// No dependencies: plain node:http.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Printer } from './printer.js';
import { JobLog, historyPath } from './jobs.js';
import { Thumbnails } from './thumbnail.js';
import { Timelapses } from './timelapse.js';
import { Trends } from './trends.js';
import { Odometer } from './odometer.js';
import { Spools } from './spools.js';
import { HumidityWatch } from './humidity.js';
import { Stock } from './stock.js';
import { HmsCodes } from './hms.js';

export const VERSION = '0.25';

const PORT = Number(process.env.PORT || 3400);
// Where mediamtx serves HLS, and the path name inside it.
const CAM_HOST = process.env.CAM_HOST || 'cam';
const CAM_PORT = Number(process.env.CAM_PORT || 8888);
const CAM_PATH = process.env.CAM_PATH || 'h2c';

// The camera is only served while a job is on the bed. Set CAMERA_REQUIRES_JOB=false to watch
// an idle printer. This is enforced here rather than only in the page, so the gate holds for
// anyone who goes at the stream URL directly.
const REQUIRE_JOB = process.env.CAMERA_REQUIRES_JOB !== 'false';

const printer = new Printer({
  host: process.env.BAMBU_IP,
  accessCode: process.env.BAMBU_ACCESS_CODE,
  serial: process.env.BAMBU_SERIAL,
  fingerprint: process.env.BAMBU_CERT_SHA256,
  model: process.env.PRINTER_MODEL || 'Bambu Lab H2C',
}).start();

// Watches jobs go by whether anybody is looking or not, so the history is complete and a
// start time is pinned the moment a print begins.
const jobs = new JobLog({ path: historyPath() });

// The sliced plate's picture: off the SD card for a card print, and over HTTPS from the
// presigned URL the printer publishes for a cloud one — see thumbnail.js. A miss is normal and
// silent. cloudModel is passed as a function because that URL changes with every job, and it
// is read here rather than from status() so it never reaches the browser.
const thumbnails = new Thumbnails({
  host: process.env.BAMBU_IP,
  accessCode: process.env.BAMBU_ACCESS_CODE,
  fingerprint: process.env.BAMBU_CERT_SHA256,
  dataDir: process.env.DATA_DIR,
  cloudModel: () => printer.cloudModel(),
  cloudFetch: process.env.CLOUD_PLATE_FETCH !== 'false',
});
// The printer's own timelapse videos, off the same SD card. Collected as each print ends and
// kept, so the page plays them from here rather than from the card.
const timelapses = new Timelapses({
  host: process.env.BAMBU_IP,
  accessCode: process.env.BAMBU_ACCESS_CODE,
  fingerprint: process.env.BAMBU_CERT_SHA256,
  dataDir: process.env.DATA_DIR,
});

// What the sensors have been doing. The printer only ever reports "now", so the history has to
// be written down as it happens, whether anyone is watching or not.
const trends = new Trends({ dataDir: process.env.DATA_DIR });

// Total print time. The per-hotend counters are the only cumulative figures the printer keeps,
// and they leave with the hotend, so they are banked here by serial — see odometer.js.
const odometer = new Odometer({ dataDir: process.env.DATA_DIR });

// What was last in each AMS slot. A drying cycle means pulling the filament out, and a slot
// with nothing in the feed path reads as empty, so without this the page forgets what is in
// the machine exactly when someone is most likely to be wondering — see spools.js.
const spools = new Spools({ dataDir: process.env.DATA_DIR });

// Every spool the printer has ever read, tracked as a spool rather than as a slot: where it
// has been, what is left on it, and how much has gone through it — see stock.js.
const stock = new Stock({ dataDir: process.env.DATA_DIR });

// Whether any desiccant box is slowly losing its seal. Reads the sensor log rather than the
// printer: the answer is a day-long trend, and the printer only ever reports now.
const humidity = new HumidityWatch({ trends });

// The AMS as the page should see it: what the printer reports, plus what each unreadable slot
// last held. Every route that shows filament goes through here, so the remembered spool and
// the chart legend that names it cannot disagree.
const amsForPage = (status) => spools.recall(status.ams);

// What the printer's fault codes mean, in words. Vendored from Bambu's published list and
// optionally refreshed; see hms.js.
const hmsCodes = new HmsCodes({
  dataDir: process.env.DATA_DIR,
  refresh: process.env.HMS_REFRESH !== 'false',
});

// A warning the page can actually read: the code as before, with the sentence joined on and a
// note of where that sentence came from. A code nobody has published a word about keeps its
// number and says so, which is the honest version of the label that used to be blank.
const warningsForPage = (status) => (status.hms || []).map((h) => ({
  ...h,
  ...hmsCodes.describe(h.ecode),
}));

setInterval(() => {
  const status = printer.status();
  jobs.observe(status);
  // A cloud job's model URL is published once, in the job-start message, and lasts about an
  // hour. So fetch the plate picture as soon as the job appears rather than waiting for someone
  // to open the page — otherwise a print nobody watches in that hour loses its picture for
  // good. forJob memoises per job, so this is a no-op once it has an answer.
  if (status.active) thumbnails.forJob(status);
  // And collect the timelapse of any print that has just ended, whether it finished or failed.
  // The card is the printer's own rotating store, so a video left there is only borrowed; once
  // it is here the history keeps playing even when the printer is off. Cheap when there is
  // nothing to do, and it backs off by itself when there is.
  timelapses.collect(jobs.recent(10)).catch(() => { /* the card can wait */ });
  trends.observe(status).catch(() => { /* a sensor log is not worth a crash */ });
  odometer.observe(status).catch(() => { /* nor is the odometer */ });
  // Deliberately fed the printer's own reading, never the remembered one: a slot answered from
  // memory must not be written back as though it had been read again.
  spools.observe(status).catch(() => { /* nor the spool memory */ });
  // Same reasoning, and for the same reason reads the printer rather than the page's version.
  stock.observe(status).catch(() => { /* nor the filament ledger */ });
  humidity.refresh(status).catch(() => { /* nor the humidity watch */ });
  hmsCodes.maybeRefresh().catch(() => { /* nor a stale code table */ });
}, 2000).unref?.();

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// blob: is needed twice over for hls.js: it hands the <video> a MediaSource as a blob URL, and it
// runs its demuxer in a worker built from a blob.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' blob:; worker-src 'self' blob:; " +
    "media-src 'self' blob:; connect-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function send(res, status, body, headers = {}) {
  const isJson = body !== null && typeof body === 'object';
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isJson ? MIME['.json'] : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

// ---------------------------------------------------------------- static files

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  // Resolve and check it is still inside public/ (blocks ../ and absolute paths).
  const file = path.resolve(PUBLIC, rel);
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'forbidden');

  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return send(res, 404, 'not found');
  }
  if (!stat.isFile()) return send(res, 404, 'not found');

  const ext = path.extname(file);
  const tag = `"${stat.size.toString(36)}-${stat.mtimeMs.toString(36)}"`;
  if (req.headers['if-none-match'] === tag) {
    return res.writeHead(304, { ...SECURITY_HEADERS, ETag: tag }).end();
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    // The vendored library is immutable; everything else is re-checked each load.
    'Cache-Control': urlPath.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache',
    ETag: tag,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- HLS proxy

// /cam/<file> → http://cam:8888/<path>/<file>. The playlist's own references are relative, so
// the segments come back through here too.
//
// mediamtx gives each viewer an "hlsSession" cookie on the master playlist and refuses every
// later request without it ("session not found"), so the proxy is cookie-transparent: the
// browser's cookies go up, mediamtx's come back down. It also bounces a first request through a
// 302 to check cookies work at all; sending the query parameter it looks for skips that.
function proxyCam(req, res, urlPath) {
  const name = urlPath.slice('/cam/'.length);
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(name) || name.includes('..')) {
    return send(res, 400, 'bad request');
  }
  if (REQUIRE_JOB) {
    const s = printer.status();
    if (!s.active) {
      // 503 rather than 403: this is "not now", and hls.js treats it as a retryable network
      // error, which is exactly right — the page polls and starts the stream when a job begins.
      return send(res, 503, {
        error: s.online ? 'idle' : 'printer unreachable',
        state: s.state,
      });
    }
  }

  const sent = req.headers.cookie || '';
  const cookie = sent.includes('cookieCheck=') ? sent : [sent, 'cookieCheck=1'].filter(Boolean).join('; ');
  const https = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';

  const upstream = http.request(
    {
      host: CAM_HOST,
      port: CAM_PORT,
      path: `/${CAM_PATH}/${name}?cookieCheck=1`,
      method: 'GET',
      headers: { accept: req.headers.accept || '*/*', cookie },
      // The first viewer waits while mediamtx dials the printer (sourceOnDemandStartTimeout).
      timeout: 20_000,
    },
    (up) => {
      const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': up.headers['content-type'] || 'application/octet-stream',
        // Playlists change every segment. Segments have unique names, but they are session
        // -scoped, so they stay private to the browser rather than cacheable by the tunnel.
        'Cache-Control': name.endsWith('.m3u8') ? 'no-store' : 'private, max-age=30',
      };
      const setCookie = up.headers['set-cookie'];
      if (setCookie) {
        // mediamtx marks its cookie Secure/SameSite=None, which a browser drops when the page
        // came over plain HTTP (testing on the host, or over the LAN). Through a tunnel the
        // page is HTTPS and the flags are kept as they are.
        headers['Set-Cookie'] = https
          ? setCookie
          : setCookie.map((c) =>
              c.replace(/;\s*Secure/gi, '').replace(/;\s*Partitioned/gi, '').replace(/;\s*SameSite=None/gi, '; SameSite=Lax'),
            );
      }
      res.writeHead(up.statusCode || 502, headers);
      up.pipe(res);
    },
  );
  upstream.on('timeout', () => upstream.destroy(new Error('camera timed out')));
  upstream.on('error', (err) => {
    if (!res.headersSent) send(res, 503, { error: 'camera unavailable', detail: err.message });
    else res.destroy();
  });
  req.on('close', () => upstream.destroy());
  upstream.end();
}

// ---------------------------------------------------------------- who is watching
//
// Every open page polls /api/status every few seconds carrying a random id it keeps for the
// tab, so counting the ids seen lately counts the tabs actually watching. Nothing is stored
// about anyone: just an opaque id and the time it last asked, both forgotten within seconds of
// the tab closing. Browsers throttle timers in a backgrounded tab to about once a minute, so a
// tab somebody has put aside falls out of the window on its own, which is the behaviour we
// want anyway.

const VIEWER_TTL = 12_000;
const MAX_VIEWERS = 500; // a ceiling, so a flood of junk ids can't grow the map without bound
const viewers = new Map();

function noteViewer(id) {
  if (!id || !/^[A-Za-z0-9-]{8,64}$/.test(id)) return;
  if (!viewers.has(id) && viewers.size >= MAX_VIEWERS) return;
  viewers.set(id, Date.now());
}

function countViewers() {
  const cutoff = Date.now() - VIEWER_TTL;
  for (const [id, seen] of viewers) if (seen < cutoff) viewers.delete(id);
  return viewers.size;
}

// ---------------------------------------------------------------- the plate's picture

async function serveThumbnail(req, res) {
  const file = await thumbnails.forJob(printer.status());
  if (!file) return send(res, 404, { error: 'no picture for this job' });
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return send(res, 404, { error: 'no picture for this job' });
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME['.png'],
    'Content-Length': stat.size,
    // Tied to one job and never rewritten, so the browser may hold on to it.
    'Cache-Control': 'private, max-age=3600',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- timelapse videos
//
// Served from the local cache rather than piped through from the card, which is what makes Range
// requests possible — and a <video> that cannot be given byte ranges cannot be seeked.

const TIMELAPSE_PATH = /^\/api\/timelapse\/([A-Za-z0-9_-]{1,64})\.(mp4|jpg)$/;

async function serveMedia(req, res, file, type) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return send(res, 404, { error: 'not found' });
  }
  const total = stat.size;
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    // Tied to one finished print and never rewritten.
    'Cache-Control': 'private, max-age=86400',
  };

  const asked = (req.headers.range || '').trim();
  const unsatisfiable = () =>
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}` }).end();
  if (asked) {
    // One range only. Multipart ranges are legal and no browser asks a video for them.
    const m = /^bytes=(\d*)-(\d*)$/.exec(asked);
    if (!m || (m[1] === '' && m[2] === '')) return unsatisfiable();
    let start;
    let end;
    if (m[1] === '') {
      const back = Number(m[2]);
      if (!back) return unsatisfiable();
      start = Math.max(0, total - back);
      end = total - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
    }
    if (start > end || start >= total) return unsatisfiable();
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }

  res.writeHead(200, { ...headers, 'Content-Length': total });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// The first request for a video fetches it off the card, which takes a few seconds for a big
// one; the page asks with HEAD first so it can say so rather than appear to hang.
async function serveTimelapse(req, res, id, ext) {
  const prints = jobs.recent(10);
  const file = ext === 'mp4'
    ? await timelapses.file(id, prints)
    : await timelapses.poster(id, prints);
  if (!file) return send(res, 404, { error: 'no timelapse for this print' });
  return serveMedia(req, res, file, ext === 'mp4' ? MIME['.mp4'] : MIME['.jpg']);
}

// Which prints have a video. Answered from what has been collected, which costs nothing and is
// the normal case; the card is only consulted for a print whose video is not held yet, and then
// on a deadline, because an unreachable or busy printer must not leave the history dialog
// hanging. The listing carries on in the background when the deadline passes, and
// `cardChecked: false` tells the page to ask again in a moment rather than conclude there are
// no videos.
async function serveHistory(req, res) {
  const prints = jobs.recent(10);
  const held = await timelapses.known().catch(() => new Set());
  const missing = prints.some((p) => p.endedAt && !held.has(String(p.endedAt)));

  let index = null;
  if (missing) {
    index = await Promise.race([
      timelapses.index(prints).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 4000).unref?.()),
    ]);
  }
  return send(res, 200, {
    prints: prints.map((p) => {
      // Videos are addressed by end time: a print with no cloud task reports job_id "0", and
      // so does every other one, so the job key cannot tell two of them apart.
      const id = String(p.endedAt);
      return { ...p, video: held.has(id) || (index ? index.has(id) : false) };
    }),
    cardChecked: !missing || index !== null,
  });
}

// ---------------------------------------------------------------- sensor history

// Which chart each recorded series belongs to, and what to call it. Built from the printer's
// current state, so a spool reads as "AMS 2 Pro · PETG Basic" rather than "tray.0.2.remain";
// a series whose hardware has since been unplugged keeps its key as the label, which is ugly
// but honest.
//
// Humidity and temperature are deliberately separate charts. They share a time axis and
// nothing else, and putting two scales on one pair of axes is the surest way to imply a
// relationship that isn't there.
function trendMeta(status) {
  const meta = {};
  for (const unit of status.ams || []) {
    meta[`ams.${unit.id}.rh`] = { label: unit.name, group: 'humidity', unit: '%' };
    meta[`ams.${unit.id}.temp`] = { label: unit.name, group: 'amstemp', unit: '°C' };
    const many = (unit.trays || []).length > 1;
    for (const tray of unit.trays || []) {
      // The slot number only earns its place on a unit that has more than one, but without it
      // four spools of the same material are four identical legend entries.
      const where = many ? `${unit.name} · slot ${Number(tray.id) + 1} ` : `${unit.name} · `;
      // A slot being dried has no readable tag, so the spool it last held names its own line
      // rather than the line going anonymous for the length of the cycle.
      const material = tray.material || tray.remembered?.material;
      meta[`tray.${unit.id}.${tray.id}.remain`] = {
        label: material ? `${where}${material}` : where.replace(/ · $/, ''),
        group: 'filament',
        unit: '%',
      };
    }
  }
  for (const e of status.tools?.extruders || []) {
    if (e.present) meta[`noz.${e.position}`] = { label: `${e.side} hotend`, group: 'temps', unit: '°C' };
  }
  meta.bed = { label: 'Bed', group: 'temps', unit: '°C' };
  meta.chamber = { label: 'Chamber', group: 'temps', unit: '°C' };
  return meta;
}

async function serveTrends(req, res, query) {
  const hours = Math.min(720, Math.max(1, Number(query.get('hours')) || 24));
  const data = await trends.read(hours);
  const status = printer.status();
  return send(res, 200, {
    ...data,
    hours,
    meta: trendMeta({ ...status, ams: amsForPage(status) }),
  });
}

// ---------------------------------------------------------------- routing

// Whether this request came from the page itself rather than from somebody else's site.
// Browsers set Sec-Fetch-Site on every request and an Origin on every POST, and neither can be
// forged by script, so a request carrying neither is not a browser following our own page.
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin || !req.headers.host) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// A small JSON body, with a cap: nothing posted here is bigger than a key and a flag.
function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too big'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer((req, res) => {
  let urlPath;
  let query;
  try {
    const parsed = new URL(req.url, 'http://localhost');
    urlPath = decodeURIComponent(parsed.pathname);
    query = parsed.searchParams;
  } catch {
    return send(res, 400, 'bad request');
  }

  // The one thing on this server that writes: taking a spool off the stock list, or putting it
  // back. It changes a flag and destroys nothing — see stock.js — which is what makes it safe
  // enough to sit on a page anyone can reach.
  //
  // The guard here is against a DIFFERENT site making a visitor's browser post this, not
  // against the visitor: a page served to the public cannot tell its owner from anyone else
  // without a password, and this has none. Set one up at the proxy if that matters.
  if (req.method === 'POST' && urlPath === '/api/stock/removed') {
    if (!sameOrigin(req)) return send(res, 403, 'cross-site request');
    return readJson(req).then(
      (body) => {
        const key = typeof body?.key === 'string' ? body.key : null;
        if (!key) return send(res, 400, 'no spool named');
        return stock.setRemoved(key, !!body.removed).then(
          (found) => send(res, found ? 200 : 404, { ok: found }),
          () => send(res, 500, 'could not write the ledger'),
        );
      },
      () => send(res, 400, 'bad request'),
    );
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');

  if (urlPath === '/healthz') {
    const s = printer.status();
    return send(res, 200, {
      ok: true,
      version: VERSION,
      camera: `${CAM_HOST}:${CAM_PORT}/${CAM_PATH}`,
      printer: { online: s.online, state: s.state, problem: s.problem },
      requireJob: REQUIRE_JOB,
      viewers: countViewers(),
    });
  }
  if (urlPath === '/api/status') {
    noteViewer(query.get('v'));
    const status = printer.status();
    return send(res, 200, {
      ...status,
      ams: amsForPage(status),
      hms: warningsForPage(status),
      // print_error has its own namespace and its own published list.
      errorText: hmsCodes.describeError(status.errorCode?.replace('_', '')),
      requireJob: REQUIRE_JOB,
      started: jobs.current(),
      odometer: odometer.read(status),
      // Things worth saying that the printer does not say itself, because they are only
      // visible in the history: a desiccant box on the way out, so far.
      notices: humidity.read(),
      viewers: countViewers(),
    });
  }
  if (urlPath === '/api/thumbnail') {
    return serveThumbnail(req, res);
  }
  if (urlPath === '/api/trends') {
    return serveTrends(req, res, query);
  }
  if (urlPath === '/api/history') {
    return serveHistory(req, res);
  }
  if (urlPath === '/api/stock') {
    // The unit names come from the printer's module list, so the ledger can say "AMS HT"
    // rather than "AMS 128" without stock.js having to know anything about AMS hardware.
    const names = {};
    for (const unit of printer.status().ams || []) names[unit.id] = unit.name;
    return stock.read(names).then((data) => send(res, 200, data), () => send(res, 500, 'stock unavailable'));
  }
  const timelapse = TIMELAPSE_PATH.exec(urlPath);
  if (timelapse) {
    return serveTimelapse(req, res, timelapse[1], timelapse[2]);
  }
  if (urlPath.startsWith('/cam/')) return proxyCam(req, res, urlPath);
  return serveStatic(req, res, urlPath);
});

server.listen(PORT, () => {
  console.log(`print page ${VERSION} listening on :${PORT}, camera via ${CAM_HOST}:${CAM_PORT}/${CAM_PATH}`);
});
