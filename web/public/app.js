// Two jobs. One: poll what the printer is doing (/api/status, from its MQTT) and show it. Two:
// play the camera while — and only while — a job is on the bed, because the server serves the
// stream only then. The camera is dialled on demand, so the first playlist request can 404 for a
// couple of seconds, and the printer can drop the connection at any time: the rest is retry and
// live-edge chasing.

const SRC = '/cam/index.m3u8';

// An opaque id for this tab, so the server can count who is watching. sessionStorage, not
// local: it belongs to this tab and this visit, and goes when the tab does.
const VIEWER_ID = (() => {
  const key = 'print.viewer';
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = (crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
    sessionStorage.setItem(key, id);
  }
  return id;
})();
const STATUS_POLL_MS = 3000;

const video = document.getElementById('video');
const frameEl = document.querySelector('.frame');
const overlay = document.getElementById('overlay');
const overlayText = document.getElementById('overlay-text');
const retryBtn = document.getElementById('retry');
const badge = document.getElementById('status');
const statusText = document.getElementById('status-text');
const watchers = document.getElementById('watchers');
const liveBtn = document.getElementById('live');
const fullscreenBtn = document.getElementById('fullscreen');

let hls = null;
let attempt = 0;
let retryTimer = null;
// Whether the camera is meant to be running at all — set by the job gate near the bottom.
let streaming = false;

const LABELS = {
  live: 'Live',
  connecting: 'Connecting',
  paused: 'Paused',
  idle: 'Camera off',
  error: 'Off air',
};

function setState(state, message) {
  badge.dataset.state = state;
  // Drives where the plate picture sits: filling the frame until there is video to show.
  frameEl.toggleAttribute('data-live', state === 'live');
  statusText.textContent = LABELS[state];
  if (state === 'live') {
    overlay.hidden = true;
    return;
  }
  overlay.hidden = false;
  overlay.dataset.state = state;
  overlayText.textContent = message || '';
  retryBtn.hidden = state === 'connecting';
  retryBtn.textContent = state === 'paused' ? 'Watch' : 'Try again';
}

// Autoplay is blocked often enough (Safari, iOS low-power mode, a browser that has never been
// given permission) that it needs a way out: a button, rather than a frozen first frame under a
// spinner that never stops.
function tryPlay() {
  video.play().catch(() => {
    if (badge.dataset.state !== 'live') setState('paused', 'Ready — the browser is waiting for a tap.');
  });
}

// Back off a little each time, but never so far that a printer coming back takes ages to show.
function scheduleRetry(message) {
  if (!streaming) return; // the job ended; the gate decides when to come back
  attempt++;
  const wait = Math.min(1500 * attempt, 8000);
  setState(attempt > 2 ? 'error' : 'connecting', message);
  if (attempt > 2) {
    overlayText.textContent = `${message} Retrying…`;
    retryBtn.hidden = true;
  }
  clearTimeout(retryTimer);
  retryTimer = setTimeout(start, wait);
}

function teardown() {
  clearTimeout(retryTimer);
  if (hls) {
    hls.destroy();
    hls = null;
  }
}

function goLive() {
  if (hls) {
    hls.startLoad(-1);
    if (hls.liveSyncPosition != null) video.currentTime = hls.liveSyncPosition;
  } else if (video.seekable.length) {
    video.currentTime = video.seekable.end(video.seekable.length - 1);
  }
  tryPlay();
}

function start() {
  teardown();
  setState('connecting', attempt === 0 ? 'Waking the camera…' : 'Reaching the printer…');

  // Safari (and iOS, where MSE is off) plays HLS in the <video> itself.
  const native = video.canPlayType('application/vnd.apple.mpegurl');
  if (!window.Hls?.isSupported() && native) {
    video.src = SRC;
    tryPlay();
    return;
  }

  if (!window.Hls?.isSupported()) {
    setState('error', 'This browser cannot play the stream.');
    retryBtn.hidden = true;
    return;
  }

  hls = new Hls({
    // Stay near the live edge: three segments back, and catch up gently if we drift.
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: 10,
    maxLiveSyncPlaybackRate: 1.5,
    manifestLoadingMaxRetry: 2,
    manifestLoadingRetryDelay: 1000,
    levelLoadingMaxRetry: 4,
    fragLoadingMaxRetry: 4,
    backBufferLength: 30,
  });

  hls.on(Hls.Events.MANIFEST_PARSED, tryPlay);

  hls.on(Hls.Events.ERROR, (_evt, data) => {
    if (!data.fatal) return;
    switch (data.type) {
      case Hls.ErrorTypes.NETWORK_ERROR:
        // 404 while mediamtx is still dialling the printer, or the printer went away.
        scheduleRetry('The camera is not answering.');
        break;
      case Hls.ErrorTypes.MEDIA_ERROR:
        hls.recoverMediaError();
        break;
      default:
        scheduleRetry('The stream stopped.');
    }
  });

  hls.loadSource(SRC);
  hls.attachMedia(video);
}

// The stream knows its own size; take the frame's shape from it rather than assuming.
video.addEventListener('loadedmetadata', () => {
  const { videoWidth: w, videoHeight: h } = video;
  if (!w || !h) return;
  const ratio = w / h;
  if (Math.abs(ratio - CAMERA_RATIO) < 0.001) return;
  CAMERA_RATIO = ratio;
  document.documentElement.style.setProperty('--cam-ar', ratio.toFixed(4));
  fitToWindow();
});

// The picture is live once frames are actually arriving.
video.addEventListener('playing', () => {
  attempt = 0;
  setState('live');
});
video.addEventListener('waiting', () => {
  if (badge.dataset.state === 'live') statusText.textContent = 'Buffering';
});
// Ignored while the camera is deliberately off: clearing the <video> fires an error of its own.
video.addEventListener('error', () => {
  if (streaming) scheduleRetry('The stream stopped.');
});

// Coming back to the tab after a while leaves us far behind; jump forward rather than play
// several minutes of old print.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && badge.dataset.state === 'live') goLive();
});

retryBtn.addEventListener('click', () => {
  // Blocked autoplay only needs the tap it was waiting for; a real failure needs a fresh start.
  if (badge.dataset.state === 'paused') return tryPlay();
  attempt = 0;
  start();
});
liveBtn.addEventListener('click', goLive);

fullscreenBtn.addEventListener('click', () => {
  const frame = document.querySelector('.frame');
  if (document.fullscreenElement) document.exitFullscreen();
  else if (frame.requestFullscreen) frame.requestFullscreen().catch(() => {});
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone
});

// The page takes its name from wherever it is being served, so a copy of this deployed for
// another printer carries the right title without anybody editing it.
(() => {
  const host = location.hostname || 'print';
  const [first, ...rest] = host.split('.');
  document.getElementById('brand-name').textContent = first;
  document.getElementById('brand-rest').textContent = rest.length ? `.${rest.join('.')}` : '';
  document.title = host;
})();

// ---------------------------------------------------------------- the printer's own report

const panel = document.getElementById('status-panel');
const progress = document.getElementById('progress');
const progressFill = document.getElementById('progress-fill');
const jobName = document.getElementById('job-name');
const jobEta = document.getElementById('job-eta');
const stageLine = document.getElementById('job-stage');

// Short duration for the stage tooltip. Stages run from a second to several minutes.
function fmtStageTime(seconds) {
  if (seconds == null) return '—';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${m}m ${rest}s` : `${m}m`;
}
const out = {
  percent: document.getElementById('r-percent'),
  speed: document.getElementById('r-speed'),
  elapsed: document.getElementById('r-elapsed'),
  layer: document.getElementById('r-layer'),
  nozzle: document.getElementById('r-nozzle'),
  nozzleLabel: document.getElementById('r-nozzle-label'),
  bed: document.getElementById('r-bed'),
  chamber: document.getElementById('r-chamber'),
};

// What the printer calls each state, in words.
const STATE_WORDS = {
  IDLE: 'Idle',
  PREPARE: 'Getting ready',
  RUNNING: 'Printing',
  PAUSE: 'Paused',
  FINISH: 'Finished',
  FAILED: 'Failed',
  SLICING: 'Slicing',
};

function temp(t) {
  if (t?.now == null) return '—';
  return t.target ? `${Math.round(t.now)}° → ${Math.round(t.target)}°` : `${Math.round(t.now)}°`;
}

// 837 minutes reads better as 13h 57m.
function duration(mins) {
  if (mins == null || mins <= 0) return null;
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

// …and better still with the clock time it lands on: "8:17am 29/11/26". Worked out from the
// viewer's own clock, so it reads in their timezone, and recomputed on every poll — the
// printer's estimate moves about, so the finish time moves with it.
const pad2 = (n) => String(n).padStart(2, '0');

// "8:17am 29/11/26" for any moment, past or future.
function clockTime(when) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  const suffix = d.getHours() < 12 ? 'am' : 'pm';
  const hour = d.getHours() % 12 || 12;
  const date = `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;
  return `${hour}:${pad2(d.getMinutes())}${suffix} ${date}`;
}

function finishesAt(mins) {
  if (mins == null || mins <= 0) return null;
  return clockTime(Date.now() + mins * 60_000);
}

// ---------------------------------------------------------------- the side panel

