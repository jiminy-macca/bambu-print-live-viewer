// One long-lived MQTT link to the printer, shared by every viewer, boiled down to what the page
// shows. The printer pushes its whole state (about 10 KB) roughly once a second while it is
// printing, so nothing here polls it.
//
// Two requests go out, both on connect: "pushall" for the running state, and "get_version" for
// the module list (firmware and what hardware is fitted), which the status push does not carry.
//
// Field names were read live off an H2C on 2026-11-28 — see README, "What the printer reports".
// Anything missing comes back as null rather than a guess, and the page leaves it out.

import { MqttClient } from './mqtt.js';

// gcode_state values that mean there is a job on the bed. PREPARE covers heating and the start
// sequence; PAUSE is still a job, just a stopped one. IDLE, FINISH and FAILED are not.
const ACTIVE_STATES = new Set(['PREPARE', 'RUNNING', 'PAUSE', 'SLICING']);

const RECONNECT_DELAYS = [2000, 5000, 10000, 30000];

// The light nodes the printer reports, in the order they are worth reading.
const LIGHT_NAMES = {
  chamber_light: 'Chamber',
  chamber_light2: 'Chamber 2',
  work_light: 'Work light',
};

// AMS units name themselves only in the get_version module list, as "<code>/<unit id>" — this
// printer reports "n3f/0" and "n3s/128". Which unit is which was confirmed by the user
// (2026-11-28), so the names hang off the module code rather than the unit id: re-addressing a
// unit, or adding a third, still comes out right. An unknown code falls back to "Unit <id>".
const AMS_NAMES = {
  n3f: 'AMS 2 Pro',
  n3s: 'AMS HT',
};

export class Printer {
  #client = null;
  #raw = {};
  #modules = [];
  #connected = false;
  #attempt = 0;
  #timer = null;
  #stopped = false;
  #lastMessage = 0;
  #lastError = null;

  constructor({ host, accessCode, serial, fingerprint, model }) {
    this.opts = { host, accessCode, serial, fingerprint, model };
  }

  start() {
    this.#connect();
    return this;
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#client?.end();
  }

  #connect() {
    if (this.#stopped) return;
    const { host, accessCode, serial, fingerprint } = this.opts;

    const client = new MqttClient({
      host,
      port: 8883,
      username: 'bblp',
      password: accessCode,
      // The printer rejects a second connection using the same client id, so keep it distinct.
      clientId: `print-page-${process.pid}-${Date.now().toString(36)}`,
      fingerprint,
    });
    this.#client = client;

    client.on('connect', () => {
      this.#connected = true;
      this.#attempt = 0;
      this.#lastError = null;
      console.log(`[printer] connected to ${host} (${serial})`);
      client.subscribe(`device/${serial}/report`);
    });

    client.on('subscribed', () => {
      const ask = (body) => client.publish(`device/${serial}/request`, JSON.stringify(body));
      // Everything the printer is doing; after this it pushes changes on its own.
      ask({ pushing: { sequence_id: '0', command: 'pushall' } });
      // The module list: firmware versions and which hardware is attached. Sent once; it only
      // changes across a firmware update or a module being plugged in, and a reconnect re-asks.
      ask({ info: { sequence_id: '1', command: 'get_version' } });
    });

    client.on('message', (_topic, payload) => {
      let msg;
      try {
        msg = JSON.parse(payload.toString('utf8'));
      } catch {
        return; // the printer occasionally sends things that aren't status
      }
      if (Array.isArray(msg.info?.module)) this.#modules = msg.info.module;
      if (!msg.print) return;
      this.#lastMessage = Date.now();
      // Updates can be partial, so merge rather than replace. device/ams are the only nested
      // objects the page reads, and they arrive whole.
      this.#raw = { ...this.#raw, ...msg.print };
      if (msg.print.device) this.#raw.device = { ...(this.#raw.device || {}), ...msg.print.device };
    });

    client.on('close', (err) => {
      const wasConnected = this.#connected;
      this.#connected = false;
      this.#lastError = err?.message || 'disconnected';
      if (this.#stopped) return;
      if (wasConnected) console.log(`[printer] lost connection: ${this.#lastError}`);
      const wait = RECONNECT_DELAYS[Math.min(this.#attempt++, RECONNECT_DELAYS.length - 1)];
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#connect(), wait);
      this.#timer.unref?.();
    });

    client.connect();
  }

  // A number, or null when the printer hasn't reported one.
  #num(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  // What to call the AMS unit with this id, from the module list.
  #amsName(unitId) {
    for (const m of this.#modules) {
      const [code, id] = String(m.name || '').split('/');
      if (id !== undefined && Number(id) === unitId && AMS_NAMES[code]) return AMS_NAMES[code];
    }
    return `Unit ${unitId}`;
  }

  // ---------------------------------------------------------------- the pieces

  #identity() {
    const ota = this.#modules.find((m) => m.name === 'ota');
    const signal = typeof this.#raw.wifi_signal === 'string' ? this.#raw.wifi_signal : null;
    return {
      model: this.opts.model || null,
      // The printer's own firmware. Every other module has its own version; they are not shown.
      firmware: ota?.sw_ver || null,
      // Deliberately no IP address here: it is on the page for anyone who opens the site.
      wifi: signal,
    };
  }

  // What is physically attached, as far as the printer will say. Only things actually fitted
  // are listed — an absent module reports connect_flag 0 and is left out entirely.
  #hardware() {
    const p = this.#raw;
    const items = [];

    // No "Nozzle" row: print.nozzle_type is only the active hotend, which the Toolhead
    // section shows properly. Repeating it here costs panel height that the camera needs.
    const extruders = p.device?.extruder?.info?.length;
    if (extruders) items.push({ label: 'Extruders', value: String(extruders) });

    const plate = p.device?.plate?.cur_id;
    if (plate) items.push({ label: 'Build plate', value: plate });

    const units = p.ams?.ams || [];
    if (units.length) {
      // Named where the module list says what they are, else described by their slot count.
      const named = units.map((u) => {
        const name = this.#amsName(Number(u.id));
        return name.startsWith('Unit ') ? `${(u.tray || []).length}-slot AMS` : name;
      });
      items.push({ label: units.length > 1 ? 'AMS units' : 'AMS', value: named.join(' · ') });
    }

    if (p.ipcam?.resolution) items.push({ label: 'Camera', value: p.ipcam.resolution });

    if (p.device?.fire_ext?.connect_flag) items.push({ label: 'Fire suppression', value: 'fitted' });
    if (p.device?.fourth_axis?.connect_flag) items.push({ label: 'Fourth axis', value: 'fitted' });

    return items;
  }

