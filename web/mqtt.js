// A minimal MQTT 3.1.1 client over TLS — just the slice the printer needs: connect, subscribe,
// publish at QoS 0, and keep the link alive.
//
// Hand-rolled rather than pulled from npm because this service has no dependencies and no
// install step (see README): the container runs `node server.js` on a stock node image. The
// printer only ever sends us QoS 0 PUBLISH packets, so there is no acknowledgement machinery
// here at all. If this ever needs QoS 1, retained messages or a broker that behaves less
// predictably, swap it for the "mqtt" package rather than growing this file.

import tls from 'node:tls';
import { EventEmitter } from 'node:events';

const CONNECT = 1;
const CONNACK = 2;
const PUBLISH = 3;
const SUBSCRIBE = 8;
const SUBACK = 9;
const PINGREQ = 12;
const PINGRESP = 13;
const DISCONNECT = 14;

const CONNACK_ERRORS = {
  1: 'unacceptable protocol version',
  2: 'client id rejected',
  3: 'server unavailable',
  4: 'bad username or password (check the access code)',
  5: 'not authorised',
};

// MQTT strings are a 16-bit big-endian length followed by UTF-8 bytes.
function mqttString(s) {
  const body = Buffer.from(s, 'utf8');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(body.length, 0);
  return Buffer.concat([head, body]);
}

// "Remaining length" is a 1-4 byte varint, 7 bits at a time, high bit meaning "another byte".
function encodeLength(n) {
  const out = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

// Returns { value, bytes } or null when the buffer doesn't hold the whole varint yet.
function decodeLength(buf, offset) {
  let value = 0;
  let multiplier = 1;
  for (let i = 0; i < 4; i++) {
    if (offset + i >= buf.length) return null;
    const byte = buf[offset + i];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, bytes: i + 1 };
    multiplier *= 128;
  }
  throw new Error('malformed remaining length');
}

function packet(type, flags, body) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);
}

export class MqttClient extends EventEmitter {
  #socket = null;
  #buf = Buffer.alloc(0);
  #pingTimer = null;
  #packetId = 1;
  #closed = false;

  constructor({ host, port = 8883, username, password, clientId, fingerprint, keepalive = 30 }) {
    super();
    this.opts = { host, port, username, password, clientId, fingerprint, keepalive };
  }

  connect() {
    const { host, port, fingerprint, keepalive } = this.opts;

    this.#socket = tls.connect(
      {
        host,
        port,
        // The printer's certificate names its serial, not its IP, so it is pinned by
        // fingerprint below instead of verified the usual way (same certificate as the camera).
        rejectUnauthorized: false,
        // Node will not even offer a cipher the printer's older stack accepts otherwise.
        minVersion: 'TLSv1.2',
      },
      () => {
        if (fingerprint) {
          const got = (this.#socket.getPeerCertificate()?.fingerprint256 || '').replace(/:/g, '').toUpperCase();
          const want = fingerprint.replace(/:/g, '').toUpperCase();
          if (got !== want) {
            this.#fail(new Error(`certificate fingerprint mismatch (got ${got || 'none'})`));
            return;
          }
        }
        this.#sendConnect();
      },
    );

    this.#socket.setTimeout((keepalive + 15) * 1000, () => this.#fail(new Error('printer went quiet')));
    this.#socket.on('data', (chunk) => this.#onData(chunk));
    this.#socket.on('error', (err) => this.#fail(err));
    this.#socket.on('close', () => this.#fail(new Error('connection closed')));
    return this;
  }

  #sendConnect() {
    const { username, password, clientId, keepalive } = this.opts;
    const flags = 0x80 | 0x40 | 0x02; // username, password, clean session
    const head = Buffer.concat([mqttString('MQTT'), Buffer.from([0x04, flags, 0, 0])]);
    head.writeUInt16BE(keepalive, head.length - 2);
    this.#write(
      packet(CONNECT, 0, Buffer.concat([head, mqttString(clientId), mqttString(username), mqttString(password)])),
    );
  }

  subscribe(topic) {
    const id = this.#packetId++ & 0xffff || 1;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(id, 0);
    this.#write(packet(SUBSCRIBE, 2, Buffer.concat([body, mqttString(topic), Buffer.from([0])])));
  }

  publish(topic, payload) {
    const body = Buffer.concat([mqttString(topic), Buffer.isBuffer(payload) ? payload : Buffer.from(payload)]);
    this.#write(packet(PUBLISH, 0, body));
  }

  end() {
    this.#closed = true;
    clearInterval(this.#pingTimer);
    if (this.#socket && !this.#socket.destroyed) {
      try {
        this.#write(packet(DISCONNECT, 0, Buffer.alloc(0)));
      } catch {
        /* going away anyway */
      }
      this.#socket.destroy();
    }
  }

  #write(buf) {
    if (this.#socket && !this.#socket.destroyed) this.#socket.write(buf);
  }

  #fail(err) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#pingTimer);
    this.#socket?.destroy();
    this.emit('close', err);
  }

  #onData(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    for (;;) {
      if (this.#buf.length < 2) return;
      let header;
      try {
        header = decodeLength(this.#buf, 1);
      } catch (err) {
        return this.#fail(err);
      }
      if (!header) return; // varint not all here yet
      const start = 1 + header.bytes;
      const total = start + header.value;
      if (this.#buf.length < total) return; // body not all here yet

      const type = this.#buf[0] >> 4;
      const body = this.#buf.subarray(start, total);
      this.#buf = this.#buf.subarray(total);
      this.#handle(type, body);
    }
  }

  #handle(type, body) {
    switch (type) {
      case CONNACK: {
        const code = body[1];
        if (code !== 0) return this.#fail(new Error(CONNACK_ERRORS[code] || `connection refused (${code})`));
        this.#pingTimer = setInterval(() => this.#write(packet(PINGREQ, 0, Buffer.alloc(0))), this.opts.keepalive * 1000);
        this.#pingTimer.unref?.();
        this.emit('connect');
        break;
      }
      case PUBLISH: {
        // QoS 0 only, so there is no packet id between the topic and the payload.
        const topicLen = body.readUInt16BE(0);
        const topic = body.subarray(2, 2 + topicLen).toString('utf8');
        this.emit('message', topic, body.subarray(2 + topicLen));
        break;
      }
      case SUBACK:
        this.emit('subscribed');
        break;
      case PINGRESP:
        break;
      default:
        break; // nothing else is expected from this printer
    }
  }
}