const side = document.getElementById('side');
const printerModel = document.getElementById('printer-model');
const pFirmware = document.getElementById('p-firmware');
const pWifi = document.getElementById('p-wifi');
const pPrinted = document.getElementById('p-printed');
const hardwareBlock = document.getElementById('hardware-block');
const hardwarePairs = document.getElementById('hardware-pairs');
const toolheadBlock = document.getElementById('toolhead-block');
const bayBlock = document.getElementById('bay-block');
const carriage = document.getElementById('carriage');
const bay = document.getElementById('bay');
const amsBlock = document.getElementById('ams-block');
const amsUnits = document.getElementById('ams-units');
const hmsList = document.getElementById('hms-list');
const hmsHeading = document.getElementById('hms-heading');
const noticeList = document.getElementById('notice-list');
const warningDialog = document.getElementById('warning');
const warningBody = document.getElementById('warning-body');
const warningClose = document.getElementById('warning-close');
const lightsBlock = document.getElementById('lights-block');
const lightsList = document.getElementById('lights-list');
const captionModel = document.getElementById('caption-model');
const alertLine = document.getElementById('alert');
const poster = document.getElementById('poster');

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function fillPairs(dl, pairs) {
  dl.replaceChildren();
  for (const { label, value } of pairs) {
    dl.append(el('dt', null, label), el('dd', null, value));
  }
}

// ---------------------------------------------------------------- hotend icons

const SVG_NS = 'http://www.w3.org/2000/svg';

// Two silhouettes, drawn from the side the way the real parts look (user's reference photo,
// 2026-11-28). Both are 50 tall, so they render the same height side by side, but the standard
// hotend is deliberately much the wider box — at this size the width is what tells them apart
// far more than any detail inside them does.
//   standard  — the H2 hotend: finned heatsink, the square "caution hot" body, a stubby tip.
//   induction — the tool-changer hotend: a flat bracket, a long thin shaft, a bell and a tip.
const NOZZLES = {
  standard: {
    width: 26,
    centre: 13,
    parts: [
      { rect: [11, 0, 4, 2.5] }, // the plug on top
      // The heatsink, as the stack of separate fins it actually is — at this size that reads
      // far better than one block with lines scored across it.
      { rect: [3, 2.6, 20, 2.7], rx: 0.6 },
      { rect: [3, 6.2, 20, 2.7], rx: 0.6 },
      { rect: [3, 9.8, 20, 2.7], rx: 0.6 },
      { rect: [3, 13.4, 20, 2.7], rx: 0.6 },
      { rect: [2, 17.6, 22, 15.5], rx: 2 }, // the body that carries the warning label
      { rect: [8, 33.1, 10, 6] }, // the neck
      { path: 'M9.6 39.1 H16.4 L13.9 48 H12.1 Z' }, // tip
    ],
  },
  induction: {
    width: 16,
    centre: 8,
    parts: [
      { rect: [6.5, 0, 3, 2] }, // the knurled screw
      { rect: [1.5, 2, 13, 5.5], rx: 0.8 }, // the mounting bracket
      { rect: [3.6, 3.6, 2.6, 2.4], hollow: true }, // two cut-outs, to read as the real comb
      { rect: [9.8, 3.6, 2.6, 2.4], hollow: true },
      { rect: [6.2, 7.5, 3.6, 20], rx: 0.6 }, // the long shaft
      { path: 'M4.2 27.5 H11.8 L10.3 37.5 Q8 41 5.7 37.5 Z' }, // the bell
      { path: 'M7.2 40 H8.8 L8.35 46 H7.65 Z' }, // tip
    ],
  },
};

function svgEl(name, attrs) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

// filamentColour: a CSS colour when the hotend is holding filament, else null.
// vacant: draw the outline only, for a mount with nothing in it.
function nozzleIcon(family, filamentColour, vacant) {
  const spec = NOZZLES[family] || NOZZLES.induction;
  const svg = svgEl('svg', {
    viewBox: `0 0 ${spec.width} 50`,
    fill: 'currentColor',
    'aria-hidden': 'true',
    focusable: 'false',
  });

  for (const part of spec.parts) {
    let node;
    if (part.rect) {
      const [x, y, w, h] = part.rect;
      node = svgEl('rect', { x, y, width: w, height: h, rx: part.rx ?? 0.5 });
    } else if (part.line) {
      const [x1, y1, x2, y2] = part.line;
      node = svgEl('line', { x1, y1, x2, y2, stroke: '#11151d', 'stroke-width': 1.1 });
    } else {
      node = svgEl('path', { d: part.path });
    }
    // The bracket cut-outs are punched in the panel colour rather than really cut.
    if (part.hollow) node.setAttribute('fill', '#11151d');
    if (vacant) {
      node.setAttribute('fill', 'none');
      node.setAttribute('stroke', 'currentColor');
      node.setAttribute('stroke-width', 1);
      node.setAttribute('stroke-dasharray', '2 2');
    }
    svg.append(node);
  }

  // The filament itself: a thin line straight down the middle, in the colour that is loaded.
  // A darker backing line keeps a white or pale filament readable against the metal.
  if (filamentColour && !vacant) {
    const x = spec.centre;
    const bottom = family === 'standard' ? 47 : 45;
    svg.append(svgEl('line', {
      x1: x, y1: 3, x2: x, y2: bottom,
      stroke: '#05060a', 'stroke-width': 3.1, 'stroke-linecap': 'round',
    }));
    svg.append(svgEl('line', {
      x1: x, y1: 3, x2: x, y2: bottom,
      stroke: filamentColour, 'stroke-width': 1.7, 'stroke-linecap': 'round',
    }));
  }
  return svg;
}

// Rounded down, always: an odometer should never claim an hour the machine has not done.
function hoursMinutes(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return { h, m, text: h ? `${h}h ${m}m` : `${m}m` };
}

function printTime(seconds) {
  if (!seconds) return 'unused';
  return `${hoursMinutes(seconds).text} printed`;
}

// Total print time, as a reading rather than a sentence: the figures large and lined up, the
// units out of the way. The printer keeps no machine total — only a counter inside each
// hotend — so the tooltip says where the number came from and shows the parts it is made of.
function renderOdometer(odo) {
  if (!odo?.seconds) {
    pPrinted.replaceChildren(document.createTextNode('—'));
    pPrinted.title = 'Nothing counted yet';
    return;
  }
  const { h, m } = hoursMinutes(odo.seconds);
  pPrinted.replaceChildren(
    el('span', 'odo-n', String(h)),
    el('span', 'odo-u', 'h'),
    el('span', 'odo-n', String(m).padStart(2, '0')),
    el('span', 'odo-u', 'm'),
  );
  const parts = (odo.hotends || []).map((x) => {
    const bits = [x.seconds ? hoursMinutes(x.seconds).text : 'unused'];
    if (x.diameter) bits.push(`${x.diameter} mm`);
    bits.push(x.where || 'no longer on the machine');
    return `  ${bits.join(' · ')}`;
  });
  pPrinted.title = [
    'Every hour this printer has spent printing.',
    '',
    'The printer keeps no total of its own — only a counter inside each hotend — so these are',
    'added up and banked, hotends that have since left the machine included:',
    ...parts,
  ].join('\n');
}

// One mounted hotend: its picture, which side it is, and what is in it.
function toolTile(tool, { label, note, sub }) {
  const vacant = !tool.present;
  const node = el('div', `tool${tool.working ? ' working' : ''}${vacant ? ' vacant' : ''}`);
  node.append(nozzleIcon(tool.family, tool.filament?.colour, vacant));
  node.append(el('span', 'tool-label', label));
  if (note) node.append(el('span', 'tool-note', note));
  node.append(el('span', 'tool-sub', sub));
  // Everything that won't fit on screen goes in the tooltip.
  node.title = vacant
    ? 'Nothing fitted'
    : [
        `${tool.label} · position ${tool.position}`,
        `${tool.type || 'nozzle'} · ${tool.diameter} mm`,
        tool.filament ? `${tool.filament.material} ${tool.filament.colour || ''}`.trim() : 'no filament',
        // A standard H2 nozzle has no electronics, so there is nothing to report about it.
        tool.tracked ? printTime(tool.printSeconds) : 'no serial — not a smart hotend',
        tool.serial ? `serial ${tool.serial}` : null,
      ].filter(Boolean).join('\n');
  return node;
}

