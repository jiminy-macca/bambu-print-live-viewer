// A minimal implicit-FTPS client — just enough to list the printer's SD card and read a file
// off it. Dependency-free, like the rest of this service.
//
// Two things about the printer's vsftpd that cost an hour each and are easy to undo:
//
//  1. Send the transfer command BEFORE waiting on the data connection's TLS handshake. vsftpd
//     does not start that handshake until it has the command, so connecting and awaiting the
//     handshake first deadlocks until the socket times out.
//  2. Pin the control connection to TLS 1.2. vsftpd wants the data channel to resume the
//     control session, and under TLS 1.3 the session ticket arrives asynchronously after the
//     handshake — so getSession() is empty at exactly the moment the data channel needs it.

import tls from 'node:tls';
import fs from 'node:fs';

const TIMEOUT = 20_000;

export class Ftps {
  #ctrl = null;
  #read = null;
  #session = null;

  constructor({ host, port = 990, user, pass, fingerprint }) {
    this.opts = { host, port, user, pass, fingerprint };
  }

  #connectTLS(port, session) {
    return new Promise((resolve, reject) => {
      const sock = tls.connect(
        { host: this.opts.host, port, rejectUnauthorized: false, session, maxVersion: 'TLSv1.2' },
        () => resolve(sock),
      );
      sock.on('session', (s) => { this.#session = s; });
      sock.once('error', reject);
      sock.setTimeout(TIMEOUT, () => sock.destroy(new Error('FTPS timed out')));
    });
  }

  // Replies are "NNN text", possibly preceded by "NNN-" continuation lines.
  #reader(sock) {
    let buf = '';
    const waiters = [];
    const pump = () => {
      for (;;) {
        const m = buf.match(/^(?:\d{3}-[\s\S]*?\r\n)*(\d{3}) [^\r\n]*\r\n/);
        if (!m || !waiters.length) break;
        const text = buf.slice(0, m[0].length).trim();
        buf = buf.slice(m[0].length);
        waiters.shift().resolve({ code: Number(m[1]), text });
      }
    };
    sock.on('data', (d) => { buf += d.toString('utf8'); pump(); });
    sock.on('close', () => {
      while (waiters.length) waiters.shift().reject(new Error('FTPS connection closed'));
    });
    return () => new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
      pump();
      setTimeout(() => reject(new Error('FTPS: no reply')), TIMEOUT);
    });
  }

  async #send(cmd) {
    this.#ctrl.write(cmd + '\r\n');
    return this.#read();
  }

  async connect() {
    const { user, pass, fingerprint, port } = this.opts;
    this.#ctrl = await this.#connectTLS(port);

    if (fingerprint) {
      const got = (this.#ctrl.getPeerCertificate()?.fingerprint256 || '').replace(/:/g, '').toUpperCase();
      if (got !== fingerprint.replace(/:/g, '').toUpperCase()) {
        this.#ctrl.destroy();
        throw new Error(`FTPS certificate fingerprint mismatch (got ${got || 'none'})`);
      }
    }

    this.#read = this.#reader(this.#ctrl);
    await this.#read(); // greeting
    const ok = (r, what) => {
      if (r.code >= 400) throw new Error(`FTPS ${what} refused: ${r.text}`);
      return r;
    };
    ok(await this.#send(`USER ${user}`), 'USER');
    ok(await this.#send(`PASS ${pass}`), 'PASS');
    await this.#send('PBSZ 0');
    await this.#send('PROT P');
    ok(await this.#send('TYPE I'), 'TYPE');
    return this;
  }

  // With a sink path the data channel is piped straight to that file, so a timelapse does not
  // have to fit in memory. Without one the bytes come back as a Buffer.
  async #transfer(cmd, sink = null) {
    const pasv = await this.#send('PASV');
    const m = pasv.text.match(/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/);
    if (!m) throw new Error(`FTPS: no passive address (${pasv.text})`);
    const port = Number(m[5]) * 256 + Number(m[6]);

    // Opened but deliberately not awaited — see note 1 at the top of this file.
    const dataP = this.#connectTLS(port, this.#ctrl.getSession() || this.#session);
    this.#ctrl.write(cmd + '\r\n');
    const first = await this.#read();
    if (first.code >= 400) {
      dataP.then((s) => s.destroy()).catch(() => {});
      throw new Error(`FTPS ${cmd} refused: ${first.text}`);
    }

    const data = await dataP;
    if (sink) {
      const out = fs.createWriteStream(sink);
      await new Promise((resolve, reject) => {
        data.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        data.pipe(out);
      });
      await this.#read(); // the 226
      return null;
    }
    const chunks = [];
    data.on('data', (d) => chunks.push(d));
    await new Promise((resolve, reject) => {
      data.on('close', resolve);
      data.on('error', reject);
    });
    await this.#read(); // the 226
    return Buffer.concat(chunks);
  }

  // Parses the usual "ls -l" style listing vsftpd returns.
  async list(dir) {
    const raw = (await this.#transfer(`LIST ${dir}`)).toString('utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => line.match(/^([\w-])\S*\s+\S+\s+\S+\s+\S+\s+(\d+)\s+(\S+\s+\S+\s+\S+)\s+(.+)$/))
      .filter(Boolean)
      .map((m) => ({ isDir: m[1] === 'd', size: Number(m[2]), when: m[3], name: m[4] }));
  }

  async get(file) {
    return this.#transfer(`RETR ${file}`);
  }

  // Straight to disk, for files too big to want in memory.
  async getToFile(file, dest) {
    await this.#transfer(`RETR ${file}`, dest);
  }

  // The modification time, to the second. vsftpd answers "213 YYYYMMDDHHMMSS" in UTC, which is
  // the only timestamp on a timelapse worth trusting — see timelapse.js on the filenames.
  async mdtm(file) {
    const r = await this.#send(`MDTM ${file}`);
    const m = /^213 (\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(r.text);
    if (!m) return null;
    const [, y, mo, d, h, mi, s] = m;
    return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
  }

  async close() {
    try {
      this.#ctrl?.write('QUIT\r\n');
    } catch { /* going away regardless */ }
    this.#ctrl?.destroy();
  }
}
