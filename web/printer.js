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
import { severityOf } from './hms.js';

// gcode_state values that mean there is a job on the bed. PREPARE covers heating and the start
// sequence; PAUSE is still a job, just a stopped one. IDLE, FINISH and FAILED are not.
const ACTIVE_STATES = new Set(['PREPARE', 'RUNNING', 'PAUSE', 'SLICING']);

const RECONNECT_DELAYS = [2000, 5000, 10000, 30000];

// What the printer is doing inside a job, beyond the coarse gcode_state. stg_cur is the current
// one and stg is the whole planned sequence for this job, so the page can show what is still to
// come. The names are Bambu Studio's own, from get_stage_string() in DeviceManager.cpp, so they
// match the wording on the printer's screen and in Handy.
//
// Codes above 77 exist on the H2C that Bambu Studio does not list yet (79 shows up first in a
// start sequence with calibration enabled), so an unknown code falls back to its number rather
// than being dropped.
const STAGE_NAMES = {
  0: 'Printing',
  1: 'Auto bed levelling',
  2: 'Heatbed preheating',
  3: 'Vibration compensation',
  4: 'Changing filament',
  5: 'M400 pause',
  6: 'Paused — filament ran out',
  7: 'Heating nozzle',
  8: 'Calibrating dynamic flow',
  9: 'Scanning bed surface',
  10: 'Inspecting first layer',
  11: 'Identifying build plate type',
  12: 'Calibrating micro lidar',
  13: 'Homing toolhead',
  14: 'Cleaning nozzle tip',
  15: 'Checking extruder temperature',
  16: 'Paused by the user',
  17: 'Paused — front cover fell off',
  18: 'Calibrating micro lidar',
  19: 'Calibrating flow ratio',
  20: 'Paused — nozzle temperature malfunction',
  21: 'Paused — heatbed temperature malfunction',
  22: 'Filament unloading',
  23: 'Paused — step loss',
  24: 'Filament loading',
  25: 'Motor noise cancellation',
  26: 'Paused — AMS offline',
  27: 'Paused — heatbreak fan too slow',
  28: 'Paused — chamber temperature control problem',
  29: 'Cooling chamber',
  30: 'Paused — G-code inserted by user',
  31: 'Motor noise showoff',
  32: 'Paused — nozzle clumping',
  33: 'Paused — cutter error',
  34: 'Paused — first layer error',
  35: 'Paused — nozzle clog',
  36: 'Measuring motion precision',
  37: 'Enhancing motion precision',
  38: 'Measuring motion accuracy',
  39: 'Nozzle offset calibration',
  40: 'High temperature auto bed levelling',
  41: 'Checking quick release lever',
  42: 'Checking door and upper cover',
  43: 'Laser calibration',
  44: 'Checking platform',
  45: 'Confirming birds-eye camera location',
  46: 'Calibrating birds-eye camera',
  47: 'Auto bed levelling — phase 1',
  48: 'Auto bed levelling — phase 2',
  49: 'Heating chamber',
  50: 'Adjusting heatbed temperature',
  51: 'Printing calibration lines',
  52: 'Checking material',
  53: 'Live view camera calibration',
  54: 'Waiting for heatbed to reach temperature',
  55: 'Checking material position',
  56: 'Cutting module offset calibration',
  57: 'Measuring surface',
  58: 'Thermal preconditioning for first layer',
  59: 'Homing blade holder',
  60: 'Calibrating camera offset',
  61: 'Calibrating blade holder position',
  62: 'Hotend pick and place test',
  63: 'Waiting for chamber temperature to equalise',
  64: 'Preparing hotend',
  65: 'Calibrating nozzle clumping detection position',
  66: 'Purifying the chamber air',
  67: 'Measuring rotary attachment',
  68: 'Toolhead moving above the purge chute',
  69: 'Cooling down the nozzle',
  70: 'Toolhead moving to the centre of the heatbed',
  71: 'Active arc fitting',
  72: 'Hotend type detection',
  73: 'Build plate alignment detection',
  74: 'Heatbed surface foreign object detection',
  75: 'Heatbed underside foreign object detection',
  76: 'Pre-extrusion before printing',
  77: 'Preparing AMS',
};

const stageName = (code) => STAGE_NAMES[code] || `Stage ${code}`;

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

// Which side of the carriage each extruder position is on, as you face the machine. Indexed by
// extruder position, NOT by the order they are drawn in. Nothing in the data says which is
// which — see EXTRUDERS in #tools for where this came from and why it has moved twice.
const EXTRUDER_SIDES = ['Right', 'Left'];