function renderTools(tools) {
  // The toolhead: drawn, in the order they sit on the machine.
  carriage.replaceChildren();
  for (const e of tools.extruders) {
    carriage.append(
      toolTile(e, {
        label: e.side,
        note: e.label,
        sub: e.present ? `${e.diameter} mm${e.filament ? ` · ${e.filament.material}` : ''}` : 'Empty',
      }),
    );
  }

  // The bay: all six docks as boxes, no pictures. One is normally empty because its hotend is
  // on the carriage — that one is marked "in use" and described by its hotend, since an empty
  // box there would hide the dock the printer is actually working out of.
  bay.replaceChildren();
  for (const t of tools.bay) {
    // In use means the dock is empty, so there is still something to say about it.
    const known = t.present || t.inUse;
    const box = el('div', `bay-item${t.inUse ? ' in-use' : ''}${known ? '' : ' empty-dock'}`);
    box.append(el('span', 'bay-slot', String(t.slot)));
    box.append(el('span', 'bay-size', known ? `${t.diameter} mm` : 'Empty'));
    const fila = el('span', 'bay-fila');
    // Six boxes two-up leave room for the bore and one more thing, so the filament's name
    // lives in the tooltip and a swatch stands in for it. The dock in use spends that space on
    // the words instead — the highlight must never carry the meaning by itself — and loses
    // nothing by it: its hotend is drawn in full, colour and all, in the toolhead above.
    if (t.inUse) {
      fila.append(el('span', 'bay-mark', 'In use'));
    } else if (known) {
      const chip = el('span', `chip${t.filament?.colour ? '' : ' empty'}`);
      if (t.filament?.colour) chip.style.background = t.filament.colour;
      fila.append(chip);
    }
    box.append(fila);
    box.title = [
      `Slot ${t.slot} · dock ${t.position}`,
      t.inUse ? `Fitted to the ${t.fittedTo?.toLowerCase() || 'carriage'} extruder` : null,
      known ? `${t.type || 'nozzle'} · ${t.diameter} mm` : 'Nothing in this dock',
      known ? (t.filament ? `${t.filament.material} ${t.filament.colour || ''}`.trim() : 'no filament') : null,
      known ? printTime(t.printSeconds) : null,
      t.serial ? `serial ${t.serial}` : null,
    ].filter(Boolean).join('\n');
    bay.append(box);
  }
}

// A drying cycle in progress: the countdown, and what it was set to do. The clock counts down
// in minutes, so the strip reads "9h 32m left" and ticks over about once a minute.
function dryingStrip(drying, anyRemembered) {
  const strip = el('div', 'ams-dry');
  const left = duration(drying.remaining);
  strip.append(el('span', 'ams-dry-mark', 'Drying'));
  const bits = [left && `${left} left`];
  if (drying.target != null) bits.push(`${Math.round(drying.target)}°`);
  if (drying.filament) bits.push(drying.filament);
  strip.append(el('span', 'ams-dry-note', bits.filter(Boolean).join(' · ')));

  const tip = ['This unit is running a drying cycle.'];
  if (drying.total) {
    const done = duration(drying.total - drying.remaining);
    tip.push(`${duration(drying.total)} cycle · ${done || 'just started'} done · ${left} left`);
  } else if (left) {
    tip.push(`${left} left`);
  }
  if (drying.target != null) tip.push(`Holding ${drying.target}°C`);
  if (drying.filament) tip.push(`Set for ${drying.filament}`);
  // Worth saying only where it explains something the reader can see below.
  if (anyRemembered) {
    tip.push('', 'The spools turn while a cycle runs, so the filament comes out of the feed path'
      + ' and the slots cannot be read. The spools below are what was last read from them.');
  }
  strip.title = tip.join('\n');
  return strip;
}

function renderAms(units) {
  amsUnits.replaceChildren();
  for (const unit of units) {
    const box = el('div', 'ams-unit');
    const head = el('div', 'ams-head');
    head.append(el('span', null, unit.name || `Unit ${unit.id}`));
    const bits = [];
    if (unit.temp != null) bits.push(`${unit.temp.toFixed(1)}°`);
    if (unit.humidity != null) bits.push(`${Math.round(unit.humidity)}% RH`);
    head.append(el('span', null, bits.join(' · ')));
    box.append(head);

    if (unit.drying) {
      box.append(dryingStrip(unit.drying, (unit.trays || []).some((t) => t.remembered)));
    }

    for (const spool of unit.trays) {
      // A slot the printer cannot read reports nothing at all, so the server hands over what
      // was last read from it instead. Shown, but never as though it were a live reading: a
      // remembered spool may have been taken out, swapped, or run down since.
      const seen = spool.remembered || null;
      const stale = !spool.material && !!seen;
      const colour = spool.colour || (stale ? seen.colour : null);
      const material = spool.material || (stale ? seen.material : null);
      const remain = spool.remain ?? (stale ? seen.remain : null);

      const row = el('div', `spool${spool.active ? ' active' : ''}${stale ? ' stale' : ''}`);
      const chip = el('span', `chip${colour ? '' : ' empty'}${stale ? ' stale' : ''}`);
      if (colour) chip.style.background = colour;
      row.append(chip);
      row.append(el('span', 'spool-name', material || 'Empty'));
      row.append(el('span', 'spool-remain', remain == null ? '' : `${remain}%`));
      if (stale) {
        row.title = [
          `${material} — last read ${clockTime(seen.seenAt) || 'at an unknown time'}.`,
          '',
          'The printer cannot read this slot at the moment, which is what happens while the'
          + ' filament is out of the feed path. This is remembered, not current: the spool may'
          + ' have been changed or used since.',
        ].join('\n');
      }
      box.append(row);
    }
    amsUnits.append(box);
  }
}

// Things worth saying that the printer never says itself, because they only exist in the
// history. One kind so far: a desiccant box whose humidity has been climbing all day.
function renderNotices(list) {
  noticeList.replaceChildren();
  for (const n of list) {
    if (n.kind !== 'humidity') continue;
    const div = el('div', 'notice');
    div.dataset.level = n.level;
    div.append(el('strong', null, `${n.name} humidity is climbing`));
    const rise = `${n.from}% → ${n.to}% over ${n.hours}h`;
    div.append(el('span', null, n.level === 'warn' ? `${rise}, and now high` : rise));
    div.append(el('span', 'notice-do', 'Check the seal and the desiccant'));
    div.title = [
      `Humidity inside ${n.name} has risen steadily: ${rise}, about ${n.perHour}% an hour.`,
      '',
      'A sealed box with live desiccant holds a low humidity and stays there. A steady climb'
      + ' means moisture is getting in faster than the desiccant can take it up — either the'
      + ' seal is not sealing, or the desiccant has had all it can hold.',
      '',
      'Measured as the median hour-on-hour trend across the last 24 hours, so one odd hour'
      + ' cannot cause this. A drying cycle switches the check off, since the humidity always'
      + ' climbs back afterwards and that climb means nothing.',
    ].join('\n');
    noticeList.append(div);
  }
}

// How seriously the printer is taking it, and what that means for the person reading. Bambu's
// own three levels, with the sentence each one is shorthand for.
const SEVERITY = {
  fatal: { word: 'Fatal', means: 'The printer treats this as fatal. It will usually stop, and it needs attention before it can carry on.' },
  serious: { word: 'Serious', means: 'Something is wrong. The printer can often keep going, but this is worth looking at rather than clearing.' },
  minor: { word: 'Minor', means: 'The printer is telling you about something it noticed. It normally carries on regardless.' },
};

// The first line of a warning: what it means if anyone has said, the code if nobody has.
const warningTitle = (h) => h.text || `Undocumented warning ${h.code.replace(/^HMS_/, '')}`;

// Bambu's descriptions run to a couple of sentences — what happened, then what to do about it,
// up to 334 characters of it. All of that belongs in the panel; in a side panel barely wider
// than a phone it would be a wall. The first sentence is reliably the what, so the list gets
// that and the panel gets the lot.
function gist(text) {
  const first = text.match(/^.*?[.!?](?=\s|$)/);
  return first ? first[0] : text;
}

// Warnings open a panel rather than a link. The link used to go to Bambu's wiki, where the
// page for a given code usually does not exist — so the explanation now lives here, where it
// can be guaranteed to be the one belonging to the code on screen.
function renderHms(list, notices) {
  hmsList.replaceChildren();
  // Nothing wrong is the normal case and says all it needs to in one quiet line; the heading
  // appears only when there is something to head — an advisory counts.
  hmsHeading.hidden = !list.length && !notices.length;
  if (!list.length) {
    // "No warnings" under a warning reads as a contradiction. It means no fault reported by
    // the printer, which is worth saying when that is the whole story and not when it isn't.
    if (!notices.length) hmsList.append(el('span', 'hms-ok', 'No warnings'));
    return;
  }
  for (const h of list) {
    const button = el('button', 'hms-item');
    button.type = 'button';
    if (h.severity) button.dataset.severity = h.severity;
    button.append(el('strong', null, gist(warningTitle(h))));
    const foot = el('span', 'hms-foot');
    if (h.severity) foot.append(el('span', 'hms-sev', SEVERITY[h.severity].word));
    foot.append(el('code', null, h.code));
    button.append(foot);
    button.title = 'What this means';
    button.addEventListener('click', () => showWarning(h));
    hmsList.append(button);
  }
}

