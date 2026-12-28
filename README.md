# bambu-print-live-viewer

A self-hosted page for a Bambu Lab printer on your own network: the chamber camera live, with
what the printer is actually doing underneath it. No sign-in, nothing to click — open it and
it's there. Nothing is sent to the cloud, and nothing is ever sent to the printer.

**New here? Start with [SETUP.md](SETUP.md).** This file is the reference for how it works and
why it is built the way it is.

## How it works

```
                      ┌─ rtsps:322 ─▶ print-cam (mediamtx) ─ HLS:8888 ─┐
H2C 192.168.1.50 ────┤                                                 ├─▶ print-web (node)
      LAN only        └─ mqtts:8883 ───────────────────────────────────┘      127.0.0.1:3400
                                   job, progress, temperatures                       │
                                                                     tunnel / proxy
                                                                                     ▼
                                                                   print.example.com
```

The printer's **LAN live view** (the printer must be in LAN-only mode) serves an RTSPS stream on
port 322 — H.264, 1680×1080, 30 fps, no audio — and its **MQTT** on port 8883 pushes its whole
state about once a second. The same access code and the same certificate open both.

- **`print-cam`** — [mediamtx](https://github.com/bluenviron/mediamtx), which pulls the camera
  and repackages it as HLS. It does **not** transcode: the printer already sends H.264, so the
  frames are just re-wrapped into fMP4 segments. That costs almost no CPU — a transcode would
  cost a core. Not published to the host; only `print-web` can reach it.
- **`print-web`** — the page, and the only thing a browser ever talks to. Plain `node:http`, no
  dependencies and no install step. It serves the page, proxies the HLS stream and
  holds the one MQTT link that every viewer shares, so the **access code never leaves the host**
  and there is no CORS to arrange.

Latency on the picture is about **3–5 seconds**, which is the price of HLS through a tunnel (see
*Lower latency* below). The status figures are near enough live.

### The camera only runs while a job does

`CAMERA_REQUIRES_JOB` (default **true**) means the stream is served only when `gcode_state` is
`PREPARE`, `RUNNING`, `PAUSE` or `SLICING`. Otherwise the page says so and the camera is never
dialled at all — the printer isn't touched, and nothing goes out over the tunnel.

The gate is enforced **in the server**, not just in the page: `/cam/*` answers `503` when there
is no job, so it holds for anyone who goes at the stream URL directly. It is deliberately
**fail-closed** — if the MQTT link is down we can't know what the printer is doing, so the
camera stays shut and the page says the printer isn't reachable.

Set `CAMERA_REQUIRES_JOB=false` to watch an idle printer too.

On top of that, mediamtx only holds the camera open **while somebody is watching** and drops it
20 seconds after the last viewer leaves. The H2C serves one camera connection at a time, so this
keeps the way clear for Bambu Studio.

### What's on the page

- **The picture**, with a **side panel offset beside it**: the printer and its firmware, the
  Wi-Fi signal (deliberately **no IP** — the page is public), what hardware is fitted, the
  **tool bay**, then a rule, and below it the AMS spools, any warnings, and the lights.
- **Toolhead** is the two mounted hotends, boxed off together, **left then right as you face
  the machine**. Each is drawn as its own silhouette — the standard H2 hotend is the short wide
  one with the finned heatsink, the induction one is slim with a bracket and a long shaft — and
  **a hotend holding filament has a thin line of that filament's colour straight down the
  middle of it**.
- **Total printed** sits with the firmware and Wi-Fi as an hours-and-minutes reading. The
  printer keeps no such total — see *Total print time* for where it comes from — and hovering
  it gives the per-hotend breakdown it was added up from.
- **Tool bay** is **all six docks**, numbered 1–6 as they read on the machine, as plain boxes:
  the bore and a swatch of what is loaded, no pictures. Six drawings cost more height than the
  panel can spare, and for a spare the bore is the point.
- **The dock the printer is working out of is lit**, and says *in use*. It is the one that
  looks empty, because its hotend is on the carriage; blanking it would hide the only dock
  anyone is asking about. A dock with genuinely nothing in it is dimmed and dashed instead.
  The colour never carries that on its own — the word does.
- Hovering any hotend gives its type, filament, time printed and serial. Hovering a dock also
  gives its number in the printer's own namespace, and names the extruder its hotend is on.
- **A unit running a drying cycle says so**, under its readings: how long is left, counting
  down, with the temperature it is holding and the preset it was set to. Both AMS units report
  this; only one can run a cycle at a time.
- **A slot the printer cannot read still says what is in it.** Drying turns the spools, so the
  filament has to come out of the feed path first, and a slot with nothing in it reads as empty
  — exactly when someone is most likely to be wondering what is in there. The last reading is
  shown instead, and marked as remembered rather than read: **dashed swatch, name in italics
  with a dotted underline**. Hovering it gives when the printer last actually saw it. A real
  reading always wins, so a swapped spool replaces the memory as soon as its tag is read.
- **An AMS whose humidity has been climbing all day gets an advisory** in the warnings block,
  above the printer's own codes, with the rise and what to check. See *Rising humidity*.

### Everything on one screen

On a wide window the page is built to fit the window exactly, with nothing to scroll: the
script works out how much height is left once the job panel and the controls are measured,
hands that to the camera as `--video-h`, and the column's width follows from the camera's
1680x1080 — which is also why the job panel lines up with the picture rather than running the
full width of the page.

It only pins the page shut (`html.fitted`) once it knows the side panel will go in too;
otherwise it still sizes the camera sensibly and lets the page scroll like any other. Measured
with `scrollHeight` against the viewport rather than by eye:

| Viewport | Result | Camera |
|---|---|---|
| 3840x2160 (4K at 100%) | no scroll | 2825 x 1816 |
| 2560x1440 (4K at 150%) | no scroll | 1705 x 1096 |
| 1920x1080 (4K at 200%, or 1080p) | no scroll | 1199 x 771 |
| ~1600x1000 (laptop) | no scroll | 1075 x 691 |
| ~1366x900 | scrolls ~18px | 919 x 591 |

Two things that make that work and are easy to undo by accident:

- `.main-col`'s width is deliberately `calc(var(--video-h) * 1680 / 1080)` with **no
  `min(100%, …)`** in it. The grid column is auto-sized, so a percentage there is treated as
  auto while the column is measured and the column ends up as wide as the longest job name
  instead of as wide as the camera.
- The tight-window rules are **last in `style.css`**. A media query adds no specificity, so
  placed any earlier they lose the cascade to the plain `.side` rules and silently do nothing.
- **Underneath**, the job: its name, progress, speed preset, layer, elapsed, and the three
  temperatures — with time left and the clock time it finishes at. Where the job has somewhere
  to link to, **the name itself is the link** rather than a separate line repeating it.
- **A fault is said where the job is**, not only in the side panel: an alert line above the
  progress bar gives the warning **in words**, not as a code. A paused print whose only clue was
  the word "Paused" in grey was exactly the case the page was being opened for.
- **A warning says what it means, and clicking it says more.** Each one carries its plain-English
  description, how seriously the printer takes it — fatal, serious or minor, decoded from the
  code and always spelled out in words rather than left to a colour — and the code itself.
  Clicking opens a panel with the full description, what that severity means, and where the
  wording came from. See *What a warning code means*.
- **The Live pill counts who is watching.** Every open page polls `/api/status` with a random
  id it keeps in `sessionStorage` for that tab, and the server counts the ids seen in the last
  12 seconds. Nothing is kept about anyone — an opaque id and a timestamp, both gone within
  seconds of the tab closing, and the map is capped so junk ids can't grow it. Counting our own
  pollers rather than asking mediamtx is both simpler and more honest: it counts people with
  the page open, which is the question. Browsers throttle timers in a backgrounded tab to about
  once a minute, so a tab somebody has put aside drops out of the window by itself.
- **History** lists the last ten prints with how long each took, how it ended and its link.
- **Notify me** is off until asked for and remembered per browser; it raises a desktop
  notification when a print stops. The Bambu app already covers the phone, so this is only for
  whichever machine has the page open.

**Elapsed** is the one figure the printer does not report. `jobs.js` watches the status go by
and pins a start time to each job id. A print that was already running when the service started
still gets one: at *p* per cent with *r* minutes left the whole job is `r / (1 - p/100)`, so it
began that much minus *r* ago. Wound back like that it is **marked with a `~`**, in the readout
and in the history, because it is only as good as the printer's own estimate.

The finish time (`8:17am 29/11/26`) is worked out in the browser from the viewer's own clock,
so it reads in their timezone, and is recomputed every poll — the printer's estimate wanders,
so the finish time wanders with it. A **paused** printer shows the countdown but no finish
time: its "time left" has stopped counting down, so any clock time it implied would be wrong.

### Phones and tablets

The two columns become one below **1100px** — chosen so an iPad in landscape (1024) stacks and
gets a full-width camera instead of a cramped pair of columns. Stacked, `.main-col` becomes
`display: contents` so the camera can be `position: sticky` against the whole page rather than
only its own column: **the details scroll underneath while the picture stays at the top**.

Three things the measurements turned up, all of which looked fine until checked:

- **A phone held sideways got a camera taller than the screen** — stacked, the frame was sized
  purely by width, so 852x393 gave an 818x526 picture you had to scroll to see the bottom of.
  The frame is now capped by height as well.
- **Landscape is handled on its own.** Between 760px and 1100px wide and under 560px tall the
  two columns come back, narrower, with the side panel scrolling by itself — stacking there
  wastes most of the screen and leaves nowhere to scroll the details into. The camera is sized
  so the job panel beneath it still fits.
- **`position: static` on the frame set the Live pill loose onto the page**, because the pill is
  absolutely positioned against it. Any override of the frame's positioning has to stay
  `sticky` or `relative`.

Measured across devices: no horizontal overflow anywhere, and the pill covers between 0.6% and
4.5% of the picture (its worst case being the smallest phone), in the top-left corner where
the gantry sits rather than over the plate.

### What the printer reports

Read live off the printer on 2026-11-28, and the stage fields during a print with calibration
enabled on 2026-11-29; `/api/status` is this, normalised, with `null` for anything missing
rather than a guess:

| Page | MQTT field |
|---|---|
| state, and the job gate | `print.gcode_state` — `IDLE`/`PREPARE`/`RUNNING`/`PAUSE`/`FINISH`/`FAILED` |
| job name | `print.subtask_name` |
| progress | `print.mc_percent`, `print.mc_remaining_time` (minutes) |
| layer | `print.layer_num` / `print.total_layer_num` |
| print stage | `print.stg_cur` is the current one (`-1` between jobs) and `print.stg[]` is the whole plan for the job, in order. Names are Bambu Studio's own — see below |
| nozzle | `print.device.extruder.info[].temp` for the extruder that is printing — **packed**, see below. `print.nozzle_temper` / `nozzle_target_temper` are the single-nozzle fallback and **do not follow the toolhead**: on a two-extruder machine they mirror extruder 0 whichever one is on the plate |
| bed | `print.bed_temper` / `print.bed_target_temper` |
| chamber | `print.device.ctc.info.temp` — **the H2's own spot**; older models use `print.chamber_temper`. **Packed**, see below |
| firmware | `info.module[]` where `name == "ota"` → `sw_ver`. **Not in the status push** — it needs the separate `get_version` request |
| Wi-Fi | `print.wifi_signal` |
| hardware fitted | `print.nozzle_type` / `nozzle_diameter`, `device.extruder.info[]`, `device.plate.cur_id`, `ams.ams[]`, `ipcam.resolution`, and `device.fire_ext` / `device.fourth_axis` (listed only when `connect_flag` is set) |
| AMS spools | `print.ams.ams[]` → per unit `humidity_raw` and `temp`, per tray `tray_sub_brands`/`tray_type`, `tray_color`, `remain`; `ams.tray_now` marks the one feeding |
| which spool this is | per tray `tag_uid` (the RFID tag's own id) and `tray_uuid` (the printer's record of it), plus `tray_info_idx` (`GFG00`), `tray_id_name` (`G00-D00`) and `tray_weight` (grams on a full spool). A third-party spool has no tag and reports neither id |
| AMS drying | per unit `dry_time` and `dry_setting`. **`dry_time` counts down in minutes remaining** — watched over four minutes on an AMS HT mid-cycle it went 576 → 572, one tick a minute. `dry_setting` is the cycle as set: `dry_filament` (the preset's name), `dry_temperature` (°C) and `dry_duration` **in hours, not minutes**. An idle unit reports `dry_time` 0 and every `dry_setting` field as `-1`, which is what makes `dry_time` the test — temperature is no use, since a unit in a warm room and one holding 45°C are only a few degrees apart at the bottom end |
| why a drying unit's slots read empty | **Not a fault.** The spools turn during a cycle, so the filament comes out of the feed path and the tag cannot be read: `tray[]` comes back with an `id` and a `state` and nothing else. The page answers those slots from `spools.json` instead — see *What's on the page* |
| `dry_sf_reason` | an array that appears only on a unit that is drying. It read `[6]` throughout and that is the only value ever seen, so whether it is a start reason, a stage or a fault is a guess. **Left out rather than guessed at** |
| AMS unit names | `info.module[]` again: a unit appears as `<code>/<unit id>`, and the code says what it is — `n3f` → AMS 2 Pro, `n3s` → AMS HT (`AMS_NAMES` in `printer.js`). Keyed on the code, not the unit id, so re-addressing a unit or adding a third still names it correctly; an unknown code falls back to `Unit <id>` |
| tool bay | `print.device.nozzle.exist` is a **bitmask of occupied positions** (`0x3E0003` = 0, 1, 17–21) and `device.nozzle.info[]` has one entry per set bit. Positions 0 and 1 are the two extruder mounts — they line up with `device.extruder.info[]` — and 16 upwards is the bay. Per hotend: `type`, `diameter`, `sn`, `fila_id`, `color_m` (RGBA; `00000000` means none) and `p_t`. A mount with nothing in it still reports an entry, with `sn` `"N/A"` and everything zero |
| how many docks the bay has | **Not in the data.** Only occupied docks are reported, so an empty one is an absence rather than a record and the count cannot be read off a message. Six is a fact about the machine, corroborated twice: six `wtm` modules in the version list, one per induction hotend, and both ends of the range seen occupied — `0x3E0003` on 2026-11-28 had docks 17–21, `0x1F0003` on 2026-12-04 had 16–20. `DOCKS` in `printer.js` is the only place that lives, and a dock beyond it still shows up if one ever appears |
| which dock is in use | `device.nozzle.src_id`, with `tar_id` the dock the hotend goes back to. One dock is normally empty because its hotend is on the carriage, and that is the dock being printed from. Verified both ways round against serials: both fields read 21 on 2026-12-04 with the hotend that had been in dock 21 mounted at position 0, and both read 16 on 2026-11-28 with dock 16's mounted. The page cross-checks it — the mark only goes on a dock that is actually empty, and on nothing at all when no smart hotend is fitted — and falls back to the single empty dock if `src_id` ever stops being reported |
| a hotend with no serial | **Not an empty mount.** A standard H2 nozzle has no electronics, so the printer sets its `exist` bit and reports its type and bore but cannot identify it: `sn` comes back `"N/A"` with zero wear and zero print time. The six `wtm` modules in the version list are exactly the six induction hotends. So presence is the **exist bit**, never whether there is a serial |
| hotend print time | `p_t`, **in seconds** — position 0's counter advanced by exactly the wall-clock gap between two probes while it was printing. The **only** cumulative counter the printer reports, and the one the odometer is built from — see *Total print time* |
| total print time, filament used, distance travelled | **Not reported, and not askable.** A full `pushall` is 582 fields and none of them is a machine total; the near-misses are traps, since `wear` reads a constant 128 on every hotend and a tray's `total_len` is a nominal 330 m spool rather than what has been used. Every `print.*` command — `get_statistics`, `get_maintenance`, `get_accessories` — is refused with `err_code 84033543`, *"mqtt message verify failed"*: a signature check that LAN MQTT cannot satisfy. Print time is reconstructed from `p_t`; distance travelled is nowhere |
| what filament a hotend holds | `fila_id` uses the same codes as the AMS trays (`GFG00`, `GFA00`…), so the **loaded spools are the lookup table** for what those codes mean — no hardcoded list. An unknown code is shown as itself |
| speed preset | `print.spd_lvl` 1–4 → Silent / Standard / Sport / Ludicrous, with `spd_mag` as the percentage (shown only when it isn't 100) |
| firmware update waiting | `print.upgrade_state.{ota,ahb,ams,ext}_new_version_number` — all empty means up to date, which is the case here, so **the "update" badge has never been seen populated** |
| which job this is | `print.job_id` (`subtask_id` / `task_id` carry the same value) — what a start time is pinned to |
| warnings | `print.hms[]` — `attr` and `code`, two 32-bit words, and **nothing else**: no text, no severity field, no timestamp. Everything the page says about a warning beyond its number comes from Bambu's published code list, not from the printer. See *What a warning code means* |
| lights | `print.lights_report[]` — `chamber_light`, `chamber_light2`, `work_light` |
| job link | `print.design_id` with `print_type == "cloud"` |

Two requests go out on connect: `pushall` for the running state, and `get_version` for the
module list. After that the printer pushes its whole state (about 10 KB) roughly once a second
on its own; updates are merged rather than replaced in case a firmware ever sends partial ones.

The model name is **not** read from MQTT — `device.type` is just `1`, and the serial prefix
isn't a mapping worth guessing at. It comes from `PRINTER_MODEL` instead.

### Print stages, and why the page does not poll for them

`gcode_state` only says `PREPARE` or `RUNNING`. What the printer is *actually* doing inside that
— levelling, calibrating, changing filament — is `print.stg_cur`, and `print.stg[]` is the whole
sequence planned for the job. The names in `STAGE_NAMES` are Bambu Studio's own, lifted from
`get_stage_string()` in `src/slic3r/GUI/DeviceManager.cpp`, so the page matches the wording on
the printer's screen and in Handy rather than inventing its own.

That table covers 0–77. **The H2C reports codes above that** — 79 led the plan on a job with
nozzle offset calibration enabled — so an unknown code falls back to `Stage <n>` instead of
being dropped.

Two things make this harder than reading a field:

- **Stages can last one second.** On an observed start sequence, "waiting for heatbed to reach
  temperature" and "nozzle offset calibration" were each set for a single push. A page polling
  every three seconds will miss them completely. So the MQTT link — which sees every push, about
  one a second — **latches each stage as it happens** into `stage.seen`, with how long it held.
  The page reads that list rather than trying to catch stages itself.
- **Planned stages can be skipped.** Code 79 was first in `stg[]` and never became `stg_cur` at
  all. So `stg[]` is a plan, not a promise, and `step N of M` is honest about position in the
  plan rather than claiming every step runs.

An observed H2C start sequence, from hitting print to the first layer: **6m 44s**, none of
which is printing. Worth knowing, because for the first tenth of an hour a job shows 0% done
and 0 layers while the printer is in fact busy — which is the whole reason this is on the page:

| | stage | held |
|---|---|---|
| 29 | Cooling chamber | 3s |
| 13 | Homing toolhead | 39s |
| 74 | Heatbed surface foreign object detection | 1m 18s |
| 72 | Hotend type detection | 10s |
| 4 | Changing filament | 40s |
| 54 | Waiting for heatbed to reach temperature | 1s |
| 39 | Nozzle offset calibration | 1s |
| 8 | Calibrating dynamic flow | 25s |
| 14 | Cleaning nozzle tip | 1m 03s |
| 1 | Auto bed levelling | 1m 38s |
| 3 | Vibration compensation | 29s |
| 0 | Printing | |

### Temperatures under `print.device` are packed

The top-level `nozzle_temper` / `bed_temper` are plain degrees. The ones in the `print.device`
tree are **two values in one integer**: the target in the high 16 bits, the current reading in
the low 16.

This is easy to miss, because with the heater off the target is 0 and the value looks like an
ordinary temperature — `print.device.ctc.info.temp` reads `31` with the chamber cold. It is a
heating nozzle that gives it away: `11141156` is `0xAA0024`, meaning target 170, now 36.

`#packedTemp()` in `printer.js` unpacks it. The page needs it for the chamber and for the
nozzle, reads the plain top-level field for the bed, and anything new taken from `print.device`
has to go through it.

### Which nozzle the card is showing

`print.nozzle_temper` and `nozzle_target_temper` are the single-nozzle fields, and on a machine
with two extruders they **do not follow the toolhead**. They mirror extruder 0 whether or not
extruder 0 is the one printing. Caught mid-print on this H2C: the pair read 46 → 25 while the
second extruder sat at 250/250 feeding PETG off the AMS HT, so the card showed a cooling idle
nozzle against an ambient target and presented it as the print's temperature.

Each extruder carries its own packed temperature in `device.extruder.info[].temp`, so the page
takes the current one's and keeps the legacy pair only as the fallback for printers with a
single nozzle. Which extruder it came from goes out with it as `nozzle.extruder`, and the side
as `nozzle.side`, so the row on the progress card reads *Right nozzle* rather than *Nozzle* —
on a machine that swaps mid-job, two numbers with no label are not much of an answer. The side
itself is not in the data; see point 3 of *Four things in here that are not verified*.

### Which spool is feeding, and why `ams.tray_now` is no use

The obvious field is the wrong one. `ams.tray_now` is documented everywhere as the loaded slot
as a global number — unit × 4 + slot — and on this printer it is simply **stale**. Through an
entire print fed from the AMS HT it read `"0"`, as did `tray_pre` and `tray_tar`, so the page
lit up slot 1 of the *other* unit: green PETG highlighted as feeding while the printer was
running black ABS at 270°C.

The truth is one level down, per extruder:

| Field | What it is |
|---|---|
| `device.extruder.info[].snow` | the slot that extruder is drawing from **now** |
| `…spre` / `…star` | the previous and target slot, same encoding |

`snow` packs the slot in bits 0-7 and the AMS unit's own id in bits 8-15, so it reads as
`(unitId << 8) | slotId`. The AMS HT reports `id: 128` and reads `0x8000`; a four-slot unit at
id 0 reads its plain slot number; a slot byte of `0xff` means nothing is loaded.

**`snow` says loaded, not printing**, and on a two-extruder machine those are different things.
With filament threaded into both, a single-material print off the AMS HT still leaves the idle
extruder reporting the slot it is parked on — which lit a second spool as "feeding" on the page,
PLA on the AMS 2 Pro alongside the PETG actually running. So only the **current** extruder's
slot counts.

Which one that is comes from `device.extruder.state`, a single integer that Bambu Studio parses
in `ExtderSystemParser::ParseV2_0` (`src/slic3r/GUI/DeviceCore/DevExtruderSystem.cpp`):

| Bits | What it holds |
|---|---|
| 0-3 | how many extruders the machine has |
| **4-7** | **the current extruder — the one actually printing** |
| 8-11 | the extruder it is switching to |
| 12-14 | switch state |
| 15-18 | the extruder being loaded |
| 19 | busy loading |

This H2C read `33042` (`0x8112`) with the second extruder printing: 2 extruders, current 1,
target 1. The count is the part worth leaning on — it can be checked against the length of
`info[]` without trusting anything else, and it agreeing is what makes the current-extruder
field a reading rather than a guess.

**But the word is not always that full.** Caught 29% into a print on 2026-12-29 it read plainly
`2` — the count and nothing else, so the current and target fields were zero by *absence of
information* rather than by assertion. Zero happened to be right that day; had the other nozzle
been printing, the page would have named the wrong one.

So the page settles the current extruder by **temperature**, and uses these bits only to break
ties:

| What the data shows | What the page takes as current |
|---|---|
| exactly one extruder with a target temperature set | that one, whatever the state word says |
| none hot — an idle machine | the state word's bits 4-7 |
| more than one hot — a genuine two-colour print | the state word's bits 4-7 |

An extruder with a target set is one the printer intends to push filament through; an idle one
sits at target 0 however the state word reads. This is the same test the toolhead tiles have
always used for *working*, which is why those tiles stayed right about which nozzle was printing
while the progress card's nozzle row did not. `toolhead.source` in a raw dump says which of the
two settled it, `temperature` or `state`.

Corroboration, in case this ever needs re-checking: the feeding tray reported `state: 27` while
every idle one reported `11`, and the extruder drawing from it had a packed temperature
decoding to 270/270 — ABS, not the PETG `tray_now` was pointing at.

The one case this cannot distinguish is a **second four-slot unit**: `(1 << 8) | 0` is 256,
while the global numbering would call that slot 4, and there is only one four-slot unit here to
test with. A printer that reports no `device.extruder` block at all — an X1, P1 or A1 — falls
back to `tray_now`, which is all those have and is presumably fine on a single-extruder machine.

### Filament stock: spools, not slots

The AMS answers "what can I print with right now". It cannot answer "where did that spool go",
"is this the same one that was in slot 2 last week", or "how much have I got left in the
house" — move a spool and it looks new, take it out and it vanishes, drop a fresh one of the
same colour in its place and nothing marks the changeover. `stock.js` keeps the other half.

**Telling one spool from another.** A Bambu spool carries an RFID tag, and the tray reports
both `tag_uid` and `tray_uuid`. Those belong to the spool, not the slot, so a tagged spool is
followed exactly: across slots, across AMS units, across a month on a shelf. All five spools
here are tagged.

A third-party spool reports neither, so it has to be matched on appearance — the filament code,
the colour, and its **level**, which is the part that does the work. Spools only shrink. So a
reading belongs to the tagless record whose last level sits at or just above it, and a reading
*higher* than that by more than a dozen points is not that spool at all: it is a new spool of
the same kind, which is exactly what an auto-reload looks like when a run-out is swapped for a
fresh one and the level jumps back to 100.

That second path is the weaker claim and the page says so — every spool carries `identified`,
and a matched-on-looks one gets a dashed `?` next to it.

### Taking a spool off the list

A spool that has been used up or given away can be removed, and nothing is destroyed when it
is: the record is marked and kept. Three reasons for that.

The page is reachable from the internet through the Cloudflare tunnel, so a button that erased
history would be an erasable history. A spool put back in the AMS proves the removal wrong and
un-marks itself on the next reading. And the grand totals would otherwise walk backwards every
time somebody tidied up — so a removed spool keeps counting towards **used**, because that
filament really did go through the machine, and stops counting towards **stock**, which is the
number a removal is usually meant to correct.

`POST /api/stock/removed` is the only request this server accepts that writes anything. It is
guarded with `Sec-Fetch-Site`/`Origin` so another site cannot make a visitor's browser post it.
That is not access control: there is no password here, so anyone who can open the page can
remove a row — and put it back. Add one at the proxy if that is not acceptable.

### Why consumption is tracked against a floor

The level gauge wanders. One AMS HT spool was watched reading **22, 25, 26 and 27 within an
hour** while being printed from, so it moves both ways around the truth.

Summing the downward steps would charge the spool for every one of those dips and invent
filament that was never extruded — on a 1 kg spool each phantom percent is 10 g. So usage is
measured against a **floor**: the lowest level the spool has ever shown. A reading below the
floor is filament that has gone and takes the floor with it; a reading above it costs nothing.
A spool oscillating between 22 and 27 is charged once for the fall, not once per dip. The level
on display is still the latest reading, because that is what the printer currently believes.

What this deliberately does not do is tell where the filament went. A spool that leaves at 40%
and comes back at 25% has the difference booked here, because from this end there is no way to
know whether it was used in this printer or another one.

**A floor alone is not enough.** The AMS also reports a flat `0` while it is re-reading a tag,
which it does to every slot in a unit when any one of them is disturbed. Caught in the live
ledger the day after this shipped:

| When | `remain` |
|---|---|
| 22 Dec 21:13 | 97 |
| 23 Dec 17:49:29 | **0** |
| 23 Dec 17:49:49 | 92 |

Twenty seconds apart. Taken at face value that is 970 g off a 1 kg spool, and it was — the
total read 1010 g used when about 100 g had been printed.

Rate is no defence: the 97 had been standing still for twenty hours, so by any "could it
physically have gone" test the fall had all the time it needed. What marks the zero out is that
it **does not persist**. So a fall of more than a few points is held as pending and only
charged once a later reading still agrees with it a minute on; a fall of `MIN_DROP` or less is
taken at once, because that is what ordinary printing looks like. An unconfirmed fall is not
displayed either, or the page would flash 0% at the moment the AMS is least sure of itself.

A spool's first reading can be one of those zeroes too, which would leave its floor at 0 and
stop it ever recording anything again. So until a spool has had any consumption charged, its
floor follows the reading up as well as down.

A ledger written by 0.24 or 0.25 already has the phantom charge in it, so `stock.json` carries
a version and is repaired on load. A spool the bug hit is recognisable — a floor of 0 under a
level that is plainly not 0, which cannot arise any other way — and the stored history is the
record of what was actually seen, so dropping the zeroes and replaying the floor rule over what
is left gives back the right figure. The file is rewritten as `v: 2`.

### Four things in here that are not verified

Everything else on the page was read off the printer and checked. These three could not be, and
each fails harmlessly:

1. **The MakerWorld link.** `https://makerworld.com/en/models/<design_id>` matches the URL shape
   seen in the wild, but makerworld.com answers automated requests with 403, so it could not be
   confirmed from here. A wrong guess is a link that 404s.
2. **Three codes this H2C raises that Bambu document nowhere.** `0300_9600_0003_0001` is the
   chamber running hot or filtration being on, `0300_A700_0003_0001` is the front door being
   open, and `0300_2500_0001_000C` is an anomalous jump in the right extruder's eddy current
   sensor. The first two are transcribed from the printer's own screen and the third from
   Bambu's app, into `OBSERVED` in `hms.js`, and all three are shown as read off the machine
   rather than as Bambu's.

   They are also the standing argument against guessing a code from its neighbours. `9600` is
   the only module in Bambu's entire list carrying a published **front door** code — and `9600`
   here is the **chamber** one. The door is `A700`, which does not appear anywhere in the list
   at all. Reading the module across would have got both of them exactly the wrong way round.
   `2500` is worse: the published list has no `2500` code of any kind, and nothing anywhere in
   it mentions an eddy current sensor, so there was nothing to read across from.
3. **Which side each extruder is on.** Not in the data at all, and it has moved twice:
   **position 0 is the RIGHT extruder, position 1 is the LEFT one** — as first recorded on
   2026-11-28, flipped on 2026-12-22, and put back on 2026-12-28. Two independent facts settle
   it and they agree: position 0 is the induction carriage (the data proves that much, below)
   and the induction hotend is the right-hand one; and position 0 is fed by the AMS 2 Pro,
   which is the unit plugged into the right-hand extruder. Bambu's own
   `DevExtder::to_physical_extruder_id` swaps ids 0 and 1 whenever there are two, which is
   consistent with logical 0 being the far physical one.

   The flip in between is the cautionary tale. The current extruder read 1 while the right-hand
   nozzle was said to be printing, so position 1 was taken for the right. That print was fed by
   the AMS HT, so the same reading silently made the AMS HT the right-hand unit — which the
   cables say it is not — and left the code asserting the induction hotend was on the left, one
   paragraph below the data showing position 0 is the induction one. **Which nozzle is busy
   changes between prints; the AMS wiring does not.** Check it against the wiring.

   The **family** is firmer, because the data does settle it: position 0 answers with a serial
   and a wear figure, so it is the induction hotend; position 1 answers `sn: "N/A"` with no
   wear, because a standard H2 nozzle has no electronics to answer with. `type` (`HS00`/`HS01`)
   is no help — it tracks the bore, not the family. So the induction hotend is on the right and
   the plain one on the left, and the bay is induction throughout.

   It all lives in `EXTRUDER_SIDES` and `EXTRUDERS` in `printer.js`, which also set the order
   the two are drawn in. The nozzle row on the progress card names the side from the same
   constant. The bay draws **only the positions that are occupied**, so it shows five, not a
   fixed six.
4. **`ams.tray_now` on a single-slot AMS.** The fallback for printers with no extruder block
   treats it as a global slot number: `unit * 4 + slot` on a four-slot unit, which is confirmed.
   The single-slot unit here reports id 128, and its own id is assumed to be its slot number —
   only the four-slot case could be tested. This affects X1/P1/A1 only; the HT's marker itself
   is confirmed, by way of `snow`, which is what this printer actually uses.

### What a warning code means

The printer reports a fault as two 32-bit words and nothing else. Assembled Bambu's way that is
an HMS code — `0300_9600_0003_0001` — which is an excellent thing to search for and a useless
thing to read. Anyone standing in front of the machine gets a sentence on its screen; anyone
reading this page used to get the number.

**The format is not a guess.** On 2026-11-28 the printer raised one while the AI paused a print:
`attr` 201327360, `code` 196616, formatting as `HMS_0C00_0300_0003_0008` — exactly the code
Bambu's list gives for a possible spaghetti failure, and the camera showed genuine spaghetti.
So `attr >> 16`, `attr & 0xFFFF`, `code >> 16`, `code & 0xFFFF` is right.

**Severity is decoded too**, from the high half of the second word: 1 fatal, 2 serious, 3 minor.
Across Bambu's entire published list those are the only three values that appear — 670, 1217 and
134 codes — so there is no fourth level waiting to be mishandled. The page always writes the word
out; the colour never carries it alone.

**The sentences come from Bambu.** `https://e.bambulab.com/query.php?lang=en` returns every HMS
code and every print-error code with its text, and it is the same source their own software
reads. A copy lives in `web/hms-codes.json.gz` — about 2,000 HMS codes and 500 error codes, 33 KB
gzipped, inflated once at startup. Vendored rather than fetched, so the page can explain a fault
with no route to the internet, which is the point of a LAN-only viewer.

It is a snapshot, so it goes stale as Bambu document new codes — which is exactly where this
machine sits, being newer than most of the list. So it also refreshes itself into `DATA_DIR`
weekly, with the vendored copy as the floor: a failed or truncated fetch changes nothing, and
`HMS_REFRESH=false` turns it off entirely. Nothing about the printer or its owner goes out with
the request.

**The two tables are merged, not swapped**, because Bambu's list shrinks as well as grows.
Their 2026-12-26 release dropped 21 codes the 2026-12-21 one explained — every chamber heater
fault, every heatbed acceleration sensor fault, and eight firmware-download ones — while adding
one. Taking it wholesale would have left a printer with a heated chamber unable to explain its
own chamber heater. So a refresh adds and rewords, and never removes: the newer wording wins
where both tables have one, and a sentence Bambu withdraw is kept, because a description they
gave once beats a bare number forever.

**A code nobody has published a word about says so**, rather than showing a blank label. Where
this machine has raised one and Bambu's own software explained it — the printer's screen, or
their app — that wording is recorded in `OBSERVED` in `hms.js` and shown as *transcribed from
Bambu's own software for this printer* rather than as their published list: a different claim,
made in a different place.

**Where each form of the text goes.** The alert line over the picture and the row in the side
panel both get the **first sentence only** — "Front door open." is the whole news, and the
paragraph about which settings menu the door behaviour lives in is not. Clicking either one
opens a panel with the full description, the code, the severity and what that severity means in
practice, and where the wording came from. Bambu's descriptions run to 334 characters; the side
panel is narrower than a phone, and the row is clamped to three lines on top of that.

#### Why the wiki links went

The page used to link each code to `wiki.bambulab.com/en/h2/troubleshooting/hmscode/<code>`.
**That 404s for every code there is.** Only the `/en/x1/` path serves HMS pages at all — `/en/h2`,
`/en/h2d`, `/en/h2c`, `/en/h2-series`, `/en/p1` and `/en/a1` are all 404, tested against a code
known to have a page.

And fixing the path would not have fixed it. Of five codes that Bambu's own list documents, four
have no wiki page on the working path either.

There is no URL to build in any case. Bambu's per-code pages live at
`/en/hmscode/<code>-<slug>` — `0300800B-cutter-is-stuck` is the one example their error-code
index links — and the slug is a human-written title that cannot be derived from the code. A bare
`/en/hmscode/0300800B` is a 404; so is `/en/hms/<code>` in every separator style.

So the description is shown in the page, and the only link left is a **wiki search**, in the
form Bambu's own wiki asks for: the code hyphenated every four characters. It always lands
somewhere, which is more than the old link managed.

`print_error` is a **separate namespace** from HMS with its own published list, and is shown as
grouped hex (`0300_8003`, the AI monitor's spaghetti alert) rather than as a bare 50364419. It
clears when the print is resumed; the HMS warning persists until acknowledged.

### Four things that are not obvious

1. **The certificate is pinned, not verified.** The printer's TLS certificate — the same one on
   322 and 8883 — is signed by Bambu's device CA and names the printer's *serial*
   (`CN=01PABC123456789`), not its IP, so ordinary verification can never pass. Both clients are
   given its SHA-256 fingerprint instead (`BAMBU_CERT_SHA256`). It runs to 2036, so this is
   stable. **The serial in that CN is also `BAMBU_SERIAL`**, which the MQTT topics need.
2. **mediamtx hands each viewer a session cookie** (`hlsSession`) and refuses later requests
   without it. The proxy in `web/server.js` is therefore cookie-transparent, and strips `Secure`
   from the cookie when the page itself came over plain HTTP (testing on the host) so the browser
   keeps it. It also always sends the `?cookieCheck=1` that mediamtx would otherwise 302 for.
3. **A path in `mediamtx.yml` may not be empty.** mediamtx panics with
   `reflect.Value.Addr of unaddressable value` when it merges environment variables over a null
   path entry, which is why `h2c` carries a placeholder `source: publisher` that the environment
   then overrides.
4. **The MQTT client is hand-rolled** (`web/mqtt.js`, ~200 lines) so this service keeps its "no
   dependencies, no install step" shape — the container runs `node server.js` on a stock node
   image. It does CONNECT/SUBSCRIBE/PUBLISH at QoS 0 and nothing else, which is all the printer
   needs. If it ever needs QoS 1 or retained messages, swap it for the `mqtt` package rather
   than growing that file.

## Layout

| Path | What it is |
|---|---|
| `docker-compose.yml` | the stack: `print-cam` and `print-web` |
| `mediamtx.yml` | mediamtx's settings; the stream URL and fingerprint come from the environment |
| `.env` | the four `BAMBU_*` values and `CAMERA_REQUIRES_JOB` (mode 600, git-ignored) |
| `web/server.js` | the page server, the HLS proxy and the job gate (`VERSION` lives here) |
| `web/printer.js` | the MQTT link, reconnection, and the status the page is given |
| `web/jobs.js` | start times and the print history, in `/srv/printdata/history.json` |
| `web/trends.js` | the sensor log: one JSON-lines file a day under `/srv/printdata/trends/` |
| `web/odometer.js` | total print time, banked per hotend serial in `/srv/printdata/odometer.json` |
| `web/spools.js` | what was last in each AMS slot, in `/srv/printdata/spools.json` — so a slot the printer cannot read still says what is in it |
| `web/stock.js` | the filament ledger — every spool ever read, in `/srv/printdata/stock.json` |
| `web/humidity.js` | the rising-humidity test, read off the sensor log |
| `web/hms.js` | what a warning code means, and the weekly refresh of the list |
| `web/hms-codes.json.gz` | Bambu's published HMS and print-error descriptions, vendored |
| `web/mqtt.js` | the minimal MQTT 3.1.1 client |
| `web/public/` | `index.html`, `style.css`, `app.js`, `icon.svg` |
| `web/public/vendor/hls.js` | hls.js 1.5.20 (light build), vendored — the CSP forbids a CDN |

Routes: `/` the page, `/cam/*` the stream (gated), `/api/status` what the printer is doing,
`/api/history` the last ten prints, `/healthz` version and link health.

**`/srv/printdata` must exist before deploying** — it is bind-mounted at `/data` and holds
`history.json` (the finished prints, and the job currently on the bed with its start time, so a
restart doesn't lose it). It is written atomically, through a temp file and a rename, and the
history is capped at 50 entries. The job log runs on its own two-second timer rather than off
page requests, so prints are recorded whether or not anyone is watching.

## Deploying

The secrets are never in this folder's git-tracked files. They live in `/srv/print/.env` (mode
600) for the command line, and in the Portainer stack's environment variables for Portainer:

```
BAMBU_IP=192.168.1.50
BAMBU_ACCESS_CODE=<printer screen → Settings → WLAN → Access Code>
BAMBU_CERT_SHA256=<the certificate fingerprint; see below>
BAMBU_SERIAL=<the printer's serial; it is the CN of that certificate>
CAMERA_REQUIRES_JOB=true
PRINTER_MODEL="Bambu Lab H2C"
```

`PRINTER_MODEL` is quoted because of the spaces: unquoted it still works in Portainer and in
Compose, but it breaks `. /srv/print/.env` in a shell.

**Portainer** — Stacks → Add stack → name it exactly **`print`** → Web editor → paste
`docker-compose.yml` → add those under Environment variables (Advanced mode) → Deploy.

**Command line** — `cd /srv/print && docker compose up -d`.

**Cloudflare** — in the dashboard, add a public hostname to the existing tunnel
(for example `cloudflared`, with host networking): `print.example.com` →
`http://localhost:3400`. That is the only step that isn't on this box.

### Changing things

The code is mounted from `/srv/print`, so:

- `web/public/*` — live on the next page load, nothing to restart.
- `web/server.js`, `web/printer.js`, `web/mqtt.js` — `docker restart print-web`.
- `mediamtx.yml` or any environment variable — `docker restart print-cam` (a changed
  `docker-compose.yml` needs the Portainer stack updated instead).

`curl -s localhost:3400/healthz` says which version is actually running and whether the MQTT
link is up.

## If the picture stops

Work down this list; each step is independent of the ones below it.

1. **Is a job actually running?** By default an idle printer shows no picture, on purpose.
   `curl -s localhost:3400/api/status` says what the printer reports.
2. **Is the printer in LAN-only mode with live view on?** Cloud mode closes port 322. Check from
   the host: `timeout 3 bash -c 'echo > /dev/tcp/192.168.1.50/322' && echo open`.
3. **Is Bambu Studio watching?** The H2C serves one camera connection at a time.
4. **`docker logs print-cam`** (picture) and **`docker logs print-web`** (status) name the real
   fault. The two that matter:
   - `failed to verify certificate` / `certificate fingerprint mismatch` → the fingerprint is
     stale (below).
   - `bad username or password` → the access code changed. It changes whenever the printer's
     network settings are reset.
5. **The certificate fingerprint and serial.** Re-read both on the host, put them in
   `BAMBU_CERT_SHA256` and `BAMBU_SERIAL` (and the Portainer stack variables), then restart:

   ```sh
   openssl s_client -connect 192.168.1.50:322 </dev/null 2>/dev/null \
     | sed -n '/BEGIN/,/END/p' > /tmp/printer.crt
   openssl x509 -in /tmp/printer.crt -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':'
   openssl x509 -in /tmp/printer.crt -noout -subject   # CN=<serial>
   ```

6. **The IP moved.** Give the printer a DHCP reservation on the router, or update `BAMBU_IP`.

## Notes and things not done

- **No audio.** The printer doesn't send any, so the page has no volume control.
- **Two hotend fields are deliberately not shown.** `wear` reads 128 for every fitted hotend and
  0 for the empty mount, so it behaves like a flag rather than a percentage; `tm` is 350 for all
  of them, plausibly the maximum temperature. Neither has enough evidence behind it to put a
  label on. `holder.pos` and `ext_tool.mount` may track which bay slot is being reached for, but
  that needs watching a tool change to confirm.
- **Lower latency.** mediamtx can do low-latency HLS (`hlsVariant: lowLatency`, about 1 second)
  and WebRTC (sub-second). Neither suits this setup as it stands: low-latency HLS depends on
  chunked, blocking responses that the Cloudflare Tunnel buffers, and WebRTC wants UDP straight
  to the host, which an HTTP tunnel can't carry. Both would work fine for a viewer on the LAN.
- **The page polls `/api/status` every 3 seconds** rather than holding a socket open. It is one
  small request and it survives anything the tunnel does to long-lived connections.
- **Nothing is read back to the printer.** The MQTT link only subscribes and asks for a dump; it
  never sends a command. Pausing or stopping a print from the page would be a deliberate step,
  and would want some kind of sign-in first, which this site does not have.
- **The plate's picture works for both card and cloud prints**, and degrades quietly when it
  cannot be had. See *The plate picture* below.
- **The printer's timelapse videos are watchable from the history**, read off the same SD card.
  See *Timelapse videos* below.
- **The sensors are logged and charted** — AMS humidity and temperature, filament remaining,
  hotends, bed and chamber. See *Sensor history* below.
- **Still on the table:** `print.gcode_file_prepare_percent`, for download progress before a
  cloud print begins.

### The plate picture

Every `.3mf` is a zip, and the slicer puts these inside it:

| Entry | What it is |
|---|---|
| `Metadata/plate_<n>.png` | the render of the plate — what the page shows |
| `Metadata/plate_<n>_small.png` | the same, smaller |
| `Metadata/top_<n>.png` | a top-down view of the plate |
| `Metadata/pick_<n>.png` | the colour-coded footprint the printer uses to pick parts to skip |

Where that `.3mf` lives depends on how the job was started, and `thumbnail.js` takes a
different route for each:

| Started from | Route |
|---|---|
| the SD card | FTPS to the printer, find the `.3mf`, read the entry with `zip.js` |
| the cloud | the presigned HTTPS URL in `print.url`, read with ranged requests by `httpzip.js` |

Either way the picture is cached under `<DATA_DIR>/thumbs/<job>.png`. Changing `WANTED` in
`thumbnail.js` serves the top-down or pick image instead — the plumbing is identical.

On the page it fills the frame while the stream is coming up, then shrinks into the top-right
corner, which the camera angle leaves empty.

**Why two routes.** FTPS exposes the SD card and nothing else — the root holds `/ipcam`,
`/timelapse` and `System Volume Information`, with no `/cache` and no `.3mf`. A cloud job's file
lives in internal storage (`print.gcode_file` is `/data/Metadata/plate_1.gcode`) where FTP
cannot reach it. But the printer publishes a presigned HTTPS URL to that same file in
`print.url`, so the cloud route reads it from there.

**That fetch is one of only two requests this service makes off your own network.** The other
is the weekly refresh of the warning-code list (see *What a warning code means*), which sends
nothing about the printer or its owner and can be turned off with `HMS_REFRESH=false`.
Everything else — camera, MQTT, FTPS — is the LAN. `CLOUD_PLATE_FETCH=false` turns this one
off. Three rules follow from the URL being a credential in a query string, all enforced in
`httpzip.js`:

- it is **never logged**, and never reaches the browser — it is read through `printer.cloudModel()`
  and deliberately kept out of `status()`, which is what `/api/status` serves;
- a **redirect is never followed**, since that would hand the signature to whatever host the
  `Location` names;
- only `https:` is accepted.

**Two limits the printer imposes.** `print.url` is published **once**, in the job-start message
— it appeared in 1 of 804 observed messages and in no periodic push — and the signature lasts
about **an hour**. So the fetch is eager: the server pulls the picture as soon as a job appears
rather than waiting for a viewer, because a print nobody opened within the hour would otherwise
lose its picture permanently. A server that was not running when the job started cannot get it
at all, and a job whose URL has aged out gives a 403, which is treated as final.

**Only the whole archive is avoided, not the work.** `httpzip.js` reads the zip index from the
end of the file and then only the one entry it wants, so a plate PNG costs about 100 KB of
transfer out of a model that may be tens of megabytes. Three ranged requests do it: the tail
(which usually carries the whole central directory), the entry's local header, and its bytes.

The source is consulted **once per job, not once per request**: the answer is memoised. Misses
are remembered too, but only the settled ones — an expired signature or an archive with no
plate picture is final, while a timeout or a dropped connection is tried again up to four
times, because for a cloud job there is only an hour in which to succeed.

Finding the file on the **card** is best-effort: the printer names the gcode, not the 3mf, so it
matches a `.3mf` against the job name and otherwise takes the most recent one. That fallback is
reached **only for card prints** — letting a cloud job fall through to "most recent file on the
card" would caption it with a picture from some earlier print.

What has and hasn't been tested. `zip.js` is verified byte-exact against both deflated and
stored archives. `ftps.js` is verified against the printer itself (fingerprint check, directory
listing, and a binary download whose length matched the listing exactly). `httpzip.js` is
verified against real archives over HTTPS, byte-for-byte against a full download of the same
file, across every branch it has: a 4.2 MB archive of 135 entries by ordinary `206` ranges; an
11 KB one whose host answers a too-large suffix range with `416` rather than clamping, so the
whole file is taken instead; a central directory too large for the tail, forced by shrinking
the tail, which makes it fetch the directory separately; a missing entry returning `null`
rather than throwing; and the error classification above. Refusal of plain HTTP and of
redirects is verified.

**The cloud route is now verified end to end.** It was built while a cloud job was already
running, whose URL had expired, so it went in untested; the next two cloud prints both fetched
their plate picture from a live `print.url` without being asked, which is the eager prefetch
doing exactly what it is there for. **One step still has not been exercised:** matching a real
SD-card job to its `.3mf`, for want of a print started that way.

### Timelapse videos

The printer records its own timelapse whenever the slicer asked for one, and writes it to the
SD card — so these come off the card over FTPS exactly like a plate picture, and nothing is
fetched from Bambu's cloud. Each finished print in the history that has one gets a **Watch
timelapse** button, which plays it in place and turns into **Hide timelapse**. Only one plays
at a time: opening a second closes the first, because two open players push everything below
them out of reach.

| On the card | What it is |
|---|---|
| `/timelapse/video_<stamp>.mp4` | the finished recording — H.264, 1680×1080, no audio track |
| `/timelapse/thumbnail/video_<stamp>.jpg` | a still from it, used as the player's poster frame |
| `/timelapse/temp.video` | a 48-byte stub while a print is running |

Because it is `temp.video` until the print ends, a video can only ever appear in the history,
never beside a job in progress. That is also why the page does not offer one for the current
print.

**Matching a video to a print is the whole problem, and the filename is a trap.** The clock
that names these files is not the clock that timestamps them: on this printer the names run
about **2h 55m** off real time, and the offset is not a timezone — it does not line up with
either the job's start or its end in any zone. The filesystem's modification time, read with
`MDTM`, is accurate UTC and lands on the moment the print finished. Measured against three
prints with known end times it was out by **1s, 1s and 4s**. So videos are paired with prints
by end time, within a three-minute window, and the names are treated as opaque labels.

The pairing is one-to-one and taken in order of how well each pair agrees, so a near-miss
cannot steal a video from the print it actually belongs to.

**Videos are collected, not merely cached.** When a print ends — finished or failed — the
server fetches its video within the next few minutes and keeps it under
`<DATA_DIR>/timelapse/`, without anybody asking. The card is the printer's **own** rotating
store: those files are borrowed, and the history outlives them. Afterwards the page is served
from disk and the card is not touched again, which also means **the history still plays when
the printer is switched off**.

Collection runs off the same two-second observer that watches for jobs, takes at most one print
per tick so FTPS sessions are never concurrent, and backs off 10s, 20s, 40s … up to five
minutes between attempts over a half-hour window. The video is renamed out of `temp.video` the
moment the print finishes, so the first or second attempt normally has it; the rest of the
window is for a card still flushing. A print that had already ended before the server started
gets two attempts rather than ten — that is a backfill of whatever is still on the card, not
something worth retrying for half an hour.

What has been collected is remembered in `<DATA_DIR>/timelapse/index.json`, so a restart does
not forget and does not re-download. It is reconciled against the files actually present on
load, so emptying the directory by hand cannot leave the index claiming videos that are gone.

**Videos are filed under the print's end time, not its job key.** A print started without a
cloud task behind it reports `job_id` `"0"` — and so does every other one, so keying on that
filed every such print's video under a single entry and showed the newest of them against all
of them. The end time is unique to the millisecond and is already what the matching is built
on, so it is what `/api/timelapse/<end>.mp4` is addressed by too. The index carries `"v": 2`;
an older file is ignored and re-filed, which costs one directory listing and no downloads.

Serving from a local file is also **what makes seeking work**: a `<video>` that cannot be given
byte ranges cannot be scrubbed, and only a file on disk can answer `Range` with
`206 Partial Content` sensibly.

The store keeps the 12 most recent videos and at most 1 GiB, dropping the oldest first. The
history shows ten prints, so nothing still on the page is ever dropped. A download goes to a
`.part` file and is moved into place only when complete, so a half-finished file is never
served and an interrupted fetch leaves nothing behind to be mistaken for a whole one.
Simultaneous first-watches of the same video share one download.

**The card is consulted only when something is missing.** `/api/history` answers from the store
first, which costs no FTPS session at all and is the normal case. If some print's video is not
held yet it falls back to listing the card, and then on a four-second deadline, because an
unreachable or busy printer must not leave the dialog hanging. The listing carries on in the
background, and `cardChecked: false` tells the page to ask again shortly instead of concluding
there are none. The listing itself is cached for a minute, so several open tabs cost one
session.

What was tested, against the printer and a real browser: the three prints in the history all
matched their videos; collection pulled all three, with posters, within ten seconds of start-up
and then went quiet; `index.json` survived a restart; **with the printer's address pointed at a
black hole, the history still listed all three videos, served them, and answered `Range`** —
which is the whole point of collecting them. A 4 MB video came off the card in under 2 seconds
and a 9.8 MB one in about 3; the file is byte-identical in length to the card's listing and
plays as H.264; served from the store, `/api/history` answers in under a millisecond and a
10 MB video in 14 ms. `206` responses are correct for a leading range, an open-ended range and
a suffix range, with `416` for a range past the end and for a malformed header. The player
loads, plays, advances and seeks at 2560×1440 down to 320×568 with no overflow at any of them,
and sizes to the video's own aspect rather than letterboxing. The button toggles, opening a
second video closes the first, closing the dialog tears the player down (`networkState` back to
0) so a download does not continue unseen, and the dialog still closes properly. Four
simultaneous first-watches produced one download, and the prune kept the newest 12 and removed
the orphaned posters with them.

**One bug this feature exposed rather than caused.** `#history-body` carried
`max-height: calc(80svh - 4rem)` while the dialog itself was capped at `min(80svh, 44rem)`. On
a window taller than about 880px the body's limit came out larger than the dialog's, so the
body never reached its own scroll limit and the dialog — which is `overflow: hidden` — quietly
clipped the bottom of the list, with no way to scroll to it. Any tall enough row would have
done it; a video is simply the first one that did. The dialog is now a flex column and the body
takes the height the head leaves (`flex: 1 1 auto; min-height: 0`), so it scrolls within
whatever height the dialog has. Note the rule is `dialog#history[open] { display: flex }` — an
unconditional `display` on a `<dialog>` beats the UA's `dialog:not([open]) { display: none }`
and the dialog would never close, which is the same trap as the `[hidden]` one above.

### Sensor history

The printer only ever reports *now*. Anything about yesterday has to be written down as it
happens, so `trends.js` samples the same status the page reads and appends it to a log; the
**Sensors** button draws it.

What is recorded, all of it on the same clock:

| Series | Where it comes from |
|---|---|
| AMS humidity, per unit | `ams.ams[].humidity_raw` — the real percentage, not the 1–5 level |
| AMS temperature, per unit | `ams.ams[].temp` |
| Filament remaining, per spool | `ams.ams[].tray[].remain` |
| Hotend temperature, per extruder | `device.extruder.info[].temp`, unpacked |
| Bed and chamber | the same two the page shows |

**It samples every 30 seconds but only writes when something moved** — 0.3°C, 1% humidity, 1%
remaining — with a heartbeat line every ten minutes regardless, so a flat stretch is a recorded
fact rather than a hole. A quiet printer costs a handful of lines an hour instead of 120. One
file per day under `<DATA_DIR>/trends/`, which makes both reading a range and expiring old data
a matter of picking filenames; 30 days are kept.

`/api/trends?hours=N` thins each series to at most 500 points — the plot is about 530px wide,
so more than that is detail nobody can see — by keeping the **last real reading** in each
bucket rather than averaging, so every point drawn is a value the printer actually reported.

Three things about the charts that are deliberate:

- **Humidity and temperature are separate charts.** They share a time axis and nothing else.
  Two scales on one pair of axes invents a relationship that is not in the data.
- **Humidity is not pinned to 0–100%.** A desiccant box lives between about 5% and 25%, and the
  drift across that band is the entire reason to chart it; pinned to 0–100 it is a flat line in
  the bottom fifth. Filament remaining *is* pinned, because a spool running from full to empty
  is the story there.
- **A gap in the data breaks the line** rather than being drawn straight across hours nobody
  observed. The threshold has to be measured against the server's thinning bucket, not a fixed
  number of minutes: over a week the bucket is about twenty minutes on its own, and a fixed
  twenty-minute threshold broke every single segment into its own polyline.

The series colours are the first five of a fixed order, checked with the data-viz validator
against this page's panel colour (`#161a22`) — lightness band, chroma floor, colour-vision
separation and contrast all pass, worst adjacent pair ΔE 11.1 under protanopia. A sixth series
means checking again rather than picking a nice-looking hue. Colour follows the series' fixed
position among its group's keys, not how many happen to have data, so changing the time range
never repaints a line. Every chart has a legend; those with four or fewer lines are labelled
directly as well, and *Show numbers* gives the same data as a table.

### Rising humidity

A sealed AMS with live desiccant sits at a low humidity and stays there. Two things break
that — a seal that is not sealing, and desiccant that has taken up all it can — and neither
announces itself. The humidity does not jump, it creeps, a fraction of a percent an hour, until
weeks later the box is no drier than the room. That is invisible to anyone reading the number
once a day and obvious in a day of history, which the sensor log already has. So `humidity.js`
looks for **a rise rather than a level**: a level cannot tell a box that has always been damp
from one that is going wrong, and cannot warn before the damage is done.

Four things make the test survive real data:

- **One reading an hour.** The log writes a line when something moves, so a busy hour during a
  print leaves far more lines than a quiet hour overnight, and fitting a line straight to those
  lets one busy afternoon outvote the day. Each hour is reduced to its median first.
- **A median slope** (Theil-Sen, the median of the slopes between every pair of hours) rather
  than a least-squares fit, which would chase a single bad hour.
- **Steadiness measured separately from size**, and in two ways. The share of hour-pairs that
  rise says whether this is a trend or a wobble that ends high — but on its own that is fooled
  by a step, since a lid left open at midday leaves two flat plateaus and three quarters of the
  pairs across the join do rise. So the climb is also asked *where* it happened: **no single
  hour may carry more than half of it**.
- **The climb has to arrive somewhere new.** This is the one a week of this printer's own
  history turned out to need. A heated box does not hold a steady reading: it dips while it is
  warm, because the same water in warmer air reads as a lower percentage, and climbs back as it
  cools. The AMS HT here wanders between 11% and 18% inside a day doing nothing else, and every
  one of the **seven times a week** the first version of this would have cried wolf was a
  recovery from one of those dips. So a rise is reported only when it leaves the reading above
  the median of **the previous seven days**: moisture getting in makes a new high, a dip filling
  back in does not. That is also why there is no absolute threshold — the baseline is the level
  test, and it is each unit's own.

Converting to dew point instead was tried, since that is the textbook answer to humidity that
moves with temperature. On this data it was **worse**: at the 1–4% the AMS 2 Pro reads, one
percent of sensor resolution is about seven degrees of dew point, so it amplified the
quantisation into a signal and fired more than twice as often as the raw reading did.

And one thing the test is told to ignore: **drying**. A cycle drives the humidity down hard and
it climbs back afterwards, which is the strongest "rise" this will ever see and means nothing,
so any window containing one is left alone. That is why `trends.js` records a `ams.<id>.dry`
flag beside the readings — recorded but deliberately never charted, since `trendMeta` gives it
no label and the page draws only the series it has a label for.

Two windows are checked, a day and a half-day, the day being the headline. The rise each has to
clear is the same number, so the shorter one is the stricter rate test and only fires on a
faster climb; it is there so a creep that began at lunchtime is not sat on until the following
lunchtime. Re-evaluated every ten minutes, over the last eight days of log — a week of baseline
behind a day of window.

The thresholds are in the constants at the top of `humidity.js`. They were tuned against a week
of this printer's history, at which point **both units read quiet across all 78 three-hourly
checks in that week**, and they are the first thing to revisit if this ever says something
surprising. A week is not much to tune against.

### Total print time

The side panel's **Total printed** reading is an odometer the printer does not keep.

The only cumulative counter anywhere in the data is `device.nozzle.info[].p_t`: seconds of
printing, counted **per hotend**. There is no machine total, and there is no asking for one
either — every command in the `print` namespace comes back `err_code 84033543`, *"mqtt message
verify failed"*, over a LAN connection. That is a signature check, not an unknown command, so
`get_statistics`, `get_maintenance` and `get_accessories` are all equally out of reach whether
or not anything exists behind them. Only `info.*` and `system.get_access_code` answer unsigned.

Summing the hotends fitted right now is nearly the answer, and wrong in the way that matters:
the counter belongs to the hotend, so **taking one out of the bay would make the total go
down**, which is not a thing an odometer does. So `odometer.js` banks each hotend's figure
against its serial in `<DATA_DIR>/odometer.json`, and the total is the sum over every hotend
this printer has ever reported — the five in the bay, the one on the carriage, and any since
put in a drawer.

- **Each serial's figure only ever rises.** A counter that resets keeps its high-water mark
  rather than dragging the total backwards; a genuinely new hotend has a new serial and starts
  from nothing.
- **The dock in use is deduped.** It reports the details of the hotend that came out of it,
  which is the one on the carriage, so counting both would double that hotend's hours.
- **Only induction hotends count.** A standard H2 nozzle has no electronics and always reports
  zero. It costs nothing: one induction hotend is always mounted, and `p_t` accrues against
  wall-clock while a job runs — position 0's counter advanced by exactly the gap between two
  probes during a print — so every job is counted exactly once by whichever one was fitted.
- The file is written at most once a minute. It only matters for hotends that have left the
  machine; for the rest the printer is still the source of truth, so a lost minute costs
  nothing.

What it cannot know is what the machine did before any of its current hotends existed — but
neither can anything else, which is the whole reason it is built on `p_t` rather than on the
jobs this service has watched go by.

### Two notes on FTPS

Both cost an hour to find, and anything revisiting the thumbnail will hit them again:

1. **Send the transfer command before awaiting the data handshake.** vsftpd does not begin the
   data channel's TLS handshake until it has the command, so connecting and waiting for the
   handshake first deadlocks — `PASV`, open the socket, send `LIST`/`RETR`, *then* await it.
2. **Force TLS 1.2 on the control connection.** vsftpd wants the data channel to resume the
   control session; under TLS 1.3 the ticket arrives asynchronously after the handshake, so
   `getSession()` is empty exactly when the data connection needs it.
- **The page is `noindex`** and there is no sign-in, by design: anybody with the URL can watch.