export class Printer {
  #client = null;
  #raw = {};
  #modules = [];
  #connected = false;
  #attempt = 0;
  #timer = null;
  #stopped = false;
  #lastMessage = 0;
  // Stages seen for the job now on the bed, in the order they happened. The printer flicks
  // through some of them in a single push — nozzle offset calibration was over in a second on
  // 2026-11-29 — so a page polling every few seconds would miss them. This link sees every
  // push, so it latches them here and the page reads the whole list.
  #stagesSeen = [];
  #stagesJob = null;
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
      this.#noteStage();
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

  // An identifier the printer reports as a hex string. All zeros means it has nothing to say,
  // which is not the same as an id, so it comes back null.
  #id(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    if (!v || /^0+$/.test(v)) return null;
    return v;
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

  // The toolhead: how many extruders there are, which one is on the plate, and which one the
  // printer is switching to.
  //
  // device.extruder.state packs all of that into one integer. Bambu Studio parses it in
  // ExtderSystemParser::ParseV2_0 (src/slic3r/GUI/DeviceCore/DevExtruderSystem.cpp):
  //
  //   bits 0-3    how many extruders the machine has
  //   bits 4-7    the CURRENT extruder — the one actually printing
  //   bits 8-11   the extruder it is switching to
  //   bits 12-14  switch state
  //   bits 15-18  the extruder being loaded
  //   bit 19      busy loading
  //
  // This H2C read 33042 (0x8112) while the second extruder printed: 2 extruders, current 1,
  // target 1. The count is the part worth leaning on — it is independently checkable against
  // the length of info[], and it agreeing is what makes the current-extruder field a reading
  // rather than a guess. Returns null when the printer reports no extruder block, or no state
  // word to go with it, which is every single-nozzle model.
  //
  // But the state word is not always that full. On 2026-12-29, 29% into a print off extruder 0,
  // it read plainly 2: the count and nothing else, so the current and target fields were zero
  // by absence of information rather than by assertion. Zero happened to be right that day, and
  // would have named the wrong nozzle had the other one been printing.
  //
  // So temperature decides and the state bits only break ties. An extruder with a target set is
  // one the printer intends to push filament through; an idle one sits with target 0 whatever
  // the state word claims. Exactly one hot extruder IS the answer. With none hot (an idle
  // machine) or more than one (a genuine two-colour print), there is nothing to choose between
  // and the state word stands. This is the same rule the toolhead tiles use for `working`,
  // which is why they were right about which nozzle was printing while this was wrong.
  #toolhead() {
    const ex = this.#raw.device?.extruder;
    const info = ex?.info;
    if (!Array.isArray(info) || !info.length) return null;
    const state = this.#num(ex.state);
    if (state == null || state < 0) return null;

    const hot = info.filter((e) => {
      const packed = this.#num(e?.temp);
      return packed != null && packed >= 0 && packed >>> 16 > 0;
    });
    const stated = (state >>> 4) & 0xf;
    const id = hot.length === 1 ? this.#num(hot[0].id) : stated;

    // 0xf is Bambu's "mid-change, ask again" value, and anything else that does not name an
    // entry we have is not something to guess about either.
    const entry = id == null ? null : info.find((e) => this.#num(e?.id) === id);
    if (!entry) return null;
    return {
      count: (state & 0xf) || info.length,
      current: id,
      // The switching-to field is the state word's alone — nothing in the temperatures says
      // where the printer is heading next — so it keeps the stated current as its baseline.
      target: (state >>> 8) & 0xf,
      entry,
      // How `current` was settled, for anyone reading a raw dump and wondering why it differs
      // from the state word.
      source: hot.length === 1 ? 'temperature' : 'state',
    };
  }