// Everything known about one warning, in a panel: what it means, how seriously the printer
// takes it, where the words came from, and the code itself for anyone who wants to search.
function showWarning(h) {
  warningBody.replaceChildren();

  warningBody.append(el('p', 'warn-text', warningTitle(h)));

  if (!h.text) {
    warningBody.append(el('p', 'warn-note',
      'Bambu publish no description for this code, and it is not one this printer has been seen'
      + ' raising before. The printer\u2019s own screen will have a sentence for it \u2014 that is'
      + ' the place to look.'));
  }

  const facts = el('dl', 'warn-facts');
  const add = (term, value) => {
    facts.append(el('dt', null, term));
    facts.append(el('dd', null, value));
  };
  add('Code', h.code);
  if (h.severity) add('Severity', SEVERITY[h.severity].word);
  add('Source', h.source === 'bambu' ? 'Bambu\u2019s published code list'
    : h.source === 'observed' ? 'Transcribed from Bambu\u2019s own software for this printer \u2014 it is not in their published list'
      : 'Nothing published, nothing recorded');
  warningBody.append(facts);

  if (h.severity) warningBody.append(el('p', 'warn-note', SEVERITY[h.severity].means));

  // A search rather than a deep link. Bambu's per-code pages live at /en/hmscode/<code>-<slug>,
  // and the slug is a human-written title that cannot be derived from the code — so there is no
  // URL to build. Their own wiki tells you to search the code with a hyphen every four
  // characters, so that is exactly what this does.
  const a = el('a', 'warn-link', 'Look this code up on Bambu\u2019s wiki');
  const hyphenated = h.code.replace(/^HMS_/, '').replace(/_/g, '-');
  a.href = `https://wiki.bambulab.com/en/search?q=${encodeURIComponent(hyphenated)}`;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  warningBody.append(a);

  warningDialog.showModal();
}

function renderLights(list) {
  lightsList.replaceChildren();
  for (const light of list) {
    const li = el('li');
    li.append(el('span', null, light.name));
    const mode = el('span', 'mode', light.mode);
    mode.dataset.on = light.mode === 'off' ? 'no' : 'yes';
    li.append(mode);
    lightsList.append(li);
  }
}

// Everything in the side panel changes rarely — firmware and hardware never, the AMS only when
// a spool is swapped. Rebuilding it on every three-second poll would churn the DOM for nothing
// and wipe any text the reader had selected, so it is only redrawn when something differs.
let lastSide = '';

function renderSide(s) {
  side.hidden = !s.online;
  if (side.hidden) return;

  // The Wi-Fi reading moves with every push, so it is written straight out each poll and kept
  // out of the comparison below — otherwise the panel would rebuild every three seconds anyway.
  const id = s.printer || {};
  if (id.model) {
    printerModel.textContent = id.model;
    captionModel.textContent = id.model;
  }
  pFirmware.replaceChildren(document.createTextNode(id.firmware || '—'));
  if (s.firmwareUpdate) {
    const tag = el('span', 'update-badge', 'update');
    tag.title = `${s.firmwareUpdate} is waiting on the printer`;
    pFirmware.append(tag);
  }
  pWifi.textContent = id.wifi || '—';
  // Climbs by a minute at a time while a print runs, so it is written out each poll and kept
  // out of the comparison below, exactly like the Wi-Fi reading.
  renderOdometer(s.odometer);

  const fingerprint = JSON.stringify([id.model, s.hardware, s.tools, s.ams, s.hms, s.lights, s.notices]);
  if (fingerprint === lastSide) return;
  lastSide = fingerprint;

  hardwareBlock.hidden = !s.hardware?.length;
  if (!hardwareBlock.hidden) fillPairs(hardwarePairs, s.hardware);

  toolheadBlock.hidden = !s.tools?.extruders?.length;
  bayBlock.hidden = !s.tools?.bay?.some((t) => t.present || t.inUse);
  if (s.tools) renderTools(s.tools);

  amsBlock.hidden = !s.ams?.length;
  if (!amsBlock.hidden) renderAms(s.ams);

  renderNotices(s.notices || []);
  renderHms(s.hms || [], s.notices || []);

  lightsBlock.hidden = !s.lights?.length;
  if (!lightsBlock.hidden) renderLights(s.lights);
}

// ---------------------------------------------------------------- the bottom panel

let posterJob = null;

// The plate's picture, if the printer kept the sliced file where it can be read. Asked for
// once per job: a miss is the normal case for a cloud print and must not be retried on a loop.
function updatePoster(s) {
  const key = s.active ? s.jobKey : null;
  if (key === posterJob) return;
  posterJob = key;
  if (!key) {
    poster.hidden = true;
    poster.removeAttribute('src');
    return;
  }
  poster.hidden = true;
  poster.src = `/api/thumbnail?job=${encodeURIComponent(key)}`;
}
poster.addEventListener('load', () => { poster.hidden = false; });
poster.addEventListener('error', () => { poster.hidden = true; });

function renderStatus(s) {
  renderSide(s);
  updatePoster(s);

  // How many pages are open on this, shown beside Live. Hidden until the first count lands so
  // the pill never flashes a wrong number.
  const n = s.viewers;
  watchers.hidden = !n;
  if (n) {
    watchers.textContent = String(n);
    watchers.title = n === 1 ? 'You are the only one watching' : `${n} people watching`;
  }

  panel.hidden = !s.online || !s.state;
  if (panel.hidden) return;

  // The job's name is the link where there is somewhere to link to, rather than a separate
  // line underneath saying the same thing.
  const title = s.job || STATE_WORDS[s.state] || s.state;
  if (s.provenance) {
    const a = el('a', null, title);
    a.href = s.provenance.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.title = `Open on ${s.provenance.source}`;
    jobName.replaceChildren(a);
  } else {
    jobName.replaceChildren(document.createTextNode(title));
  }

  // A warning belongs where the job is, not only in the side panel: a paused print saying
  // nothing but "Paused" is exactly the moment somebody opened the page for.
  const warning = (s.hms || [])[0];
  alertLine.hidden = !warning && !s.errorCode;
  if (!alertLine.hidden) {
    alertLine.replaceChildren();
    // What it actually says, in preference to the fact that it said something — but the short
    // form of it. "Front door open." is the whole news; the paragraph about where the setting
    // lives belongs in the panel, not across the top of the picture. The warning's own words
    // first, then the separate print_error list, and only then the generic line, which now
    // means "a code nobody has published a word about" rather than "we never look".
    const text = warning?.text ? gist(warning.text)
      : s.errorText ? gist(s.errorText)
        : (s.state === 'PAUSE' ? 'The printer has stopped and is reporting a fault' : 'The printer is reporting a fault');
    alertLine.append(el('strong', null, text));
    const codes = [warning?.code, s.errorCode && `error ${s.errorCode}`].filter(Boolean).join(' · ');
    if (codes) {
      if (warning) {
        // Opens the same panel as the side-panel entry rather than leaving the page.
        const button = el('button', 'alert-code', codes);
        button.type = 'button';
        button.title = 'What this means';
        button.addEventListener('click', () => showWarning(warning));
        alertLine.append(button);
      } else {
        alertLine.append(el('span', null, codes));
      }
    }
  }

  // A paused printer's "time left" stops counting down, so the clock time it implies would be
  // wrong — the countdown still shows, but without a finish time pinned to it.
  const left = duration(s.remaining);
  const ends = s.state === 'PAUSE' ? null : finishesAt(s.remaining);
  jobEta.textContent = s.active && left
    ? `${left} left${ends ? ` (${ends})` : ''}`
    : STATE_WORDS[s.state] || s.state;

  const pct = s.percent ?? 0;
  progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  progress.setAttribute('aria-valuenow', String(Math.round(pct)));
  progress.hidden = !s.active;

  out.percent.textContent = s.percent == null ? '—' : `${Math.round(s.percent)}%`;

  // The stage the job is in. Code 0 is plain printing, which the progress bar already says,
  // so the line is hidden for it and the layout keeps its height. Anything else — levelling,
  // calibration, a filament change — is worth a word, with the rest of the plan on hover.
  const st = s.stage;
  if (!st || st.code === 0 || !s.active) {
    stageLine.hidden = true;
    stageLine.textContent = '';
    stageLine.removeAttribute('title');
  } else {
    stageLine.hidden = false;
    stageLine.textContent = st.step && st.steps
      ? `${st.name} · step ${st.step} of ${st.steps}`
      : st.name;
    // The whole sequence on hover: what it has been through (with how long each took, since
    // some pass in a second) and what is left. The server latches the former, because polling
    // this page every few seconds is nowhere near fast enough to catch them all.
    const parts = [];
    if (st.seen?.length > 1) {
      const done = st.seen.slice(0, -1);
      parts.push('Done:\n' + done.map((d) => `· ${d.name} (${fmtStageTime(d.seconds)})`).join('\n'));
    }
    if (st.upcoming?.length) {
      parts.push('Still to come:\n' + st.upcoming.map((u) => `· ${u.name}`).join('\n'));
    }
    if (parts.length) stageLine.title = parts.join('\n\n');
    else stageLine.removeAttribute('title');
  }

  // The speed preset, and the multiplier only when it isn't the plain 100%.
  out.speed.textContent = s.speed
    ? s.speed.name + (s.speed.percent && s.speed.percent !== 100 ? ` · ${s.speed.percent}%` : '')
    : '—';

  // How long it has been going. A "~" marks a start time wound back from the progress rather
  // than watched from the beginning.
  const startedAt = s.started?.startedAt;
  if (s.active && startedAt) {
    const mins = Math.max(0, Math.round((Date.now() - startedAt) / 60_000));
    out.elapsed.textContent = (s.started.startEstimated ? '~' : '') + (duration(mins) || '0m');
    out.elapsed.parentElement.title = `started ${clockTime(startedAt)}`
      + (s.started.startEstimated ? '\n(worked back from the progress — this print was already running)' : '');
  } else {
    out.elapsed.textContent = '—';
    out.elapsed.parentElement.removeAttribute('title');
  }
  out.layer.textContent = s.layers ? `${s.layer ?? 0} / ${s.layers}` : '—';
  out.nozzle.textContent = temp(s.nozzle);
  // Two-nozzle machines swap mid-job, and the pair of numbers alone gives no clue which one you
  // are looking at. Printers with a single nozzle send no side and keep the bare word.
  out.nozzleLabel.textContent = s.nozzle?.side ? `${s.nozzle.side} nozzle` : 'Nozzle';
  out.bed.textContent = temp(s.bed);
  out.chamber.textContent = s.chamber == null ? '—' : `${Math.round(s.chamber)}°`;

}

