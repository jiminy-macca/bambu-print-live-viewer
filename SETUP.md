# Deploying this for another printer

A live camera page for a Bambu Lab printer on your own network: the chamber camera, what the
printer is doing, its spools and hotends, and a history of what it has printed. Nothing is sent
to Bambu's cloud and nothing is sent to the printer — it only ever reads.

`README.md` is the reference for how it all works and why. This file is just how to stand it up.

## What you need

- A machine on the same network as the printer, with **Docker**. It does not need to be
  powerful: nothing is transcoded, and the whole thing idles at almost nothing.
- The printer in **LAN-only mode** with the live view enabled, so port 322 is open.
- About ten minutes.

## 1. Collect four values from the printer

**IP address** — on the printer: Settings → WLAN. Give it a DHCP reservation on your router
while you are there, or you will be editing this again later.

**Access code** — the same screen, "Access Code". Eight characters.

**Serial and certificate fingerprint** — both come from the printer's own TLS certificate, so
read them straight off it rather than hunting through menus:

```sh
openssl s_client -connect <printer-ip>:322 </dev/null 2>/dev/null \
  | sed -n '/BEGIN/,/END/p' > /tmp/printer.crt

openssl x509 -in /tmp/printer.crt -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':'
openssl x509 -in /tmp/printer.crt -noout -subject     # CN=<serial>
```

The fingerprint is needed because the printer's certificate names its serial rather than its
IP, so ordinary verification can never pass. Pinning the fingerprint is the honest way round
that — better than turning verification off, and it is good for ten years.

## 2. Put the files somewhere and fill in the environment

```sh
git clone https://github.com/jiminy-macca/bambu-print-live-viewer.git
cd bambu-print-live-viewer

cp .env.example .env
chmod 600 .env          # it holds the access code
$EDITOR .env
```

Anywhere will do — the bind mounts are relative to the compose file, so there are no paths to
edit. The print history and cached plate pictures land in `./data` beside the code.

Two exceptions, both set in `.env`:

- **Portainer's web editor** keeps the pasted compose file in a directory of its own, so a
  relative path resolves there rather than at your checkout. Set `CODE_PATH` to wherever the
  files actually are, and `DATA_PATH` alongside it.
- **Keeping the history out of the checkout**, so re-cloning or `git clean` cannot take it
  with them: set `DATA_PATH=/srv/printdata` (or wherever), and create that directory first.

`DATA_PATH` also holds the collected timelapse videos, which is the only part of this that uses
real disk. Each print's video is fetched off the card when the print ends and kept, so the page
plays them without the printer; it is capped at the 12 most recent and 1 GiB, which comfortably
covers the ten prints the history shows. The sensor log lives there too and is far smaller — it
writes only when a reading moves, and keeps 30 days.

## 3. Start it

```sh
cd /srv/print && docker compose up -d
docker compose logs -f web      # "connected to <ip>" means the printer link is up
curl -s localhost:3400/healthz
```

The page is on `http://localhost:3400`, published on the loopback interface only. To reach it
from elsewhere on your LAN, change the ports line in `docker-compose.yml` from
`127.0.0.1:3400:3400` to `3400:3400`.

**There is no sign-in.** Anyone who can reach the page can watch the printer. Put it behind a
tunnel, a reverse proxy or your VPN before exposing it to the internet.

## 4. Check it over

| Symptom | Cause |
|---|---|
| "The printer is not reachable" | wrong access code, or the printer is not in LAN mode |
| Picture never starts | `docker compose logs cam` — usually a stale certificate fingerprint |
| Camera off, printer idle | working as intended; set `CAMERA_REQUIRES_JOB=false` to watch anyway |
| No details, picture fine | `docker compose logs web` — the MQTT side is separate from the camera |

## Things that assume an H2-series printer

Everything below has a sensible fallback, so a different model still works — it just might
label something oddly. All of it is in `web/printer.js`.

- **`EXTRUDERS`** maps extruder position to a side and a hotend shape: position 1 is the left
  extruder with a standard H2 nozzle, position 0 the right with an induction one. A
  single-extruder printer (X1, P1, A1) simply reports one, and the second tile will be absent.
- **`DOCKS`** is the six tool-bay docks, `16`–`21`. The printer reports only the occupied
  ones, so the number of docks cannot be read from a message and has to be stated. A printer
  with a different bay needs this list changed; one with no bay reports no positions at or
  above 16 and the whole block stays hidden. A dock outside the list still appears if the
  printer ever reports one.
- **`AMS_NAMES`** turns the module codes `n3f` and `n3s` into "AMS 2 Pro" and "AMS HT".
  Anything else falls back to "Unit \<n\>", which is correct if unexciting.
- **Drying** reads `dry_time` and `dry_setting` off each AMS unit. A unit that does not dry, or
  firmware that does not report it, simply never shows the strip — there is nothing to turn
  off. The one assumption is that **`dry_time` is minutes remaining and `dry_duration` is
  hours**, which was measured on this machine rather than documented anywhere.