  // Which AMS slot is actually feeding, as a set of (unitId << 8) | slotId.
  //
  // device.extruder.info[].snow is the slot an extruder is drawing from: slot in bits 0-7, AMS
  // id in bits 8-15, so the AMS HT at id 128 reads 0x8000 and a four-slot unit at id 0 reads
  // its bare slot number. A slot byte of 0xff means nothing is loaded.
  //
  // snow says LOADED, not PRINTING, and on a two-extruder machine those differ: with filament
  // threaded into both, a single-material print off the AMS HT still leaves the other extruder
  // reporting the slot it is parked on, which lit up a second spool as "feeding" on the page.
  // So only the current extruder's slot counts, and the rest is left alone. A machine that
  // reports extruders but no usable state word falls back to every loaded slot, which is the
  // best available answer there.
  //
  // The top-level ams.tray_now — along with tray_pre and tray_tar — is no substitute: it sat
  // at "0" right through a print fed entirely from the AMS HT. Returns null on a printer with
  // no extruder block at all, where tray_now is still the best there is.
  #feeding() {
    const info = this.#raw.device?.extruder?.info;
    if (!Array.isArray(info) || !info.length) return null;
    const head = this.#toolhead();
    const slots = new Set();
    for (const e of head ? [head.entry] : info) {
      const snow = this.#num(e?.snow);
      if (snow == null || snow < 0 || (snow & 0xff) === 0xff) continue;
      slots.add(snow & 0xffff);
    }
    return slots;
  }

  // Whether this unit is running a drying cycle, and how far through it is.
  //
  // dry_time counts DOWN, in minutes remaining: watched over four minutes on an AMS HT
  // mid-cycle it went 576 → 572, one tick a minute. dry_setting carries the cycle as it was
  // set — the preset's name, the target temperature, and the length in HOURS, not minutes.
  //
  // An idle unit reports dry_time 0 and every dry_setting field as -1, which is what makes
  // dry_time the test rather than the settings: a unit that is drying always has minutes left
  // on the clock, and one that is not has none. Temperature is no use as a test, since a unit
  // sitting in a warm room and one holding 45°C are only a few degrees apart at the bottom end.
  //
  // There is one more field here, dry_sf_reason, an array that only appears on a unit that is
  // drying. It read [6] throughout and that is the only value seen, so what it means — a start
  // reason, a stage, a fault — is a guess, and it is left out rather than guessed at.
  #drying(u) {
    const remaining = this.#num(u.dry_time);
    if (!remaining || remaining <= 0) return null;
    const set = u.dry_setting || {};
    const hours = this.#num(set.dry_duration);
    const target = this.#num(set.dry_temperature);
    const filament = typeof set.dry_filament === 'string' ? set.dry_filament.trim() : '';
    return {
      remaining,
      // The cycle as set, in minutes, so the page can place the countdown against its length.
      total: hours > 0 ? hours * 60 : null,
      target: target > 0 ? target : null,
      filament: filament || null,
    };
  }

  // Every spool the printer can see, grouped by AMS unit.
  #ams() {
    const a = this.#raw.ams;
    const units = a?.ams;
    if (!Array.isArray(units) || !units.length) return [];
    const now = Number(a.tray_now);
    const feeding = this.#feeding();

    return units.map((u) => {
      const unitId = Number(u.id);
      const trays = u.tray || [];
      return {
        id: u.id,
        name: this.#amsName(unitId),
        // humidity is a 1-5 level; humidity_raw is the actual percentage.
        humidity: this.#num(Number(u.humidity_raw)),
        temp: u.temp != null && u.temp !== '' ? Number(u.temp) : null,
        drying: this.#drying(u),
        trays: trays.map((t) => {
          const trayId = Number(t.id);
          // Where the extruders say they are feeding from, and only if the printer does not
          // report extruders does this fall back to tray_now as a global slot number
          // (unit * 4 + slot on a four-slot AMS, or the unit's own id for a single-slot one).
          const active = feeding
            ? feeding.has((unitId << 8) | trayId)
            : now === unitId * 4 + trayId || (trays.length === 1 && now === unitId);
          const colour = typeof t.tray_color === 'string' ? t.tray_color.slice(0, 6) : null;
          const empty = !t.tray_type && !t.tray_sub_brands;
          return {
            id: t.id,
            empty,
            // "PETG Basic" where the spool is a Bambu one with a readable tag, else the bare type.
            material: empty ? null : t.tray_sub_brands || t.tray_type || null,
            // The bare family — "PETG" where material is "PETG Basic".
            type: empty || typeof t.tray_type !== 'string' ? null : t.tray_type || null,
            colour: empty || !colour || colour === '000000' && !t.tray_type ? null : `#${colour}`,
            remain: empty ? null : this.#num(t.remain),
            active: !!active,
            // What identifies this particular spool, rather than this kind of filament. A Bambu
            // spool carries an RFID tag, and the AMS reports both the tag's own id and the uuid
            // the printer keeps against it; a third-party spool has no tag and reports neither,
            // which is what the stock ledger's fallback matching is for. An all-zero tag is the
            // printer saying "nothing read", not a tag whose id happens to be zero.
            tag: empty ? null : this.#id(t.tag_uid),
            uuid: empty ? null : this.#id(t.tray_uuid),
            // GFG00 — the filament code, stable across colours of one product line.
            code: empty || typeof t.tray_info_idx !== 'string' ? null : t.tray_info_idx || null,
            // G00-D00 — Bambu's own name for this product and colour.
            sku: empty || typeof t.tray_id_name !== 'string' ? null : t.tray_id_name || null,
            // Grams of filament on a full spool, which is what turns a percentage into a weight.
            weight: empty ? null : this.#num(Number(t.tray_weight)) || null,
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
  // not the family — and neither is which side is which. Family goes by position and the data
  // does settle it: position 0 reports a serial and a wear figure, so it is the induction one,
  // and position 1 reports `sn: "N/A"` and no wear, so it is the standard H2 nozzle, which has
  // no electronics to answer with. The bay is induction throughout.
  //
  // The sides come from the user. **Position 0 is the RIGHT extruder and position 1 is the LEFT
  // one** — which is what 2026-11-28 first recorded; 2026-12-22 flipped it and 2026-12-28 put it
  // back. Two independent things settle it, and they agree:
  //
  //   - Position 0 is the induction carriage. The data settles that much on its own, just
  //     above: it reports a serial, a wear figure and a running total, where position 1 answers
  //     `sn: "N/A"`. And the induction hotend is the right-hand one (user, 2026-12-23).
  //   - Each AMS feeds one carriage, which `snow` gives directly: AMS 2 Pro (unit 0) feeds
  //     position 0, the AMS HT (unit 128) feeds position 1. The AMS 2 Pro is plugged into the
  //     right-hand extruder (user, 2026-12-28) — a cable, which anyone can go and look at.
  //
  // Bambu's own code is consistent with it too: DevExtder::to_physical_extruder_id swaps ids 0
  // and 1 whenever there are two, so logical 0 is the far physical one.
  //
  // What went wrong in between, because it is worth not repeating: on 2026-12-22 the current
  // extruder read 1 while the user said the right-hand nozzle was printing, so position 1 was
  // taken for the right. But that print was fed by the AMS HT, so the same reading quietly made
  // the AMS HT the right-hand unit, which the cables say it is not. It also left this comment
  // claiming the induction hotend was on the left, one paragraph below the data showing
  // position 0 is the induction one and a day after the user said that one is on the right.
  //
  // So do not flip this again on one observation of which nozzle looks busy — which nozzle is
  // busy changes between prints. Check it against the AMS wiring, which does not.
  //
  // EXTRUDERS below is the only place the mapping lives, and it is listed in the order the two
  // are drawn: left first as you face the machine, which is position 1 and then position 0.
  // `label` is just position + 1, so it belongs to the position and does not move with a side.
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
      { position: 1, side: EXTRUDER_SIDES[1], label: 'Extruder 2', family: 'standard' },
      { position: 0, side: EXTRUDER_SIDES[0], label: 'Extruder 1', family: 'induction' },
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

    // The bay has six docks. The printer only reports the OCCUPIED ones — exist is a bitmask
    // and info[] carries an entry per set bit — so an empty dock is an absence rather than a
    // record, and the number of docks cannot be read off the data. Six is a fact about the
    // machine, corroborated twice: the version list carries six `wtm` modules, one per
    // induction hotend (`wtm/16`..`wtm/20` for the docked ones, bare `wtm` for the mounted
    // one), and both ends of the range have been seen occupied — 0x3E0003 on 2026-11-28 had
    // 17-21, 0x1F0003 on 2026-12-04 had 16-20.
    //
    // So one dock is normally empty, because its hotend is on the carriage. Which one is
    // device.nozzle.src_id, with tar_id the dock it goes back to. Both read 21 on 2026-12-04
    // with the hotend that had been in dock 21 mounted at position 0, and both read 16 on
    // 2026-11-28 with dock 16's mounted — matched by serial, both ways round. It is the dock
    // being printed from, so the page marks that dock rather than drawing it as empty.
    const DOCKS = [16, 17, 18, 19, 20, 21];
    const docked = new Map(list.filter((n) => Number(n.id) >= 16).map((n) => [Number(n.id), n]));
    const positions = [...new Set([...DOCKS, ...docked.keys()])].sort((a, b) => a - b);

    // The smart hotend on the carriage: tracked, and not also sitting in a dock. A standard H2
    // nozzle has no serial and never came out of the bay, so it can never match.
    const dockedSerials = new Set([...docked.values()].map((n) => n.sn));
    const fitted = extruders.find((e) => e.present && e.serial && !dockedSerials.has(e.serial)) || null;
    const emptyDocks = positions.filter((p) => !docked.has(p));
    const srcId = this.#num(dev.nozzle?.src_id);
    // src_id settles it when it names an empty dock. When it does not — a firmware that stops
    // reporting it, say — a single empty dock is still unambiguous. Two empty docks and no
    // usable src_id is not guessed at: nothing is marked.
    const inUseAt = !fitted
      ? null
      : emptyDocks.includes(srcId) ? srcId
      : emptyDocks.length === 1 ? emptyDocks[0]
      : null;

    const bay = positions.map((position, i) => {
      const entry = docked.get(position);
      const inUse = position === inUseAt;
      const base = entry
        ? describe(entry)
        : {
            position,
            present: false,
            // An empty dock in use is described by the hotend that came out of it.
            tracked: inUse ? fitted.tracked : false,
            type: inUse ? fitted.type : null,
            diameter: inUse ? fitted.diameter : null,
            serial: inUse ? fitted.serial : null,
            printSeconds: inUse ? fitted.printSeconds : null,
            filament: inUse ? fitted.filament : null,
          };
      // slot is the dock as it reads on the machine, 1-6; position is the printer's own id.
      return { ...base, position, slot: i + 1, family: 'induction', inUse, fittedTo: inUse ? fitted.side : null };
    });

    return { extruders, bay };
  }

  // The printer's own warnings. Each is two 32-bit words making the HMS code people look up:
  // attr's high word, attr's low word, code's high word, code's low word.
  //
  // Confirmed against a live one on 2026-11-28 — the printer reported attr 201327360 /
  // code 196616 while the AI paused a print, which comes out as 0C00_0300_0003_0008, exactly
  // the code Bambu's own list gives for a possible spaghetti failure.
  //
  // Severity IS decoded now: the high half of the second word. Across Bambu's whole published
  // list it only ever takes three values — 1 fatal (670 codes), 2 serious (1217) and 3 minor
  // (134) — so there is no fourth level waiting to be mishandled. See hms.js.
  //
  // What a code MEANS is not decided here. This builds the code and reads the seriousness off
  // it; the sentence comes from Bambu's published list, which the server joins on afterwards —
  // it is 2,000 entries loaded from a file, which is no business of a status builder.
  #hms() {
    const list = this.#raw.hms;
    if (!Array.isArray(list)) return [];
    const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(4, '0');
    return list
      .filter((h) => h && (h.attr != null || h.code != null))
      .map((h) => {
        const attr = Number(h.attr) >>> 0;
        const code = Number(h.code) >>> 0;
        const groups = [hex(attr >>> 16), hex(attr & 0xffff), hex(code >>> 16), hex(code & 0xffff)];
        return {
          // What people search for, and what the printer's own screen shows.
          code: `HMS_${groups.join('_')}`,
          // The same thing without separators, which is how the published list keys it.
          ecode: groups.join(''),
          severity: severityOf(code),
        };
      });
  }

  // print_error is a separate namespace from HMS, with its own published list of sentences;
  // 0x03008003, for instance, is the AI monitor's spaghetti alert. Shown as the grouped hex
  // people search for rather than as a bare 50364419.
  #errorCode() {
    const value = this.#num(this.#raw.print_error);
    if (!value) return null;
    const hex = (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
    return `${hex.slice(0, 4)}_${hex.slice(4)}`;
  }

  // Temperatures under print.device are packed: the target in the high 16 bits, the current
  // reading in the low 16. At idle the target is 0, so the value looks like a plain temperature
  // and the packing is easy to miss — print.device.ctc.info.temp reads 31 with the chamber
  // heater off, but 11141156 (target 170, now 36) is what a heating nozzle looks like.
  // Verified live on an H2C, 2026-11-29.
  #packedTemp(value) {
    const raw = this.#num(value);
    if (raw == null) return { now: null, target: null };
    if (raw < 0) return { now: null, target: null };
    const now = raw & 0xffff;
    const target = raw >>> 16;
    return { now, target: target || null };
  }

  // The nozzle temperature the page shows: the one that is printing.
  //
  // print.nozzle_temper and nozzle_target_temper are the single-nozzle fields, and on a
  // two-extruder machine they do not follow the toolhead — they mirror extruder 0 whether or
  // not extruder 0 is the one on the plate. Caught mid-print with the second extruder at
  // 250/250 off the AMS HT while the pair read 46/25, so the card showed a cooling idle nozzle
  // against an ambient target and called it the print's.
  //
  // Each extruder carries its own packed temperature instead, so the current one is the answer
  // and the legacy pair is only the fallback for printers with one nozzle. `extruder` goes out
  // with it so the page can name the side, by way of EXTRUDERS in #tools — the data itself has
  // no idea which of the two is on the left.
  #nozzle(p) {
    const head = this.#toolhead();
    if (head) {
      const t = this.#packedTemp(head.entry.temp);
      if (t.now != null) {
        return { ...t, extruder: head.current, side: EXTRUDER_SIDES[head.current] ?? null };
      }
    }
    return {
      now: this.#num(p.nozzle_temper),
      target: this.#num(p.nozzle_target_temper),
      extruder: null,
      side: null,
    };
  }

  // Called on every push, so no stage is missed however briefly it is set.
  #noteStage() {
    const job = String(this.#raw.job_id || this.#raw.subtask_id || this.#raw.task_id || '') || null;
    // A new job starts a fresh list. Losing it on reconnect is fine: the alternative is showing
    // the previous job's stages against this one.
    if (job !== this.#stagesJob) {
      this.#stagesJob = job;
      this.#stagesSeen = [];
    }
    const code = this.#num(this.#raw.stg_cur);
    if (code == null || code < 0) return;
    const last = this.#stagesSeen[this.#stagesSeen.length - 1];
    if (last && last.code === code) return;
    if (last) last.until = Date.now();
    this.#stagesSeen.push({ code, at: Date.now(), until: null });
    // A job cannot plausibly go through more than this; the cap stops a flapping stage from
    // growing the list without bound.
    if (this.#stagesSeen.length > 120) this.#stagesSeen.shift();
  }

  // Where the job is in its start-up and printing sequence. stg_cur is -1 between jobs.
  // stg is the whole plan for this job in order, so slicing it at the current stage gives
  // what is still to come — which is the useful part while the printer grinds through
  // calibration for several minutes before anything is laid down.
  #stage() {
    const code = this.#num(this.#raw.stg_cur);
    if (code == null || code < 0) return null;

    const planned = Array.isArray(this.#raw.stg)
      ? this.#raw.stg.filter((v) => Number.isInteger(v))
      : [];
    const at = planned.indexOf(code);
    const upcoming = at >= 0 ? planned.slice(at + 1) : [];

    return {
      code,
      name: stageName(code),
      // Null rather than 0 so the page can tell "no plan reported" from "nothing left".
      step: at >= 0 ? at + 1 : null,
      steps: planned.length || null,
      upcoming: upcoming.map((c) => ({ code: c, name: stageName(c) })),
      // Every stage this job has actually been through, including the ones too brief for the
      // page to have caught by polling. Seconds, so the page need not do the arithmetic.
      seen: this.#stagesSeen.map((e) => ({
        code: e.code,
        name: stageName(e.code),
        seconds: Math.round(((e.until ?? Date.now()) - e.at) / 1000),
      })),
    };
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

  // The printer hands out a presigned URL to the job's own .3mf when the job came from the
  // cloud. It is a credential with about an hour to live, so it is **not** part of status():
  // that is served to the browser. Only the thumbnail fetcher, server side, ever sees it.
  cloudModel() {
    const p = this.#raw;
    const url = typeof p.url === 'string' ? p.url : '';
    if (!url.startsWith('https://')) return null;
    return { url, printType: typeof p.print_type === 'string' ? p.print_type : null };
  }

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
      nozzle: this.#nozzle(p),
      bed: { now: this.#num(p.bed_temper), target: this.#num(p.bed_target_temper) },
      // The H2 reports the chamber under device.ctc ("chamber temperature control"); older
      // models used print.chamber_temper.
      chamber: this.#packedTemp(p.device?.ctc?.info?.temp).now ?? this.#num(p.chamber_temper),
      // What identifies this particular job, so a start time can be pinned to it and it can be
      // told apart from the next one. All three of these carry the same value on this printer;
      // the fallbacks are in case a firmware drops one.
      jobKey: String(p.job_id || p.subtask_id || p.task_id || '') || null,
      // Which plate of the project is printing, for picking the right picture out of the 3mf.
      plate: this.#num(p.plate_idx) ?? this.#num(p.plate_id) ?? 1,
      stage: this.#stage(),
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