// The camera follows the job: started when one begins, torn down when it ends, so an idle
// printer is never dialled and never streamed.
function stopStream(state, message) {
  streaming = false;
  teardown();
  attempt = 0;
  video.removeAttribute('src');
  video.load();
  setState(state, message);
  retryBtn.hidden = true;
  liveBtn.disabled = true;
  fullscreenBtn.disabled = true;
}

function applyGate(s) {
  if (s.requireJob === false || s.active) {
    if (!streaming) {
      streaming = true;
      attempt = 0;
      liveBtn.disabled = false;
      fullscreenBtn.disabled = false;
      start();
    }
    return;
  }
  if (streaming || badge.dataset.state !== 'idle') {
    stopStream(
      'idle',
      s.online
        ? `Nothing printing — the camera is off. (${STATE_WORDS[s.state] || s.state || 'Idle'})`
        : 'The printer is not reachable.',
    );
  }
}

async function pollStatus() {
  try {
    const res = await fetch(`/api/status?v=${encodeURIComponent(VIEWER_ID)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const s = await res.json();
    renderStatus(s);
    applyGate(s);
    checkFinished(s);
  } catch {
    // The page server is down or the network dropped; leave whatever is on screen and try again.
  }
  setTimeout(pollStatus, STATUS_POLL_MS);
}

// ---------------------------------------------------------------- fitting the window
//
// On a wide screen the whole page is meant to sit in the window with nothing to scroll, so the
// camera gets whatever height is left once the job panel and the controls have taken theirs.
// It can't be done in CSS alone: the column's width comes from the camera's height, and the
// job panel's height comes back from that width (a long job name wraps), so the two chase each
// other. Measuring settles it in a couple of passes.

const root = document.documentElement;
const mainEl = document.querySelector('main');
const mainCol = document.querySelector('.main-col');
const headerEl = document.querySelector('.bar');
// There is no footer any more, but keep the lookup so the measurement below still reads
// naturally if one ever comes back.
const footerEl = document.querySelector('footer');
// The camera's shape. 1680x1080 is this printer's, but it is replaced by whatever the stream
// actually reports, so another Bambu model (720p on an X1 or P1) gets its own frame rather
// than black bars. Kept in a CSS variable too, since the layout is sized from it.
let CAMERA_RATIO = 1680 / 1080;
// Below this the camera is too small to be worth the trick, and the page is better off
// scrolling like an ordinary one.
const MIN_VIDEO_H = 300;

// How much height there is for the viewer, worked out from the window rather than from the
// laid-out page: the page's own height depends on whether this succeeds, so measuring it here
// would make the two chase each other.
function availableHeight() {
  const body = getComputedStyle(document.body);
  const padding = parseFloat(body.paddingTop) + parseFloat(body.paddingBottom);
  const gaps = parseFloat(body.rowGap || '0') * 2; // header→main→footer
  const chrome = headerEl.offsetHeight + (footerEl?.offsetHeight || 0);
  // One gap per element that is actually there, not a fixed two.
  const rows = 1 + (headerEl ? 1 : 0) + (footerEl ? 1 : 0);
  return window.innerHeight - padding - (gaps / 2) * Math.max(0, rows - 1) - chrome;
}

function fitToWindow() {
  if (window.innerWidth <= 1100) {
    root.classList.remove('fitted');
    root.style.removeProperty('--video-h');
    return;
  }

  let next = 0;
  for (let pass = 0; pass < 3; pass++) {
    // Everything in the column that isn't the camera, plus the gaps between.
    const taken = [...mainCol.children]
      .filter((child) => child !== frameEl && !child.hidden)
      .reduce((sum, child) => sum + child.getBoundingClientRect().height, 0);
    const gaps = parseFloat(getComputedStyle(mainCol).rowGap || '0') * Math.max(0, mainCol.children.length - 1);

    const avail = availableHeight();
    const byHeight = avail - taken - gaps;
    // The column can't be wider than what's left beside the side panel either.
    const sideWidth = side.hidden ? 0 : side.getBoundingClientRect().width + 16;
    const byWidth = (mainEl.clientWidth - sideWidth) / CAMERA_RATIO;

    next = Math.floor(Math.min(byHeight, byWidth));

    // Too cramped to be worth it: hand the page back to the browser entirely.
    if (next < MIN_VIDEO_H) {
      root.classList.remove('fitted');
      root.style.removeProperty('--video-h');
      return;
    }

    // Size the camera to the height either way. The side panel has a natural height of its
    // own and may still overrun the window; that is worth a few pixels of scrolling rather
    // than abandoning the measurement and leaving a needlessly small picture.
    const current = parseFloat(root.style.getPropertyValue('--video-h')) || 0;
    root.style.setProperty('--video-h', `${next}px`);
    // Only pin the page shut once everything really is inside the window.
    root.classList.toggle('fitted', side.scrollHeight <= avail);
    if (Math.abs(next - current) < 2) break; // settled
  }
}

addEventListener('resize', fitToWindow);
// The panel and the job name change height as the printer reports things, so re-fit when they do.
new ResizeObserver(fitToWindow).observe(side);
new ResizeObserver(fitToWindow).observe(panel);

setState('connecting', 'Asking the printer what it is doing…');
fitToWindow();
pollStatus();

// ---------------------------------------------------------------- recent prints

const historyDialog = document.getElementById('history');
const historyBtn = document.getElementById('history-btn');
const historyClose = document.getElementById('history-close');
const historyBody = document.getElementById('history-body');

const OUTCOME_WORDS = {
  finished: 'Finished',
  failed: 'Failed',
  stopped: 'Stopped',
  superseded: 'Replaced',
};

function renderHistory(prints) {
  historyBody.replaceChildren();
  if (!prints.length) {
    historyBody.append(el('p', 'dim', 'Nothing recorded yet — prints are logged from now on.'));
    return;
  }
  for (const p of prints) {
    const row = el('div', 'print-row');
    row.append(el('span', 'print-name', p.name));
    row.append(el('span', 'print-when', clockTime(p.endedAt) || ''));

    const meta = el('div', 'print-meta');
    const outcome = el('span', 'outcome', OUTCOME_WORDS[p.outcome] || p.outcome);
    outcome.dataset.o = p.outcome;
    meta.append(outcome);
    // The run time, marked when the start had to be inferred rather than watched.
    const took = duration(Math.round(p.seconds / 60));
    if (took) meta.append(el('span', null, `${p.startEstimated ? '~' : ''}${took}`));
    if (p.startEstimated) meta.append(el('span', null, 'start estimated'));
    if (p.layers) meta.append(el('span', null, `${p.layers} layers`));
    if (p.outcome !== 'finished' && p.percent != null) meta.append(el('span', null, `stopped at ${Math.round(p.percent)}%`));
    if (p.provenance) {
      const a = el('a', null, p.provenance.source);
      a.href = p.provenance.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      meta.append(a);
    }
    if (p.video) {
      const watch = el('button', 'tl-btn', 'Watch timelapse');
      watch.type = 'button';
      watch.addEventListener('click', () => toggleTimelapse(p, row, watch));
      meta.append(watch);
    }
    row.append(meta);
    historyBody.append(row);
  }
}

// Takes a player out of a row and puts its button back. Dropping the src matters as much as
// pausing: a paused <video> with a src carries on downloading.
function closeTimelapse(row) {
  const video = row.querySelector('video.tl-video');
  if (!video) return;
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.remove();
  const button = row.querySelector('.tl-btn');
  if (button) {
    button.textContent = 'Watch timelapse';
    button.disabled = false;
  }
}

function stopTimelapses() {
  for (const row of historyBody.querySelectorAll('.print-row')) closeTimelapse(row);
}

// The button opens and closes the same player, so there is always a way back out. Only one plays
// at a time — two open players push everything below them out of reach.
async function toggleTimelapse(print, row, button) {
  if (row.querySelector('video.tl-video')) {
    closeTimelapse(row);
    return;
  }
  for (const other of historyBody.querySelectorAll('.print-row')) {
    if (other !== row) closeTimelapse(other);
  }

  // Addressed by end time, not job key — see timelapse.js: every print started without a
  // cloud task reports the same job_id of "0".
  const url = `/api/timelapse/${encodeURIComponent(print.endedAt)}`;
  button.disabled = true;
  button.textContent = 'Fetching…';
  try {
    // HEAD first: if the server still has to pull it off the card the wait is a few seconds, and
    // a <video> given a src that slow just looks broken. By the time the element gets the same
    // URL the file is on disk, which is also what makes seeking work.
    const res = await fetch(`${url}.mp4`, { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    button.textContent = 'Timelapse unavailable';
    return;
  }

  const video = el('video', 'tl-video');
  video.controls = true;
  video.preload = 'metadata';
  video.playsInline = true;
  // These have no audio track at all, so muting costs nothing and means the browser will let it
  // start on its own rather than refusing an unmuted autoplay.
  video.muted = true;
  video.poster = `${url}.jpg`;
  video.src = `${url}.mp4`;
  row.append(video);
  button.textContent = 'Hide timelapse';
  button.disabled = false;
  video.scrollIntoView({ block: 'nearest' });
  video.play().catch(() => { /* the controls are right there */ });
}

let historyRetry = null;

async function loadHistory() {
  const res = await fetch('/api/history', { cache: 'no-store' });
  const data = await res.json();
  renderHistory(data.prints || []);
  clearTimeout(historyRetry);
  // The card had not answered yet when the server replied. Ask again shortly — but not over the
  // top of a video somebody has already opened.
  if (!data.cardChecked && historyDialog.open) {
    historyRetry = setTimeout(() => {
      if (historyDialog.open && !historyBody.querySelector('video')) loadHistory().catch(() => {});
    }, 3000);
  }
}

async function openHistory() {
  historyBody.replaceChildren(el('p', 'dim', 'Loading…'));
  historyDialog.showModal();
  try {
    await loadHistory();
  } catch {
    historyBody.replaceChildren(el('p', 'dim', 'Could not read the history.'));
  }
}

historyBtn.addEventListener('click', openHistory);
historyClose.addEventListener('click', () => historyDialog.close());
historyDialog.addEventListener('close', () => {
  stopTimelapses();
  clearTimeout(historyRetry);
});
// Clicking the backdrop closes it too.
historyDialog.addEventListener('click', (e) => {
  if (e.target === historyDialog) historyDialog.close();
});

// ---------------------------------------------------------------- finish notifications
//
// Off unless asked for, and remembered per browser. The phone already gets these from Bambu's
// own app, so this is only for whichever machine has the page open.

const notifyBtn = document.getElementById('notify');
const NOTIFY_KEY = 'print.notify';
let notifyOn = localStorage.getItem(NOTIFY_KEY) === 'on';
let lastNotifiedKey = null;
let wasActive = null;

function paintNotifyButton() {
  const supported = 'Notification' in window;
  notifyBtn.hidden = !supported;
  notifyBtn.dataset.on = notifyOn ? 'yes' : 'no';
  notifyBtn.textContent = notifyOn ? 'Notifying' : 'Notify me';
  notifyBtn.title = notifyOn
    ? 'You will be told here when a print finishes. Click to stop.'
    : 'Be told in this browser when a print finishes';
}

notifyBtn.addEventListener('click', async () => {
  if (notifyOn) {
    notifyOn = false;
    localStorage.setItem(NOTIFY_KEY, 'off');
    paintNotifyButton();
    return;
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    notifyBtn.title = 'This browser has blocked notifications for the site';
    return;
  }
  notifyOn = true;
  localStorage.setItem(NOTIFY_KEY, 'on');
  paintNotifyButton();
});

// Watches the job gate rather than the state word: the moment a print stops being active is
// the moment worth telling someone about.
function checkFinished(s) {
  const active = !!s.active;
  if (wasActive === null) { wasActive = active; return; } // first poll: nothing has changed yet
  if (wasActive && !active && notifyOn && Notification.permission === 'granted') {
    const key = s.jobKey || 'last';
    if (key !== lastNotifiedKey) {
      lastNotifiedKey = key;
      const word = s.state === 'FAILED' ? 'failed' : 'finished';
      new Notification(`Print ${word}`, {
        body: s.job || 'The printer has stopped.',
        icon: '/icon.svg',
        tag: 'print-finished',
      });
    }
  }
  wasActive = active;
}

paintNotifyButton();

// ---------------------------------------------------------------- sensor history
//
// The printer only reports "now", so the server writes these down as they happen; this draws
// what it has. Plain SVG, like everything else here — no charting library.
//
// Humidity and temperature get separate charts on purpose. They share a time axis and nothing
// else, and two scales on one pair of axes invents a relationship that is not in the data.

const sensorsDialog = document.getElementById('sensors');
const sensorsBtn = document.getElementById('sensors-btn');
const sensorsClose = document.getElementById('sensors-close');
const sensorsBody = document.getElementById('sensors-body');
const sensorRange = document.getElementById('sensor-range');

// Fixed order, assigned per series and never cycled. These five are checked for colour-vision
// separation against this page's panel colour; adding a sixth means checking again.
const SERIES_COLOURS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b'];

// suggest forces a range to always be in view; minSpan stops a flat line being magnified into
// dramatic noise. Humidity is deliberately NOT pinned to 0-100: a desiccant box lives between
// about 5% and 25%, and the drift across that band is the whole reason to chart it. Filament
// is pinned, because a spool running from full to empty is the story there.
const CHARTS = [
  { group: 'humidity', title: 'AMS humidity', unit: '%', suggest: null, minSpan: 10, clamp: [0, 100] },
  { group: 'amstemp', title: 'AMS temperature', unit: '°C', suggest: null, minSpan: 5 },
  { group: 'temps', title: 'Hotends, bed and chamber', unit: '°C', suggest: null, minSpan: 20 },
  { group: 'filament', title: 'Filament remaining', unit: '%', suggest: [0, 100], clamp: [0, 100] },
];

const RANGES = [
  { hours: 6, label: '6h' },
  { hours: 24, label: '24h' },
  { hours: 24 * 7, label: '7d' },
  { hours: 24 * 30, label: '30d' },
];

let sensorHours = 24;
let sensorTable = false;

// Round numbers for an axis: 1, 2, 2.5 or 5 times a power of ten.
function niceStep(span, count) {
  const rough = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(rough) || 0);
  for (const m of [1, 2, 2.5, 5, 10]) if (mag * m >= rough) return mag * m;
  return mag * 10;
}

function axisTimes(from, to) {
  const span = to - from;
  const day = 86_400_000;
  const step = span > 20 * day ? 5 * day
    : span > 5 * day ? day
      : span > 2 * day ? 12 * 3_600_000
        : span > 12 * 3_600_000 ? 6 * 3_600_000
          : span > 4 * 3_600_000 ? 3_600_000
            : 30 * 60_000;
  const out = [];
  // Start on a round boundary in local time, so labels read 12:00 rather than 12:07.
  const first = new Date(from);
  first.setSeconds(0, 0);
  first.setMinutes(0);
  let t = first.getTime();
  while (t < from) t += step;
  for (; t <= to; t += step) out.push(t);
  return out;
}

const fmtAxisTime = (t, span) => {
  const d = new Date(t);
  if (span > 2 * 86_400_000) return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

// A gap longer than this means the server was not running or the printer was unreachable, and
// the line breaks rather than being drawn straight across time nobody observed. It has to be
// measured against the server's thinning bucket, not a fixed number of minutes: over a week the
// bucket is about twenty minutes on its own, and a fixed threshold broke every single segment.
const GAP_FLOOR = 20 * 60_000;
const gapLimit = (bucket) => Math.max(GAP_FLOOR, (bucket || 0) * 3);

// width/height are the real pixel size of the plot. The viewBox is set to match, so the SVG
// scales 1:1 and the labels are never squashed — a fixed viewBox stretched to fit condenses
// text horizontally whenever the box is not the shape it was drawn at.
function drawChart({ title, unit, suggest, minSpan, clamp, series, from, to, bucket, width, height }) {
  const GAP = gapLimit(bucket);
  const wrap = el('div', 'chart');
  const head = el('div', 'chart-head');
  head.append(el('h3', null, title));
  wrap.append(head);

  const drawn = series.filter((s) => s.points.length);
  if (!drawn.length) {
    wrap.append(el('p', 'dim', 'Nothing recorded for this period yet.'));
    return wrap;
  }

  // A legend whenever there is more than one line; with four or fewer the lines are labelled
  // directly as well, so identity never rests on colour alone.
  const direct = drawn.length <= 4;
  if (drawn.length > 1) {
    const legend = el('div', 'legend');
    for (const s of drawn) {
      const item = el('span', 'legend-item');
      const swatch = el('span', 'legend-swatch');
      swatch.style.background = s.colour;
      item.append(swatch, el('span', null, s.label));
      legend.append(item);
    }
    head.append(legend);
  }

  const W = Math.max(320, Math.round(width));
  const H = height;
  const padL = 42;
  // Room for the end-of-line labels, but never more than a third of a narrow chart.
  const padR = direct ? Math.min(108, Math.round(W / 3)) : 14;
  const padT = 10;
  const padB = 22;

  let lo = Infinity;
  let hi = -Infinity;
  for (const s of drawn) for (const [, v] of s.points) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (suggest) { lo = Math.min(lo, suggest[0]); hi = Math.max(hi, suggest[1]); }
  const span = Math.max(minSpan || 1, 1);
  if (hi - lo < span) {
    const mid = (hi + lo) / 2;
    lo = mid - span / 2;
    hi = mid + span / 2;
  }
  // Never show an impossible reading: a percentage has nowhere below zero to go.
  if (clamp) { lo = Math.max(lo, clamp[0]); hi = Math.min(hi, clamp[1]); }
  const step = niceStep(hi - lo, 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;

  const x = (t) => padL + ((t - from) / (to - from || 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo || 1)) * (H - padT - padB);

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`, class: 'chart-svg', style: `height:${H}px`,
    role: 'img', 'aria-label': `${title}, ${drawn.map((s) => s.label).join(', ')}`,
  });

  // Grid and the value axis, both recessive.
  for (let v = lo; v <= hi + 1e-9; v += step) {
    svg.append(svgEl('line', { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: 'c-grid' }));
    const label = svgEl('text', { x: padL - 6, y: y(v) + 4, class: 'c-axis', 'text-anchor': 'end' });
    label.textContent = `${Math.round(v * 10) / 10}${unit === '°C' ? '' : unit}`;
    svg.append(label);
  }
  const ticks = axisTimes(from, to);
  // Roughly 70px a label; drop every other one rather than let them collide.
  const everyNth = Math.max(1, Math.ceil(ticks.length / Math.max(2, Math.floor((W - padL - padR) / 70))));
  for (const [i, t] of ticks.entries()) {
    if (i % everyNth) continue;
    const label = svgEl('text', { x: x(t), y: H - 6, class: 'c-axis', 'text-anchor': 'middle' });
    label.textContent = fmtAxisTime(t, to - from);
    svg.append(label);
  }

  for (const s of drawn) {
    let run = [];
    const flush = () => {
      if (run.length > 1) {
        svg.append(svgEl('polyline', {
          points: run.map(([t, v]) => `${x(t)},${y(v)}`).join(' '),
          class: 'c-line', stroke: s.colour,
        }));
      } else if (run.length === 1) {
        svg.append(svgEl('circle', { cx: x(run[0][0]), cy: y(run[0][1]), r: 2.5, fill: s.colour }));
      }
      run = [];
    };
    for (const p of s.points) {
      if (run.length && p[0] - run[run.length - 1][0] > GAP) flush();
      run.push(p);
    }
    flush();
  }

  if (direct) {
    // End-of-line labels, pushed apart where two lines finish at nearly the same height.
    const tags = drawn
      .map((s) => ({ s, at: y(s.points[s.points.length - 1][1]) }))
      .sort((a, b) => a.at - b.at);
    for (let i = 1; i < tags.length; i++) {
      if (tags[i].at - tags[i - 1].at < 13) tags[i].at = tags[i - 1].at + 13;
    }
    for (const { s, at } of tags) {
      const last = s.points[s.points.length - 1];
      const text = svgEl('text', { x: W - padR + 6, y: Math.min(at + 4, H - padB), class: 'c-tag', fill: s.colour });
      const short = s.label.length > 16 ? `${s.label.slice(0, 15)}…` : s.label;
      text.textContent = `${short} ${Math.round(last[1] * 10) / 10}${unit === '°C' ? '°' : unit}`;
      svg.append(text);
    }
  }

  // The hover layer: a crosshair, a dot on each line, and the exact numbers.
  const cross = svgEl('line', { y1: padT, y2: H - padB, class: 'c-cross', visibility: 'hidden' });
  svg.append(cross);
  const dots = drawn.map((s) => {
    const dot = svgEl('circle', { r: 4, fill: s.colour, class: 'c-dot', visibility: 'hidden' });
    svg.append(dot);
    return dot;
  });

  const plot = el('div', 'chart-plot');
  const tip = el('div', 'chart-tip');
  tip.hidden = true;
  plot.append(svg, tip);
  wrap.append(plot);

  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    for (const d of dots) d.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  const move = (ev) => {
    const box = plot.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    if (px < padL || px > W - padR) return hide();
    const t = from + ((px - padL) / (W - padL - padR)) * (to - from);
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');

    const rows = [];
    drawn.forEach((s, i) => {
      // Nearest reading in time, and only if it is close enough to be about this moment.
      let best = null;
      for (const p of s.points) {
        if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
      }
      if (!best || Math.abs(best[0] - t) > Math.max(GAP, (to - from) / 40)) {
        dots[i].setAttribute('visibility', 'hidden');
        return;
      }
      dots[i].setAttribute('cx', x(best[0]));
      dots[i].setAttribute('cy', y(best[1]));
      dots[i].setAttribute('visibility', 'visible');
      rows.push({ s, v: best[1], t: best[0] });
    });
    if (!rows.length) return hide();

    tip.replaceChildren();
    tip.append(el('div', 'tip-when', new Date(rows[0].t).toLocaleString([], {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    })));
    for (const r of rows) {
      const line = el('div', 'tip-row');
      const sw = el('span', 'legend-swatch');
      sw.style.background = r.s.colour;
      line.append(sw, el('span', 'tip-name', r.s.label), el('span', 'tip-val', `${Math.round(r.v * 10) / 10}${unit === '°C' ? '°C' : unit}`));
      tip.append(line);
    }
    tip.hidden = false;
    // Flip to the other side of the pointer near the right edge so it stays on screen.
    const left = ev.clientX - box.left;
    tip.style.left = `${left > box.width * 0.6 ? left - tip.offsetWidth - 14 : left + 14}px`;
    tip.style.top = '6px';
    return undefined;
  };
  plot.addEventListener('pointermove', move);
  plot.addEventListener('pointerleave', hide);

  return wrap;
}

