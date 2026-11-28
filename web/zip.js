// Just enough ZIP to pull one named file out of a .3mf (which is a zip). Node has inflate but
// no archive reader, and this service has no dependencies, so the central directory is walked
// by hand. Only what 3mf files actually use is supported: stored and deflated entries.

import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50; // end of central directory
const CEN_SIG = 0x02014b50; // central directory entry
const LOC_SIG = 0x04034b50; // local file header

// The EOCD sits at the end, after a comment of up to 64 KB, so scan backwards for it.
function findEocd(buf) {
  const earliest = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= earliest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

// Every entry's name and where its data starts.
export function listEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('not a zip (no end-of-central-directory record)');

  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (offset === 0xffffffff) throw new Error('zip64 archives are not supported');

  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== CEN_SIG) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.push({ name, method, compressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// Returns the file's bytes, or null when it isn't in the archive. `match` is a name or a test.
export function readEntry(buf, match) {
  const want = typeof match === 'function' ? match : (name) => name === match;
  const entry = listEntries(buf).find((e) => want(e.name));
  if (!entry) return null;

  const local = entry.localOffset;
  if (buf.readUInt32LE(local) !== LOC_SIG) throw new Error(`bad local header for ${entry.name}`);
  // The local header repeats the name and carries its own extra field, which is often a
  // different length from the central directory's — so measure it here, not there.
  const nameLen = buf.readUInt16LE(local + 26);
  const extraLen = buf.readUInt16LE(local + 28);
  const start = local + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + entry.compressedSize);

  if (entry.method === 0) return Buffer.from(data); // stored
  if (entry.method === 8) return zlib.inflateRawSync(data); // deflate
  throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
}
