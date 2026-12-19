---
type: "Guide"
title: "Maintenance and self-repair"
description: "Routine care, what each alert means and how to clear it, health checks, backups, updates, and replacing parts on a seedypod unit."
status: "draft"
generated: {"by": "claude/opus-5.5", "at": "2026-10-31T13:00:00+00:00"}
sources: [{"resource": "/hardware/hal.md", "title": "hald reference"}, {"resource": "/hardware/pin-map.md", "title": "Gardyn hardware map"}, {"resource": "/INSTALLATION.md", "title": "Installation"}, {"resource": "/SENSORS.md", "title": "Adding a probe"}]
---

# Maintenance and self-repair

This page covers keeping a unit healthy and fixing it yourself. Two kinds of
advice are mixed here:

- **seedypod behaviour** (alerts, commands, files) comes from the code and is
  tested on the simulator. The light, sensor, camera and update steps have also
  run on a real Gardyn 3.0; the pump and water-level steps haven't yet.
- **Physical care** of the tower is general hydroponics practice. It isn't
  specific to, or verified on, every Gardyn model; where the hardware itself
  is unverified, the [hardware map](hardware/pin-map.md) says so.

## Routine care

| How often | What | seedypod helps by |
|---|---|---|
| Weekly | Top up the tank. Add nutrients. | Tank level on the dashboard, a percentage between the Full and Empty distances in Settings → Tank: just after filling, **Set as full** there and Save make it read 100 %. `water_low` alert. The **Feed** chore and its reminder, counted from the last feed in the tank log (how often: Settings → Grow reminders → Feed). |
| Every 2–4 weeks, or each grow cycle | Drain the tank, wipe out algae and root debris, rinse the pump intake. | `pump_fault` (dry run) if the pump starves. The pump-power tile shows a clogged pump drawing less or more than usual. |
| Monthly | Recalibrate a pH probe (mid point at least). Check EC against a 1.413 mS/cm standard. | The calibration wizard on the **Sensors** screen ([Adding a probe](SENSORS.md)). |
| Monthly | Wipe the camera lenses. Check both cameras still frame their pods. | **Analysis → Latest photo** shows what each camera sees. A sudden drop in every pod's green area usually means a dirty or knocked lens, not dying plants. |
| Between grow cycles | Clean the pods and the grow column. Check the light bars for dead LEDs. | **Grow → End cycle / Start cycle** resets reminders. |
| Weekly, or nightly with a mirror | Back up the unit (below). | Nightly uploads to the mirror's bucket. The **Backup overdue** alert after 7 days without one. |

Store pH probes wet, in their storage solution, never in distilled water.
A probe that drifts after a fresh calibration, or responds slowly, is near
the end of its life.

## Alerts and what to do