// The same numbers as a table, for anyone who would rather read them than a line — and for a
// screen reader, which cannot do anything with a polyline.
function drawTable(charts) {
  const table = el('table', 'sensor-table');
  const head = document.createElement('thead');
  const hrow = document.createElement('tr');
  hrow.append(el('th', null, 'Reading'), el('th', null, 'Now'), el('th', null, 'Low'), el('th', null, 'High'), el('th', null, 'Points'));
  head.append(hrow);
  table.append(head);
  const body = document.createElement('tbody');
  for (const chart of charts) {
    for (const s of chart.series) {
      if (!s.points.length) continue;
      const values = s.points.map(([, v]) => v);
      const row = document.createElement('tr');
      const name = el('td', null, s.label);
      const sw = el('span', 'legend-swatch');
      sw.style.background = s.colour;
      name.prepend(sw);
      const u = chart.unit === '°C' ? '°C' : chart.unit;
      row.append(
        name,
        el('td', null, `${values[values.length - 1]}${u}`),
        el('td', null, `${Math.min(...values)}${u}`),
        el('td', null, `${Math.max(...values)}${u}`),
        el('td', null, String(s.points.length)),
      );
      body.append(row);
    }
  }
  table.append(body);
  return table;
}

function renderSensors(data) {
  sensorsBody.replaceChildren();
  const meta = data.meta || {};
  const charts = CHARTS.map((spec) => {
    // Colour comes from the key's fixed position among its group's keys, not from how many
    // happen to have data — so changing the time range never repaints a line.
    const keys = Object.keys(meta).filter((k) => meta[k].group === spec.group).sort();
    return {
      ...spec,
      series: keys.map((k, i) => ({
        key: k,
        label: meta[k].label || k,
        colour: SERIES_COLOURS[i % SERIES_COLOURS.length],
        points: data.series[k] || [],
      })),
    };
  });

  if (!charts.some((c) => c.series.some((s) => s.points.length))) {
    sensorsBody.append(el('p', 'dim', 'Nothing recorded yet — readings are logged from now on.'));
    return;
  }

  const toggle = el('button', 'tl-btn', sensorTable ? 'Show charts' : 'Show numbers');
  toggle.type = 'button';
  toggle.addEventListener('click', () => {
    sensorTable = !sensorTable;
    renderSensors(data);
  });
  const bar = el('div', 'sensor-bar');
  bar.append(el('span', 'dim', `${new Date(data.from).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} → now`), toggle);
  sensorsBody.append(bar);

  if (sensorTable) {
    sensorsBody.append(drawTable(charts));
    return;
  }
  // Drawn at the size it is actually shown at, which is why a resize re-renders.
  const style = getComputedStyle(sensorsBody);
  const width = sensorsBody.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = window.matchMedia('(max-width: 560px)').matches ? 150 : 190;
  for (const chart of charts) {
    sensorsBody.append(drawChart({
      ...chart, from: data.from, to: data.to, bucket: data.bucket, width, height,
    }));
  }
}

