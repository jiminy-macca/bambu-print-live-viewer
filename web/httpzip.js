// Reading one file out of a .3mf that sits on a remote HTTPS server, without downloading the
// archive. A 3mf is a zip, and a zip's index is at the end, so three small ranged requests get
// a plate picture out of a model that may be tens of megabytes:
//
//   1. the last 64 KB — the end-of-central-directory record, and for a 3mf usually the whole
//      central directory along with it
//   2. the entry's local header, to measure its name and extra field
//   3. the entry's compressed bytes
//
// Written for the presigned URL the printer hands out for a cloud job (print.url), which is a
// credential in a query string with an hour to live. Two rules follow from that, both enforced
// below: the URL is never logged, and a redirect is never followed, because that would hand the
// signature to whatever host the Location names.

import https from 'node:https';
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

// 22-byte EOCD plus the largest comment a zip may carry.
const TAIL = 65558;
const TIMEOUT = 20_000;
const MAX_CD = 8 << 20;

// One ranged GET. Resolves { body, status, contentRange }. The URL is kept out of every message.
function getRange(url, range, maxBytes) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error('model URL is not a URL'));
    }
    if (target.protocol !== 'https:') return reject(new Error('refusing a non-HTTPS model URL'));

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = https.request(
      target,
      {
        method: 'GET',
        headers: {
          Range: range,
          // Deliberately generic: nothing about the user or this deployment goes out.
          'User-Agent': 'bambu-print-page',
          Accept: '*/*',
        },
        timeout: TIMEOUT,
      },
      (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400) {
          res.resume();
          return fail(new Error(`model URL redirected (${code}) — not following a signed URL`));
        }
        if (code !== 206 && code !== 200) {
          res.resume();
          // 403 is the ordinary case once the hour is up.
          return fail(new Error(`model URL returned ${code}`));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            return fail(new Error(`model URL sent more than ${maxBytes} bytes`));
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          done({
            body: Buffer.concat(chunks),
            status: code,
            contentRange: String(res.headers['content-range'] || ''),
          }),
        );
        res.on('error', fail);
      },
    );
    req.on('timeout', () => req.destroy(new Error('model URL timed out')));
    req.on('error', fail);
    req.end();
  });
}

// The central directory, parsed from a buffer holding just the directory.
function parseCentralDirectory(buf, count) {
  const entries = [];
  let at = 0;
  for (let i = 0; i < count && at + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(at) !== CEN_SIG) break;
    const nameLen = buf.readUInt16LE(at + 28);
    entries.push({
      method: buf.readUInt16LE(at + 10),
      compressedSize: buf.readUInt32LE(at + 20),
      localOffset: buf.readUInt32LE(at + 42),
      name: buf.toString('utf8', at + 46, at + 46 + nameLen),
    });
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return entries;
}

// Returns the named file's bytes, or null when the archive does not hold it.
// `match` is a name or a predicate, as in zip.js.
export async function readRemoteEntry(url, match, { maxEntryBytes = 12 << 20 } = {}) {
  const want = typeof match === 'function' ? match : (name) => name === match;

  // Ask for the last TAIL bytes. Two things a server may do other than oblige, both handled
  // here because they are not hypothetical — a small archive plus a strict server hits the
  // first on the very first request:
  //   416 — the archive is shorter than the suffix asked for, and this server will not clamp.
  //   200 — the range was ignored and the whole archive came back instead.
  let tail = await getRange(url, `bytes=-${TAIL}`, TAIL + 1024).catch((err) => {
    if (/returned 416/.test(err.message)) return null;
    throw err;
  });
  if (!tail) tail = await getRange(url, 'bytes=0-', TAIL + 1024);

  let total;
  let tailStart;
  if (tail.status === 200) {
    // The whole archive, so there is nothing before what is in hand.
    total = tail.body.length;
    tailStart = 0;
  } else {
    total = Number(/\/(\d+)\s*$/.exec(tail.contentRange)?.[1]);
    if (!Number.isFinite(total) || total <= 0) throw new Error('model host gave no total size');
    tailStart = total - tail.body.length;
  }
  if (tail.body.length < 22) throw new Error('model archive is too short to be a zip');

  let eocd = -1;
  for (let i = tail.body.length - 22; i >= 0; i--) {
    if (tail.body.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip (no end-of-central-directory record)');

  const count = tail.body.readUInt16LE(eocd + 10);
  const cdSize = tail.body.readUInt32LE(eocd + 12);
  const cdOffset = tail.body.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('zip64 archives are not supported');
  }
  if (cdSize > MAX_CD) throw new Error('central directory is implausibly large');

  // Usually already in hand: a 3mf's directory is small and the tail covered it.
  let cd;
  if (cdOffset >= tailStart && cdOffset + cdSize <= tailStart + tail.body.length) {
    cd = tail.body.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize);
  } else {
    const got = await getRange(url, `bytes=${cdOffset}-${cdOffset + cdSize - 1}`, cdSize + 1024);
    cd = got.body;
  }

  const entry = parseCentralDirectory(cd, count).find((e) => want(e.name));
  if (!entry) return null;
  if (entry.compressedSize > maxEntryBytes) {
    throw new Error(`${entry.name} is larger than ${maxEntryBytes} bytes`);
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
  }

  // The local header repeats the name and carries its own extra field, often a different
  // length from the central directory's — so measure it here rather than trusting that.
  const head = await getRange(url, `bytes=${entry.localOffset}-${entry.localOffset + 29}`, 1024);
  if (head.body.length < 30 || head.body.readUInt32LE(0) !== LOC_SIG) {
    throw new Error(`bad local header for ${entry.name}`);
  }
  const start = entry.localOffset + 30 + head.body.readUInt16LE(26) + head.body.readUInt16LE(28);
  const data = await getRange(
    url,
    `bytes=${start}-${start + entry.compressedSize - 1}`,
    entry.compressedSize + 1024,
  );

  if (data.body.length < entry.compressedSize) throw new Error(`${entry.name} came back short`);
  const bytes = data.body.subarray(0, entry.compressedSize);
  return entry.method === 0 ? Buffer.from(bytes) : zlib.inflateRawSync(bytes);
}