  // Every spool the printer can see, grouped by AMS unit.
  #ams() {
    const a = this.#raw.ams;
    const units = a?.ams;
    if (!Array.isArray(units) || !units.length) return [];
    const now = Number(a.tray_now);

    return units.map((u) => {
      const unitId = Number(u.id);
      const trays = u.tray || [];
      return {
        id: u.id,
        name: this.#amsName(unitId),
        // humidity is a 1-5 level; humidity_raw is the actual percentage.
        humidity: this.#num(Number(u.humidity_raw)),
        temp: u.temp != null && u.temp !== '' ? Number(u.temp) : null,
        trays: trays.map((t) => {
          const trayId = Number(t.id);
          // tray_now is a global slot number: unit * 4 + slot on a four-slot AMS. A
          // single-slot unit (the one reporting id 128) appears to be its own id. Both are
          // checked because only the four-slot case could be confirmed on this printer.
          const active = now === unitId * 4 + trayId || (trays.length === 1 && now === unitId);
          const colour = typeof t.tray_color === 'string' ? t.tray_color.slice(0, 6) : null;
          const empty = !t.tray_type && !t.tray_sub_brands;
          return {
            id: t.id,
            empty,
            // "PETG Basic" where the spool is a Bambu one with a readable tag, else the bare type.
            material: empty ? null : t.tray_sub_brands || t.tray_type || null,
            colour: empty || !colour || colour === '000000' && !t.tray_type ? null : `#${colour}`,
            remain: empty ? null : this.#num(t.remain),
            active: !!active,
          };
        }),
      };
    });
  }

  // The hotends: the two on the carriage, and whatever is parked in the tool bay.
  //
  // device.nozzle.exist is a bitmask of occupied positions (0x3E0003 here = 0, 1, 17-21) and
  // device.nozzle.info[] carries one entry per set bit. Positions 0 and 1 are the two extruder
  // mounts — they line up with device.extruder.info[] — and everything from 16 up is the bay.
  //
  // Which family of hotend sits where is NOT in the data — `type` (HS00/HS01) tracks the bore,
  // not the family — so it comes from the user (2026-11-28): position 1 is the LEFT extruder
  // and holds a standard H2 nozzle, position 0 is the RIGHT one and holds an induction nozzle,
  // as does the whole bay. EXTRUDERS below is the only place that mapping lives, and it also
  // sets the order the two are drawn in: left first, as you face the machine.
  //
  // A standard H2 nozzle has no electronics, so the printer can describe it (its exist bit is
  // set, with a type and a bore) but cannot identify it: no serial, no wear, no running total.
  // The six `wtm` modules in the version list are exactly the six induction hotends. So
  // "is anything there" is the exist bit, NOT whether there is a serial.
  #tools() {
    const dev = this.#raw.device || {};
    const list = dev.nozzle?.info;
    if (!Array.isArray(list) || !list.length) return null;

    // fila_id uses the same codes as the AMS trays (GFG00, GFA00…), so the loaded spools are
    // the lookup table for what those codes mean. Unknown codes are shown as themselves.
    const materials = new Map();
    for (const unit of this.#raw.ams?.ams || []) {
      for (const tray of unit.tray || []) {
        if (tray.tray_info_idx && tray.tray_type) materials.set(tray.tray_info_idx, tray.tray_type);
      }
    }

    const EXTRUDERS = [
      { position: 1, side: 'Left', label: 'Extruder 2', family: 'standard' },
      { position: 0, side: 'Right', label: 'Extruder 1', family: 'induction' },
    ];

    const describe = (n) => {
      // An entry exists at all only for an occupied position, so this one has something in it.
      const tracked = !!n.sn && n.sn !== 'N/A';
      const code = typeof n.fila_id === 'string' && n.fila_id ? n.fila_id : null;
      // color_m is RGBA; 00000000 is "nothing", not black.
      const raw = typeof n.color_m === 'string' ? n.color_m : '';
      const colour = raw && raw !== '00000000' ? `#${raw.slice(0, 6)}` : null;
      return {
        position: Number(n.id),
        present: true,
        // Only a smart (induction) hotend reports who it is and what it has done.
        tracked,
        type: typeof n.type === 'string' ? n.type : null,
        diameter: this.#num(n.diameter),
        serial: tracked ? n.sn : null,
        // p_t counts seconds of printing: position 0's figure advanced by exactly the wall-clock
        // time between two probes while it was running.
        printSeconds: tracked ? this.#num(n.p_t) : null,
        filament: code || colour ? { code, material: (code && materials.get(code)) || code, colour } : null,
      };
    };

    const byPosition = new Map(list.map((n) => [Number(n.id), n]));
    const extruders = EXTRUDERS.map(({ position, side, label, family }) => {
      const entry = byPosition.get(position);
      const base = entry
        ? describe(entry)
        : { position, present: false, tracked: false, diameter: null, filament: null };
      const e = (dev.extruder?.info || []).find((x) => Number(x.id) === position);
      // temp packs the pair as (target << 16) | current.
      const packed = this.#num(e?.temp);
      const temp = packed == null ? null : { now: packed & 0xffff, target: packed >>> 16 };
      return {
        ...base,
        family,
        side,
        label,
        temp,
        // Hot with a target set is the one actually being printed with.
        working: !!(temp && temp.target > 0),
      };
    });

    const bay = list
      .filter((n) => Number(n.id) >= 16)
      .map((n) => ({ ...describe(n), family: 'induction' }))
      .sort((a, b) => a.position - b.position);

    return { extruders, bay };
  }

  // The printer's own warnings. Each is two 32-bit words making the HMS code people look up:
  // attr's high word, attr's low word, code's high word, code's low word.
  //
  // Confirmed against a live one on 2026-11-28 — the printer reported attr 201327360 /
  // code 196616 while the AI paused a print, which comes out as 0C00_0300_0003_0008, and
  // that is exactly the wiki's page for "possible spaghetti defects". The per-code URL is
  // real too, and the H2 has its own section of the wiki.
  //
  // Severity is still NOT decoded: nothing has confirmed how the words map to
  // fatal/serious/common, so the page shows the code rather than inventing a seriousness.
  //
  // Only codes actually seen and checked against the wiki get a plain-English label; anything
  // else shows its code and links out. One entry is not much of a table, but it is the warning
  // this printer raises most, and a guessed label would be worse than none.
  #hms() {
    const LABELS = {
      HMS_0C00_0300_0003_0008: 'Possible spaghetti defects',
    };
    const list = this.#raw.hms;
    if (!Array.isArray(list)) return [];
    const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(4, '0');
    return list
      .filter((h) => h && (h.attr != null || h.code != null))
      .map((h) => {
        const attr = Number(h.attr) >>> 0;
        const code = Number(h.code) >>> 0;
        const groups = [hex(attr >>> 16), hex(attr & 0xffff), hex(code >>> 16), hex(code & 0xffff)];
        const id = `HMS_${groups.join('_')}`;
        return {
          code: id,
          label: LABELS[id] || null,
          url: `https://wiki.bambulab.com/en/h2/troubleshooting/hmscode/${groups.join('_')}`,
        };
      });
  }

  // print_error is a separate namespace from HMS and carries its own message on the wiki;
  // 0x03008003, for instance, is the AI monitor's spaghetti alert. Shown as the grouped hex
  // people search for rather than as a bare 50364419.
  #errorCode() {
    const value = this.#num(this.#raw.print_error);
    if (!value) return null;
    const hex = (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
    return `${hex.slice(0, 4)}_${hex.slice(4)}`;
  }

  // The four speed presets the printer offers. spd_mag is the percentage it works out to.
  #speed() {
    const names = { 1: 'Silent', 2: 'Standard', 3: 'Sport', 4: 'Ludicrous' };
    const level = this.#num(this.#raw.spd_lvl);
    if (level == null) return null;
    return { level, name: names[level] || `Level ${level}`, percent: this.#num(this.#raw.spd_mag) };
  }

  // Whether the printer is sitting on an update. Every module reports its own pending version
  // and they are all empty when there is nothing waiting, which is the case worth showing.
  #firmwareUpdate() {
    const u = this.#raw.upgrade_state;
    if (!u || typeof u !== 'object') return null;
    const pending = ['ota', 'ahb', 'ams', 'ext']
      .map((k) => u[`${k}_new_version_number`])
      .filter((v) => typeof v === 'string' && v.trim());
    return pending.length ? pending[0] : null;
  }

  #lights() {
    const list = this.#raw.lights_report;
    if (!Array.isArray(list)) return [];
    return list
      .filter((l) => l && l.node)
      // "flashing" is still a light that is on, and on/off is all the panel is saying.
      .map((l) => ({ name: LIGHT_NAMES[l.node] || l.node, mode: l.mode === 'flashing' ? 'on' : l.mode || 'unknown' }));
  }

  // Where the job came from. Only MakerWorld can be linked: a cloud job carries its design id,
  // and that is the only source the printer names. A job sliced from a file — a Thingiverse
  // download, or anything else — reaches the printer as plain gcode with no id at all, so there
  // is nothing to link to and nothing is shown.
  #provenance() {
    const p = this.#raw;
    const id = String(p.design_id || '').trim();
    if (!id || id === '0' || !/^\d+$/.test(id)) return null;
    if (p.print_type !== 'cloud') return null;
    return { source: 'MakerWorld', url: `https://makerworld.com/en/models/${id}` };
  }

  // ---------------------------------------------------------------- what the page gets

  status() {
    const p = this.#raw;
    const state = typeof p.gcode_state === 'string' ? p.gcode_state : null;
    // Only trust the state while the link is actually up: a stale "RUNNING" from a printer that
    // has since been switched off must not keep the camera open.
    const active = this.#connected && !!state && ACTIVE_STATES.has(state);
    const name = typeof p.subtask_name === 'string' && p.subtask_name ? p.subtask_name : null;

    return {
      online: this.#connected,
      // null until the first report arrives, so the page can tell "connecting" from "idle".
      state: this.#connected ? state : null,
      active,
      job: name ? name.replace(/\.(3mf|gcode)$/i, '') : null,
      percent: this.#num(p.mc_percent),
      layer: this.#num(p.layer_num),
      layers: this.#num(p.total_layer_num),
      // Minutes the printer thinks are left.
      remaining: this.#num(p.mc_remaining_time),
      nozzle: { now: this.#num(p.nozzle_temper), target: this.#num(p.nozzle_target_temper) },
      bed: { now: this.#num(p.bed_temper), target: this.#num(p.bed_target_temper) },
      // The H2 reports the chamber under device.ctc ("chamber temperature control"); older
      // models used print.chamber_temper.
      chamber: this.#num(p.device?.ctc?.info?.temp) ?? this.#num(p.chamber_temper),
      // What identifies this particular job, so a start time can be pinned to it and it can be
      // told apart from the next one. All three of these carry the same value on this printer;
      // the fallbacks are in case a firmware drops one.
      jobKey: String(p.job_id || p.subtask_id || p.task_id || '') || null,
      // Which plate of the project is printing, for picking the right picture out of the 3mf.
      plate: this.#num(p.plate_idx) ?? this.#num(p.plate_id) ?? 1,
      speed: this.#speed(),
      firmwareUpdate: this.#firmwareUpdate(),
      error: this.#num(p.print_error) || 0,
      errorCode: this.#errorCode(),
      updatedAgo: this.#lastMessage ? Date.now() - this.#lastMessage : null,
      problem: this.#connected ? null : this.#lastError,

      printer: this.#identity(),
      hardware: this.#hardware(),
      ams: this.#ams(),
      tools: this.#tools(),
      hms: this.#hms(),
      lights: this.#lights(),
      provenance: this.#provenance(),
    };
  }
}