function paintRangeButtons() {
  sensorRange.replaceChildren();
  for (const r of RANGES) {
    const b = el('button', 'range-btn', r.label);
    b.type = 'button';
    if (r.hours === sensorHours) b.dataset.on = 'yes';
    b.addEventListener('click', () => {
      if (sensorHours === r.hours) return;
      sensorHours = r.hours;
      paintRangeButtons();
      loadSensors().catch(() => {});
    });
    sensorRange.append(b);
  }
}

let sensorData = null;

async function loadSensors() {
  const res = await fetch(`/api/trends?hours=${sensorHours}`, { cache: 'no-store' });
  sensorData = await res.json();
  renderSensors(sensorData);
}

// The charts are drawn at a fixed pixel size, so a window resize means redrawing them. Only
// when the width actually moves, and only while the dialog is open.
let sensorWidth = 0;
let sensorRedraw = null;
new ResizeObserver(() => {
  if (!sensorsDialog.open || !sensorData) return;
  const w = sensorsBody.clientWidth;
  if (Math.abs(w - sensorWidth) < 8) return;
  sensorWidth = w;
  clearTimeout(sensorRedraw);
  sensorRedraw = setTimeout(() => renderSensors(sensorData), 120);
}).observe(sensorsBody);

async function openSensors() {
  sensorsBody.replaceChildren(el('p', 'dim', 'Loading…'));
  paintRangeButtons();
  sensorsDialog.showModal();
  try {
    await loadSensors();
  } catch {
    sensorsBody.replaceChildren(el('p', 'dim', 'Could not read the sensor history.'));
  }
}