| Alert | What it means | Fix |
|---|---|---|
| **Water low** (`water_low`) | The ranger reads the surface further away than `limits.water_low_cm` (16 cm by default). With the dry-run guard on `level` or `both`, the pump won't start and the app says so. On `current` the pump keeps running on its current guard, so the app shows it as a warning. With no trusted reading at all it reads **Tank level unreadable**, also a warning: a sensor problem, not low water. A warning raised again within 6 hours doesn't pop up again; Alerts still lists it. | Fill the tank. The alert clears by itself after 6 good telemetry rounds, a minute at the default `telemetry_interval_s`. Nothing restarts the pump: the next scheduled cycle runs. If it stays on with a full tank, check Settings → Tank calibration and the ranger's view. |
| **Pump fault** (`pump_fault`) | The dry-run interlock stopped the pump: the water read further than `limits.water_low_cm` on two readings in a row, or not at all for 3 seconds (one lost read doesn't count). With `limits.pump_dry_current_a` set, a pump drawing less than that is pulling air, and the fault says what it drew ("pump drew 0.4 A, below 1.2 A for 0.3 s: it's pulling air") even with a full tank. Or it ran past `limits.pump_max_run_s`, or the board got too hot, or the pump driver refused a stop (`stop-failed`), or, with `limits.pump_dry_guard = "current"`, the pump monitor gave no reading for 2 s (`monitor-lost`). A dry-run clears itself once the water has read good for a minute (six telemetry rounds), so filling the tank is enough; the others are **latched**: the pump stays off until acknowledged. | Fix the cause (water, intake, kinked tube), then acknowledge it in **Alerts** or long-press the button (1 s). |
| **Dosing lockout** (`dose_fault`) | A doser hit its daily cap or its lockout count (ADR-0014). Latched. | Check the reservoir and the dosing schedule, then acknowledge. |
| **Board over temperature** (`over_temp`) | The board's temperature sensor or its alert line tripped. The pump is refused. | Check ventilation and the PSU. It clears when the board cools. |
| **Camera missing** (`camera_missing`) | A camera gave no usable still. The detail says which camera and why: `device not present` is unplugged or a stale device name; `no good frame: damaged frame` is a camera that's there but sending torn frames, usually a marginal USB path. | Reseat that camera's USB cable and check for damage along its run. `hald --list-cameras` should show both. If they swapped ports, regenerate the rules ([Camera names](hardware/hal.md#camera-names)). It clears when every camera has given a good still. A unit with one bad camera keeps working on the other; it's fine to leave it that way. |
| **Top / Bottom camera connection** (`camera_link_upper`, `camera_link_lower`) | That camera is sending damaged frames, which usually means a failing cable or connector. It appears at 4 damaged frames in the last 20, and one photo can only add 3 however many times it retried, so one glitch can't raise it. "May be failing" means some photos still work; "has failed" means the last 6 were all damaged. An unplugged camera doesn't count: that's **Camera missing**. | [Reseat its cable](#reseat-a-camera-cable). It clears after 12 good frames in a row. Once you've reseated the cable you can dismiss it; it only comes back on a new pattern. |
| **Camera hub connection** (`camera_hub_flaky`) | The USB hub the cameras share didn't come up by itself on at least 3 of the last 10 starts. It's the same physical link, so it often comes before camera trouble. If you've turned on automatic reboots for the hub (`reboot_attempts` in `hal.toml`, off by default), each one counts as a start, so expect a few restarts after a power-up while this is up. | [Reseat the cables](#reseat-a-camera-cable), and try a new cable between the Pi and the hub. It clears once at most 1 of the last 10 starts missed. |
| **Hardware daemon offline** (`hal_offline`) | Core lost `hald`: it crashed, the Pi rebooted, or the MQTT broker went away. | `journalctl -u hald -n 100`. `systemctl status mosquitto`. `hald` restarts itself (`Restart=always`). |
| **Light fault** (`light_fault`) | The light didn't take a command. | Check the light-bar connector, then `journalctl -u hald`. |
| **Backup overdue** (`backup_stale`) | No off-card backup has succeeded for 7 days. On a unit that never had one it reads "No off-card backup yet", 7 days after core first started. Also a problem sensor in Home Assistant. | **Settings → Backup → Download backup**, or set up the mirror for nightly backups. If the nightly upload is failing, Settings → Backup says why. It clears on the next backup. |
| **Watering moved to the next stage** (`watering_followed`) | With **Follow the grow cycle** on (the Follow switch on the protocol card, on Grow and Water; on by default), the pump cycles moved to the next growth stage's preset as the days since sowing passed: germination (once a week on the sowing weekday) to day 7, seedlings to day 13, young plants to day 21, then mature greens and herbs; a fruiting crop goes from germination to the fruiting preset on day 8. It only moves forward: a new grow cycle over grown plants leaves their cycles alone. While germinating, it keeps the weekly run on the sowing weekday, moving it (with this notice) if the grow cycle is restarted on another day. It only replaces cycles that are still exactly as a preset wrote them (all on, on the preset's days, the preset's length); it never creates cycles where there are none, and never touches ones you set, paused or trimmed by hand. Days count from the grow cycle's start, else the earliest sow date, on the unit's calendar. | Nothing, if the new cadence suits; check the roots after a few days. To keep a schedule as it is, turn **Follow the grow cycle** off. Dismiss the notice once read. |
| **No light schedule / No pump schedule** (`setup_light_schedule`, `setup_pump_schedule`) | Pods are planted, but no light schedule or no pump cycle is on (enabled, on some day, and for a light, bright at some point). Also the **Setup** line on Status and MCP `setup_check` ([ADR 0029](adr/0029-care-engine-and-agent-boundary.md)). | Add or turn on a light curve on **Light**, or a pump cycle on **Water**. It clears as soon as one is on. A dismissed warning stays dismissed until the problem changes. |
| **Tank sensor** (`setup_water_sensor`) | The tank level sensor isn't answering, or half or more of the last hour's readings were flaky (`suspect`: fewer than two pings agreed, as in #211), with at least 30 readings to go by. The odd flaky reading is ignored: while most are good, chores go by the last good level (if under 15 minutes old). | Check the ranger's cable and that nothing blocks its view. It says how many of the hour's readings were flaky, and clears once fewer than 1 in 4 are. Just after a restart, with too few readings to count, it stays as it was. |
| **Top off the tank / Feed / Thin seedlings** (`chore_top_off`, `chore_feed`, `chore_thin`) | A reading made the chore due: the tank is below half, EC is below the crop's target, or most young pods show leaves on camera. Only a reading the unit trusts (quality good, under 15 minutes old) raises one ([ADR 0029](adr/0029-care-engine-and-agent-boundary.md)). Feed is also the feed reminder: without an EC probe it comes up on its calendar, the sprout dose 14 days after planting, then every 7 days (Settings → Grow reminders → Feed; 0 turns it off) after the last feed in the tank log. Other calendar chores show on **Care → Chores** and in **Needs you**, not here. | Do it, then **Done**. That logs it in the tank log, and the reading gets an hour to catch up before the chore can come back. It clears by itself when the reading recovers, or when you log the chore yourself (**Care → Chores → Log**, or the tank log). |
| **Thin seedlings / Check roots / Harvest window** | Grow-cycle reminders from Settings → Grow reminders. | Do the task and dismiss the alert. |
| **Add nutrients** (`reminder_nutrients`) | Retired: the old fixed weekly timer, replaced by **Feed** above. One left open from before the update clears itself when core starts. | Nothing. In Home Assistant, the **Add nutrients** sensor and its done button now follow **Feed**. |

## Health checks

On the Pi:

```sh
systemctl status hald seedypod-core mosquitto
journalctl -u hald -f                      # live daemon log
hald --config /etc/seedypod/hal.toml --check   # config errors and planned devices
sudo i2cdetect -y 1                        # expected below
hald --list-cameras                        # both cameras and their USB ports
mosquitto_sub -v -t 'seedypod/#'           # everything hald publishes
curl -s localhost:3000/api/healthcheck
```

Expected I²C addresses, with the stock parts and the default probe addresses:

| Address | Part |
|---|---|
| `0x48` | PCT2075 board temperature |
| `0x40` | INA219 pump power monitor |
| `0x38` | DHT20 air temperature + humidity (3.0 / Studio) |
| `0x5c` | AM2320 air temperature + humidity (older units, instead of 0x38) |
| `0x63`, `0x64`, `0x66` | Atlas EZO pH, EC, RTD probes, if fitted |

The **Sensors** screen shows the same inventory, with any part that didn't
answer at boot marked **not found** and the reason.

**Settings → SD card → Database** shows what's writing to the card: each
table's rows, size, last write and writes per hour, busiest first, plus an
integrity check. A scan reads the whole file, so the first one after opening
the page can take a minute on a unit. It never shows the contents of a row.

## Backups

A backup is one file, `seedypod-backup-<unit>-<date>.tar.gz`, that holds
everything needed to rebuild the unit on a new card:

| In the bundle | From |
|---|---|
| `seedypod.db` | The database: settings, schedules, grow cycles, pods, Autopilot rules, alerts, telemetry, analysis results. Copied with SQLite's online backup, so core keeps running. |
| `etc/seedypod/hal.toml` | Pin map, limits and unit id. |
| `etc/mosquitto/seedypod.passwd` | The Home Assistant broker password, if `--mqtt-lan` made one. |
| `var/lib/seedypod/*.json` | `hald`'s state: light level, dosing ledgers, probes added in the app (`sensors.json`). |
| `homekit/*.json` | HomeKit's identity and pairing keys, once HomeKit has been on (ADR 0023). Restored onto the same unit, it stays paired in Home. |
| `captures/` | Photos, only when you ask for them. |
| `manifest.json` | Unit, core and `hald` versions, database schema, creation time and a checksum per file. |

There are two ways to get one off the card. A copy on the same card would die
with it, so there is no local one.

- **Download.** **Settings → Backup → Download backup**, any time. **Include
  photos** adds the stills (without a mirror, that's the only copy of them;
  it makes the file much larger). The file holds the bucket secret and the
  MQTT password, so keep it somewhere private.
- **Nightly to the mirror's bucket.** With the off-device mirror set up
  ([Capture analysis](ANALYSIS.md#mirror-photos-off-the-unit-opt-in)), a
  bundle without photos (the mirror already has them) goes to `backups/`
  under the mirror's prefix every night after 03:00 unit time. It keeps the
  newest 14 for this unit and leaves other units' backups alone. **Back up
  now** runs it early. Failed uploads retry hourly.

If no backup has succeeded for 7 days, the **Backup overdue** alert comes up
on Home, in **Alerts** and in Home Assistant.

If **Settings → Backup** says a file was left out with "permission denied",
rerun `install-hal`. It adds core's user to the `seedypod` group, which can
read `hald`'s files.

From a script: `curl -OJ http://seedypod.local/api/backup/download`
(`?photos=1` for photos). `GET /api/backup` shows the last backup, and
`POST /api/backup/run` runs a bucket backup.

To keep more than 30 days of photos, turn on the off-device mirror. For
analysis on another machine, use **Analysis → Export a dataset**.

### Restoring a backup

A restore brings back the settings, schedules, grow cycle, pods, Autopilot
rules, app-added probes, calibration and history. The unit keeps its
identity: the `unit_id` comes back in `hal.toml` or, failing that, from the
Pi's serial number, which a card swap doesn't change. So Home Assistant keeps
the same device and entities.

There are three ways to start one:

- **Welcome → Restore from a backup** on a fresh install. Upload the file,
  or enter the mirror's bucket settings from the old card, then pick a
  backup (newest first).
- **Settings → Backup → Restore from a backup…** on a running unit. It uses
  the saved bucket, and asks before it replaces anything.
- **`scripts/install --restore <file|url>`** from the shell.

Each one runs the same root helper, `/usr/local/sbin/seedypod-restore`. It
checks the bundle first. It refuses a file that isn't a seedypod backup,
has a damaged file, or comes from **newer** software than the unit runs. In
that last case it names the core version to install first. Then it stops
`seedypod-core` and `hald`, puts the files in place and starts both again.
Database migrations run on start, as on any update. It takes under a minute,
and the page reloads when the unit is back.

**Undo.** The replaced files are kept until the next restore. If you
restored the wrong backup, use **Settings → Backup → Undo restore** (or
`sudo seedypod-restore --undo`). A second undo redoes the restore.

## Check which camera is which

Use this after replacing a camera or moving a cable, or if **Analysis** seems
to score the wrong pods. The names `upper` and `lower` come from USB port order
by default, so a swap is easy to miss. Markers settle it in a few minutes, with
no need to open the base.

1. Put **two** dark round markers in pods the top camera can see, and **one**
   in a pod the bottom camera can see. Black pod caps work well against the
   white towers. Choose pods that only one camera can see.
2. Turn the light on, and take a photo from each camera on **Analysis**.
3. The photo with two markers is the top camera (`upper`). The photo with one
   is the bottom camera (`lower`).
4. If the names are the wrong way round, swap them. `hald --list-cameras` shows
   each camera's port:

   ```sh
   sudo hald --camera-rules upper=<port> lower=<port> | sudo tee /etc/udev/rules.d/70-seedypod-cameras.rules
   sudo udevadm control --reload
   sudo udevadm trigger --action=add --subsystem-match=video4linux
   sudo systemctl restart hald
   ```

5. Take the markers out.

Marked photos also make a quick health check. If a photo is torn into bands,
has a solid green or grey block, or a marker appears in the wrong place, the
camera's cable is the first thing to reseat. Its image can't be trusted for
**Analysis**, even though the file looks like a normal photo.

## Reseat a camera cable

Use this when **Alerts** or **Status** says a camera's connection may be failing.
Photos with bands, a solid green or grey block, or a split image point the same way.

1. Check which camera it is. The alert says top or bottom; if you aren't sure which
   is which, do the [marker check](#check-which-camera-is-which).
2. Turn the unit off at the wall.
3. Unplug that camera's USB cable at both ends and plug it back in firmly. Look for
   pinches, kinks and bent pins along its run.
4. Reseat the connectors on the small board beside the Pi, which the cameras' USB
   runs through.
5. Turn the unit on and take a few photos from that camera on **Analysis**.

The notice clears after 12 good frames in a row, which is about half a day at the
default hourly photo. If damaged frames carry on after reseating, the cable or
camera itself is the likely fault. The unit runs fine on one camera in the meantime.

## Power cuts

To save wear on the card, core writes sensor history in batches, every 5
minutes by default (ADR-0021). A power cut can lose up to that much, which
shows as a gap in the charts. Stopping or updating core and taking a backup
write the batch first, so they lose nothing. If the card won't take the batch,
the backup fails and says why, because a backup without those readings would
lose them on a restore. Settings, schedules, grow data and alerts are written
as they happen.

A longer interval saves a little more wear and risks a little more history.
To change it (1–60 minutes):

```bash
curl -X PATCH http://seedypod.local/api/settings \
  -H 'content-type: application/json' -d '{"telemetryFlushMin": 10}'
```

If you query `seedypod.db` directly, the `telemetry` table lags the app by up
to one interval.

## Updates

**Settings → Updates** installs the newest release of your channel (stable, or
dev for `dev-latest`) without building anything on the unit. Pick the channel,
**Check for updates**, then **Update**. The card shows each step and the log
while it runs, and what happened when it's over. It checks each download's
sha256, keeps the previous version, and puts it back by itself if core isn't
healthy afterwards ([ADR 0026](adr/0026-web-update.md)). The unit stops for as
long as core takes to start again, a few minutes on a Pi Zero. Nothing checks
for updates unless you press the button. Over SSH, the same helper:

```sh
sudo seedypod-update --check            # what's installed and what the channel has
sudo seedypod-update --channel stable   # or dev; remembered
sudo seedypod-update --now              # update, with its log on the terminal
sudo seedypod-update --rollback         # put the previous version back
```

The SSH login screen shows what the last check found, from the web or from
`--check`, and how long ago it ran: `update  dev@aed156b available · checked 2h
ago`, or `up to date`. It doesn't check by itself.

It replaces core and `hald`, not the rest of what the installers set up
(systemd units, Node, the port 80 forward). When a release needs those, or
the helper refuses one, rerun the installers. They keep your config and data:

```sh
curl -fsSL https://raw.githubusercontent.com/seedypod/core/main/scripts/install-hal | sudo bash
curl -fsSL https://raw.githubusercontent.com/seedypod/core/main/scripts/install | bash
```

Database migrations run when core starts. **Settings → About** shows the
versions running.

## Replacing parts

Power the unit off at the wall before opening it.

- **SD card.** With a recent backup (in the bucket, or a downloaded file),
  replacing a dead card takes about fifteen minutes:
  1. Flash [seedypod OS](INSTALLATION.md#flash-seedypod-os-recommended) onto a
     new card, ideally a high-endurance one, with the same Wi-Fi.
  2. Put the card in and power on.
  3. Open `http://seedypod.local/`, choose **Restore from a backup**, and pick
     the latest.

  On a card you're setting up by script, flash Raspberry Pi OS Lite
  ([step 1](INSTALLATION.md#1-flash)), run `install-hal`, then `install`, and
  restore the same way, or skip the browser with
  `curl -fsSL …/scripts/install | bash -s -- --restore <file|url>`.

  The unit comes back with everything listed under
  [Restoring a backup](#restoring-a-backup). Photos come back too if the
  backup included them; otherwise they are in the mirror. Without any
  backup, the card is a fresh install: choose **Set up a new garden**.
- **Camera.** Plug it into the same USB port and the stable name follows the
  port, so nothing changes. If you use a different port, run
  `hald --list-cameras` and regenerate the rules. Then
  [check which camera is which](#check-which-camera-is-which).
- **Air sensor.** A DHT20 and an AM2320 are interchangeable: `hald` detects
  which one answers.
- **pH / EC / temperature probe.** Swap the probe on the same EZO circuit,
  then recalibrate. A new circuit at the same address needs nothing else. At
  a new address, remove the old one and add the new one on the **Sensors**
  screen.
- **Pump or light bar.** These are on the Gardyn board's connectors (see the
  [hardware map](hardware/pin-map.md); the exact connectors are unverified).
  Afterwards, run the pump once from the **Water** screen and watch the
  pump-power tile. Then set the light from the **Light** screen.

After any repair, `hald --check` and a look at **Sensors** and **Alerts**
confirm the unit sees what it should.