- **The humidity thresholds** at the top of `humidity.js` were tuned against one week of this
  printer's history in this room. A different machine, a damper room or a unit that cycles its
  temperature harder may want different numbers; `MIN_RISE`, `MIN_STEADY` and
  `MIN_ABOVE_BASELINE` are the three that matter. Nothing breaks if they are left alone — the
  failure mode is an advisory that is too eager or too quiet, not a broken page.
- **Warning descriptions** come from Bambu's published list, vendored in
  `web/hms-codes.json.gz` and refreshed weekly unless `HMS_REFRESH=false`. The list is not
  model-specific, so it works as-is on any Bambu printer. A code it does not cover shows its
  number and says so; `OBSERVED` in `hms.js` is where a code this machine raises but Bambu do
  not document can be given the wording off the printer's own screen or their app. Three are in
  there already: two H2C chamber-and-door advisories and one eddy current sensor fault.
  **Transcribe, never infer** — the module numbers on the first two point at the opposite
  subsystem to the one they turned out to mean, and the third's module is absent from the
  published list altogether.
- **`PRINTER_MODEL`** in `.env` is only a label; it is not read from the printer, because the
  printer does not say which model it is in any usable way.
- **The camera's shape** is *not* assumed. The page reads the stream's real dimensions and
  fits the frame to them, so a 720p camera gets a 720p-shaped frame rather than black bars.

## What will not work on every printer

- **The plate picture** comes from a different place depending on how the job was started, and
  both work: a card print's `.3mf` is read off the SD card over FTPS, and a cloud print's is
  read from the presigned HTTPS URL the printer publishes for it. That second one is **one of
  only two requests this service makes off your own network** — set `CLOUD_PLATE_FETCH=false`
  to stop it, and cloud prints then show no picture. The other is the weekly warning-code
  refresh, `HMS_REFRESH=false` to stop that; it sends nothing but a request for a public list.

  Two limits on the cloud route, both in the printer's gift rather than fixable here: the URL
  is published **once**, in the job-start message, and lasts about **an hour**. So the picture
  is fetched as soon as the job appears, and a server that was not running when the job started
  cannot get it at all.
- **Timelapse videos** are read off the SD card and played from the history, but only for
  prints the slicer was told to record. A print with no timelapse simply has no button. The
  printer writes these itself; nothing is fetched from Bambu's cloud.

  They are matched to prints by **end time**, not by filename — the clock that names the files
  is not the one that timestamps them, and on this printer the names run nearly three hours
  off. If your printer's history shows a video against the wrong print, that matching is in
  `timelapse.js` and the tolerance is a named constant.
- **Which spool is feeding** is read from `device.extruder.info[].snow` for the extruder that
  is printing, because this printer's `ams.tray_now` is stale — it sat on slot 1 of the first
  unit through a print fed entirely from another one. `snow` means *loaded*, though, so on a
  two-nozzle machine with filament in both it names two slots; which of them is on the plate is
  whichever extruder has a target temperature set, falling back to bits 4-7 of
  `device.extruder.state` when none or both are hot. **Temperature leads because the state word
  is not always full**: this printer has been caught mid-print reporting only the extruder
  count, with the current-extruder field zero by omission. A printer that reports no extruder
  block (X1, P1, A1) falls back to `tray_now`. If your page highlights the wrong spool, those
  are the fields to look at, in `web/printer.js`.
- **The nozzle temperature** is that same current extruder's, not `print.nozzle_temper` — the
  top-level pair tracks extruder 0 on a two-nozzle machine however the toolhead is set, so it
  will happily report an idle nozzle cooling to ambient while the other one prints. Single-nozzle
  printers use the top-level pair, which is correct for them.
- **Left and right** are not in the printer's data anywhere. `EXTRUDER_SIDES` in
  `web/printer.js` says position 0 is the right extruder and position 1 the left, which is
  **this machine, checked by eye**; if your toolhead panel has them the wrong way round, that
  one-line constant is the only thing to change and the progress card follows it. Check it
  against which AMS is plugged into which extruder rather than against which nozzle happens to
  be printing — the wiring stays put, and the busy nozzle does not.
- **Filament Stock** is a ledger of spools rather than slots, in `/srv/printdata/stock.json`.
  Bambu spools are followed by their RFID tag, so they keep their history across slots and
  across being taken out of the machine; spools with no tag are matched on kind, colour and
  level, and a level that jumps upward is read as a new spool rather than a refill. Usage is
  measured against the lowest level a spool has shown, not every downward step, because the
  gauge wanders by a few percent either way. Delete the file to start the ledger over.
- **Removing a spool** from that list sets a flag; it does not delete anything. What the spool
  printed stays in the total used, it stops counting towards what is on the shelf, and putting
  it back in the AMS un-removes it on the next reading. This is the only request the server
  accepts that writes anything, and it is guarded against other sites posting it — but **not**
  against whoever can open the page, which on a public URL is anybody. Put a password at the
  proxy if that matters to you.
- **The warning labels** are a short table of HMS codes that have been seen and checked against
  the wiki. Anything else shows its code and links out, which is still useful.