// ---------------------------------------------------------------------------------------
// Filament Stock — the spools themselves, rather than the slots they happen to be sitting in.

const stockBtn = document.getElementById('stock-btn');
const stockDialog = document.getElementById('stock');
const stockBody = document.getElementById('stock-body');
const stockTotals = document.getElementById('stock-totals');
const stockClose = document.getElementById('stock-close');

const grams = (g) => (g >= 1000 ? `${(g / 1000).toFixed(2)} kg` : `${Math.round(g)} g`);

// "today", "3 days ago" — a ledger is read for how long ago, not for the clock time.
function ago(at) {
  if (!at) return '';
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.round(days / 30);
  return months <= 1 ? 'a month ago' : `${months} months ago`;
}

// A spool's level over its life, as a bare line. No axes: the number is already written beside
// it, and what this adds is the shape — a steady slope is a spool being printed from, a flat
// run with a step is one that went away and came back.
function spoolSpark(points) {
  const pts = points.filter((pt) => pt[1] != null);
  const box = el('span', 'spark');
  if (pts.length < 2) return box;
  const W = 72;
  const H = 18;
  const t0 = pts[0][0];
  const span = Math.max(1, pts[pts.length - 1][0] - t0);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', W);
  svg.setAttribute('height', H);
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('points', pts
    .map(([at, r]) => `${(((at - t0) / span) * (W - 2) + 1).toFixed(1)},${(H - 1 - (r / 100) * (H - 2)).toFixed(1)}`)
    .join(' '));
  svg.append(line);
  box.append(svg);
  return box;
}

let stockData = null;
let stockShowRemoved = false;

// Taking a spool off the list, or putting it back. The server is the one that decides, so the
// list is re-read afterwards rather than patched here — a row that did not actually move
// should not look as though it did.
async function setRemoved(key, removed) {
  const res = await fetch('/api/stock/removed', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, removed }),
  });
  if (!res.ok) throw new Error(String(res.status));
  await loadStock();
}

function renderStock(data) {
  stockData = data;
  stockBody.replaceChildren();
  const spools = data.spools || [];
  stockTotals.textContent = spools.length
    ? `${grams(data.stock)} on ${spools.length} spool${spools.length === 1 ? '' : 's'} · ${grams(data.used)} used`
    : '';

  const removed = data.removed || [];
  if (!spools.length && !removed.length) {
    stockBody.append(el('p', 'dim', 'No spools recorded yet. The ledger fills as the printer'
      + ' reads them, so this stays empty until an AMS has something in it.'));
    return;
  }

  const groups = [
    ['In the AMS now', spools.filter((s) => s.loaded)],
    ['Storage', spools.filter((s) => !s.loaded)],
  ];

  for (const [title, list] of groups) {
    if (!list.length) continue;
    stockBody.append(el('h3', 'stock-head', title));
    const table = el('table', 'stock-table');
    const head = el('tr', 'stock-cols');
    for (const [label, cls] of [['Spool', 'stock-what'], ['Where', 'stock-where'],
      ['Level', 'stock-level'], ['', 'stock-spark'], ['Used', 'stock-used'],
      ['', 'stock-act']]) {
      head.append(el('th', cls, label));
    }
    const thead = el('thead');
    thead.append(head);
    table.append(thead);
    const tbody = el('tbody');
    for (const s of list) {
      const tr = el('tr');

      const first = el('td', 'stock-what');
      const chip = el('span', `chip${s.colour ? '' : ' empty'}`);
      if (s.colour) chip.style.background = s.colour;
      first.append(chip);
      const names = el('span', 'stock-names');
      names.append(el('strong', null, s.material || 'Unknown'));
      const sub = [s.sku, s.code].filter(Boolean).join(' · ');
      if (sub) names.append(el('span', 'dim', sub));
      first.append(names);
      // A spool matched on looks rather than named by its tag is a weaker claim, and says so.
      if (!s.identified) {
        const guess = el('span', 'stock-guess', '?');
        guess.title = 'No RFID tag on this spool, so it is matched by kind, colour and level.'
          + ' A spool that moves slots is followed; two identical spools may be confused.';
        first.append(guess);
      }
      tr.append(first);

      tr.append(el('td', 'stock-where', s.loaded ? `${s.unit} · slot ${s.slot}` : `last seen ${ago(s.lastSeen)}`));

      const level = el('td', 'stock-level');
      if (s.remain == null) {
        level.append(el('span', 'dim', '—'));
      } else {
        const bar = el('span', 'level-bar');
        const fill = el('span', 'level-fill');
        fill.style.width = `${s.remain}%`;
        if (s.remain <= 15) fill.classList.add('low');
        bar.append(fill);
        level.append(bar, el('span', 'stock-pct', `${s.remain}%`));
      }
      tr.append(level);

      const spark = el('td', 'stock-spark');
      spark.append(spoolSpark(s.points || []));
      tr.append(spark);
      const used = el('td', 'stock-used', s.used ? grams(s.used) : '—');
      used.title = s.used
        ? `${grams(s.used)} has come off this spool since it was first read, ${ago(s.firstSeen)}.`
        : 'Nothing has come off this spool since it was first read.';
      tr.append(used);

      const act = el('td', 'stock-act');
      const drop = el('button', 'row-btn', '×');
      drop.type = 'button';
      drop.title = s.loaded
        ? 'Remove from the list. This spool is in the AMS, so it will come back on the next'
          + ' reading — remove it once it is out.'
        : 'Remove from the list. Nothing is deleted: it can be put back, and it comes back by'
          + ' itself if the printer reads it again.';
      drop.setAttribute('aria-label', `Remove ${s.material || 'this spool'} from the list`);
      drop.addEventListener('click', () => setRemoved(s.key, true).catch(() => {
        drop.textContent = '!';
        drop.title = 'That did not go through. Try again.';
      }));
      act.append(drop);
      tr.append(act);
      tbody.append(tr);
    }
    table.append(tbody);
    stockBody.append(table);
  }

  if (removed.length) {
    const toggle = el('button', 'link-btn',
      `${removed.length} removed · ${stockShowRemoved ? 'hide' : 'show'}`);
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      stockShowRemoved = !stockShowRemoved;
      renderStock(stockData);
    });
    stockBody.append(el('h3', 'stock-head', 'Removed'), toggle);

    if (stockShowRemoved) {
      const list = el('div', 'stock-removed');
      for (const s of removed) {
        const row = el('div', 'removed-row');
        const chip = el('span', `chip${s.colour ? '' : ' empty'}`);
        if (s.colour) chip.style.background = s.colour;
        row.append(chip, el('span', null, s.material || 'Unknown'),
          el('span', 'dim', s.remain == null ? '' : `${s.remain}%`),
          el('span', 'dim', `removed ${ago(s.removed)}`));
        const back = el('button', 'link-btn', 'Put back');
        back.type = 'button';
        back.addEventListener('click', () => setRemoved(s.key, false).catch(() => {
          back.textContent = 'failed';
        }));
        row.append(back);
        list.append(row);
      }
      stockBody.append(list);
    }
  }

  stockBody.append(el('p', 'stock-note', 'Spools with an RFID tag are followed by the tag, so'
    + ' they keep their history across slots and across being taken out. Tagless spools are'
    + ' matched on kind, colour and level, and a level that jumps up is read as a new spool.'
    + ' Removing a spool hides it and leaves what it printed in the totals; nothing is deleted,'
    + ' and a spool the printer reads again comes back by itself.'));
}

async function loadStock() {
  const res = await fetch('/api/stock', { cache: 'no-store' });
  renderStock(await res.json());
}

async function openStock() {
  stockBody.replaceChildren(el('p', 'dim', 'Loading…'));
  stockTotals.textContent = '';
  stockShowRemoved = false;
  stockDialog.showModal();
  try {
    await loadStock();
  } catch {
    stockBody.replaceChildren(el('p', 'dim', 'Could not read the filament ledger.'));
  }
}

stockBtn.addEventListener('click', openStock);
stockClose.addEventListener('click', () => stockDialog.close());
stockDialog.addEventListener('click', (e) => {
  if (e.target === stockDialog) stockDialog.close();
});

sensorsBtn.addEventListener('click', openSensors);
sensorsClose.addEventListener('click', () => sensorsDialog.close());
sensorsDialog.addEventListener('click', (e) => {
  if (e.target === sensorsDialog) sensorsDialog.close();
});

warningClose.addEventListener('click', () => warningDialog.close());
warningDialog.addEventListener('click', (e) => {
  if (e.target === warningDialog) warningDialog.close();
});
