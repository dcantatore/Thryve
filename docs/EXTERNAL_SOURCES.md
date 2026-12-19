---
type: "Guide"
title: "External sources"
description: "Readings from a device off the unit: what an external source is, the Sensors screen's list and dialogs step by step, how a device posts pH, EC and water temperature with its token, how long a reading counts, the chart against the light and pump, connecting the sensorpod box, and what to check when nothing arrives."
status: "draft"
generated: {"by": "claude/fable-5.2", "at": "2026-12-19T04:30:00+00:00"}
sources: [{"resource": "/adr/0033-external-readings.md", "title": "ADR 0033: Readings from external sources"}, {"resource": "/adr/0034-events.md", "title": "ADR 0034: Events for charts"}, {"resource": "/adr/0035-pump-run-hints.md", "title": "ADR 0035: Telling a source when the pump runs"}, {"resource": "/adr/0036-top-off-detection.md", "title": "ADR 0036: Recognising a top-off in the EC readings"}, {"resource": "https://github.com/seedypod/sensorpod", "title": "seedypod/sensorpod: the standalone pH and EC box"}, {"resource": "https://github.com/seedypod/core/blob/dev/src/components/Sensors/ExternalSources.tsx", "title": "src/components/Sensors/ExternalSources.tsx: the External sources list and its dialogs"}, {"resource": "https://github.com/seedypod/core/blob/dev/src/hardware/readings.ts", "title": "src/hardware/readings.ts: how a posted batch is checked and taken"}, {"resource": "https://github.com/seedypod/sensorpod/blob/dev/docs/configuration.md", "title": "seedypod/sensorpod: configuration, the [[publishers]] and [[events]] blocks"}]
---

# External sources

An external source is a device off the unit that measures pH, EC or water
temperature and posts the readings to it over your network. The unit shows
them as if its own probe had read them: on the Sensors screen, on the home
screen, in the history, to Autopilot rules and in the API.

This page covers the whole of it: [when to use one](#when-to-use-one),
[how it works](#how-it-works), [the screen](#the-screen-step-by-step),
[what a device sends](#post-readings),
[the sensorpod box](#connect-the-sensorpod-box) and
[troubleshooting](#troubleshooting).

## When to use one

- **You have a Gardyn.** Its Pi Zero is soldered to the carrier board, so
  wiring a probe to the I²C bus means soldering beside the water. A box of its
  own needs no change to the tower.
- **The probe is already on something else:** an ESPHome sensor, a Home
  Assistant automation, another controller. Anything that can make an HTTP
  request can be a source.
- **You want the reference device.** [seedypod/sensorpod](https://github.com/seedypod/sensorpod)
  is a standalone pH and EC box that posts here and also works by itself.
  Its [demo](https://sensorpod.vercel.app) is its page on a made-up tank.

Wire the probe to the unit instead (steps 1 to 4 above) when the Pi's header
is free and you want the unit to calibrate it, publish it to Home Assistant
and keep reading it with the network down.

## How it works

1. **You register the device** on the Sensors screen and give it a name. The
   unit makes a token for it and shows it once.
2. **You put the unit's address and the token into the device.** From then on
   the device does the talking. The unit contacts it for one thing only, and
   only if the device asked: to say that the pump is running
   ([below](#be-told-when-the-pump-runs)).
3. **The device posts its readings** to `POST /api/readings` on its own
   schedule, with the token in an `Authorization: Bearer` header. The token
   says which source is posting; nothing else in the request does.
4. **The unit checks each reading by itself** (sensor, unit, time) and takes
   the good ones. A reading with a recent time becomes that sensor's current
   reading; an older one goes to the history, so a device can catch up after
   an outage.
5. **A reading counts while it is fresh**, three of the device's intervals.
   When the device goes quiet the sensor leaves the screen and doesn't stand
   on its last value.
6. **The device can ask** `GET /api/events` when the light was on and the
   pump ran, with the same token, to draw them behind its own charts.
7. **The device can ask to be told when the pump runs**, so it can read
   faster while a watering stirs the tank.

The unit keeps only a hash of the token, so it can check one but never show
it again. Each source has its own, so one device can be cut off without
touching the others, and a device can't post as another.

## The screen, step by step

Everything is under **Sensors**, in the **External sources** section below
the unit's own sensors.

### Before any source exists

The section holds a short description of what a source is and an **Add
source** button.

### Add source

1. Press **Add source**. The **Add external source** dialog asks for one
   thing, a **name**: what the device is, so you can tell it from another
   ("Tank probe"). Up to 40 characters. Two sources in use can't share a
   name, whatever the capitals; a revoked source's name is free again.
2. Press **Add and show token**. The dialog is replaced by **Token for**
   *name*, with two values to give the device:
   - **Post readings to**: the address, ending in `/api/readings`. It is
     built from the address your browser is using for the unit, so it is one
     that works from your network. Open the unit by its name or IP address
     first, not through a tunnel the device can't use.
   - **Token**: a string beginning `spsrc_`, sent as
     `Authorization: Bearer <token>`.
3. **Save the token before you close the dialog. It is shown only now.**
   **Copy** appears where the browser allows it; over plain `http://` most
   browsers don't, so select the text and copy it by hand. Closing before the
   token was copied asks once whether you saved it.

If the token is lost, revoke the source and add another: there is no way to
see a token again and none to make a new one for the same source.

### The list

Each source is a row:

| Part of the row | What it says |
|---|---|
| Name | The name you gave it |
| Under the name | What the device says it is and how often it reads ("seedypod-sensors 0.1.0 · every 60 s"), once it has posted |
| **Calibrated:** | The day the device says each probe was last calibrated, if it sends that |
| **Told when the pump runs, at** | The address and port the unit tells it at, if the device asked; and why the last message didn't arrive, when it didn't |
| Quantities | What it provides (pH, EC, water temperature), each with its current value while one is on screen. "No reading taken from it yet" when it has posted and every reading was refused |
| State | **posting** with how long ago, in green; **quiet since** a time, in amber, once its last post is older than its readings stay current; **never posted**; or **revoked** with how long ago |

A reading that comes from a source says so on its sensor tile, higher up the
screen: "from Tank probe".

- **Rename** changes only the name. The device keeps its token and goes on
  posting.
- **Revoke** stops the token. The source's readings stop counting at once,
  the device gets `401` from its next post, and the quantities it provided
  are free for another source. Its history stays, and the row moves to
  **Revoked** at the bottom of the section. A revoked token can't be brought
  back.

## Post readings

```bash
curl http://seedypod.local/api/readings \
  -H 'Authorization: Bearer spsrc_…' \
  -H 'Content-Type: application/json' \
  -d '{
    "source": { "model": "my-probe 1.0", "interval_s": 60 },
    "readings": [
      { "sensor": "ph", "value": 6.12, "unit": "pH",    "ts": "2026-12-17T10:00:00Z" },
      { "sensor": "ec", "value": 1.42, "unit": "mS/cm", "ts": "2026-12-17T10:00:00Z" }
    ],
    "calibrated": { "ph": "2026-12-15T09:00:00Z" }
  }'
```

```json
{ "current": 2, "history": 0, "refused": [] }
```

`current` counts the readings that became a sensor's reading now, `history`
those stored as history only, and `refused` lists the ones not taken, each
with its place in `readings` (from 0) and the reason. One bad reading never
refuses the batch.

| Field | |
|---|---|
| `sensor` | `ph`, `ec` or `water_temp`. Anything else is refused. |
| `value`, `unit` | pH in `pH`; EC in `mS/cm` or `µS/cm`; water temperature in `°C` or `°F`. The unit stores pH, mS/cm and °C and converts the others, °F to two decimals. A pH outside 0 to 14 or a negative EC is refused. |
| `ts` | When it was read: ISO 8601 with an offset (`Z` or `+01:00`). Required. |
| `source.model` | Optional. What the device is; shown in the list. |
| `source.interval_s` | Optional. How often the device reads, in seconds. Default 60. |
| `source.boost_port` | Optional. The port the device takes `POST /api/boost` on, 1 to 65535: [it is then told when the pump runs](#be-told-when-the-pump-runs). |
| `calibrated` | Optional. When each probe was last calibrated, by sensor. |

Limits: 1,000 readings or 1 MB per request. A reading more than 5 minutes
ahead of the unit's clock is refused, once a time server has set that clock;
until then the answer is `503`. Older readings are taken as history, so
a device can catch up after an outage, back to 90 days. Sending a batch twice
adds nothing.

| Status | Meaning |
|---|---|
| `200` | Taken. Check `refused`. |
| `400` | The body isn't JSON or isn't a batch. |
| `401` | No token, an unknown one, or a revoked source. |
| `413` | Over 1,000 readings or 1 MB. Send fewer per request. |
| `503` | Send the batch again later; anything the unit took of it is stored once. The unit's clock isn't set yet (after a power cut, until it reaches a time server) and it has just started or some readings are ahead of it, or its card refused the history. |

The token goes in clear over plain HTTP, like the rest of the unit's API on
your network. The endpoint takes only the source's token:
the API key under **Settings → API access** isn't needed and doesn't work
here.

## Fresh readings, and who owns a quantity

- **A reading counts while it's fresh:** for three of the source's intervals
  (3 minutes at the default 60 s), at most 15 minutes. After that the sensor
  leaves the screen and Autopilot stops seeing it, so a device that died can't
  leave a stale pH standing. Its history stays, and the sensor comes back with
  the source's next post. After the unit restarts, too, a source's sensors
  wait for its next post.
- **One source per quantity.** The unit's own probe wins: while one is fitted,
  a posted reading of that quantity is refused. Between sources, the first to
  post a quantity owns it, and the same quantity from another source is
  refused with the owner's name. Revoking the owner frees the quantity for
  the next source that posts it.
- **Calibration stays on the device.** The unit doesn't offer **Calibrate**
  for a source's probe and refuses the API call for it. Calibrate it the way
  the device says, and send the date in `calibrated` so it shows here.
- **Nothing on the pump's safety path reads a source.** The pump's guards use
  the unit's own sensors.

## See them against the light and the pump

Once a source has posted pH or EC, **Sensors** shows **Water quality over
time**: each as a line over the range picked at the top of the screen (6h, 24h
or 7d), with the hours the light was on shaded behind it, fainter while it was
dimmed, and each pump run marked along the bottom. pH climbs through the lit
day and steps when the pump runs; the shading shows which is which.

The same chart is at the bottom of **Water**, under **Water quality**, with
that page's ranges (24h, 7d or 30d), so a watering can be read against what
it did to the water. It isn't there until a source has posted pH or EC.

At the top of **Water**, the tank's chart has a lane for pH under its time
axis while a pH reading is current: the line over the same hours as the
level above it, so a top-up or a pump run lines up with what it did to the
pH, over a band for the target of 5.5 to 6.5. The words beside it give the pH
now and turn amber when it is above or below that. The lane's scale is fixed
at 4 to 8; a reading further out sits on its edge. On
every page, the sidebar has a line for each of pH and EC with an arrow for
which way it has gone over the last hour: rising, falling, or steady when it
moved less than 0.05 pH or 0.025 mS/cm. The arrow appears once there are 15
minutes of readings.

**A top-off isn't a trend.** When plain water goes in, EC falls in a step.
The unit recognises a fall of 8 % (at least 0.1 mS/cm) from the readings just
before it, and while the tank mixes the pH and EC lines say "Top-off
detected, settling" in place of the arrow. Water says so above the chart,
with the EC before and after. Once the readings have held steady for 10
minutes (45 at most), the arrow comes back, measured from there and never
across the step. The top-off goes into the tank log by itself, marked
**detected** ([Feeding](FEEDING.md#top-offs-the-unit-sees-by-itself)).

The shading is what the unit saw the light and pump do, not what the schedule
said. So:

- **The light's times start when the unit started recording them** (the
  update that added this chart). Before that the chart is unshaded and says
  from when the light is on record: an unshaded stretch there doesn't mean
  the light was off.
- **A gap in the shading is a gap in what the unit knows.** While the unit was
  restarting or its hardware daemon was offline, nothing is shaded.
- **Pump runs from before then** are read from the pump's current, to the
  minute, back to 90 days.

## Read the light's and pump's times

A device that draws its own charts can ask the unit for the same times, with
the token it posts with:

```bash
curl 'http://seedypod.local/api/events?from=2026-12-17T20:00:00Z&to=2026-12-18T20:00:00Z&kinds=light,pump' \
  -H 'Authorization: Bearer spsrc_…'
```

```json
{
  "from": "2026-12-17T20:00:00.000Z",
  "to": "2026-12-18T20:00:00.000Z",
  "kinds": ["light", "pump"],
  "events": [
    { "kind": "light", "start": "2026-12-18T14:00:00.000Z", "end": "2026-12-18T19:40:00.000Z", "level": 0.8 },
    { "kind": "pump", "start": "2026-12-18T15:00:00.000Z", "end": "2026-12-18T15:05:00.000Z" },
    { "kind": "light", "start": "2026-12-18T19:40:00.000Z", "end": null, "level": 1 }
  ],
  "truncated": false
}
```

| Field | |
|---|---|
| `from`, `to` | Required. RFC 3339 with an offset (`Z` or `+01:00`), `from` before `to`, at most 400 days apart. |
| `kinds` | Optional, comma-separated: `light`, `pump`, `top-up`. Left out or empty, every kind. A kind the unit doesn't have returns nothing and is left out of `kinds` in the answer. |
| `events[].start`, `end` | The event's own times, not clipped to the window. `end` is `null` while it is still going. |
| `events[].level` | The light's brightness, 0 to 1. A brightness change ends one event and starts the next. |
| `events[].label` | On a `top-up`: `detected` when the EC readings showed it, `logged` when someone entered it in the tank log. |
| `truncated` | `true` when there were more than 2,000 events and the oldest were dropped. |

Every event that overlaps the window is returned, ordered by `start`. A
`top-up` is a top-off from the tank log and has no length: its `end` is its
`start`. Ignore kinds you don't know: `dose` is reserved. Over 2,000 events
(about 7 weeks of a light that ramps at sunrise and sunset), the unit first
joins each on-period's brightness steps into one event at its mean level, and
only drops the oldest if that is still too many.

| Status | |
|---|---|
| `200` | The events. An empty list is an answer: nothing was on, or nothing is on record yet. |
| `400` | `from` or `to` is missing or not a time with an offset, `from` isn't before `to`, or the window is over 400 days. |
| `401` | No token, an unknown one, or a revoked source. |
| `503` | The unit has just started and its clock isn't set yet. Ask again later. |

The answer is the same record the unit's own chart uses, with the same limits:
no light events from before the unit began recording them, and an event ends
where the unit stopped watching. Ask when a chart needs it, not on a timer:
nothing is pushed.

## Be told when the pump runs

A watering changes the tank within seconds, and a device that reads once a
minute sees little of it. A device can ask the unit to say when the pump
runs, and read faster for that long. This is the one request the unit makes
to a device ([ADR 0035](adr/0035-pump-run-hints.md)).

**To ask**, send `source.boost_port` in every readings batch: the port your
device listens on.

```json
{ "source": { "interval_s": 60, "boost_port": 80 }, "readings": [] }
```

The unit remembers the port and the address the batch came from. A batch
without the field stops it, so a device that no longer listens isn't told for
longer than one interval.

**What arrives**, at that address and port:

```http
POST /api/boost
Content-Type: application/json

{ "reason": "pump", "for_s": 900 }
```

`for_s` is how many seconds from now to keep reading fast, from 0 to 3600. A
later message replaces an earlier one.

| When | `for_s` |
|---|---|
| The pump turns on | The run's length plus 600 (ten minutes for the tank to mix). 900 when the unit doesn't know the run's length. |
| The run ends, however it ended | 600 |

Answer with any `2xx`. The unit waits 3 seconds, tries once more a second
later, and then gives up until the next message: nothing on the unit depends
on it. Treat it as a hint and no more: there is no token on it, so anything on
your network could send one. The unit only tells an address on your own
network, and never follows a redirect.

Keep posting `source.interval_s` as the pace you read at normally, not the
fast one: it sets how long a reading counts.

## Connect the sensorpod box

[seedypod/sensorpod](https://github.com/seedypod/sensorpod) is a standalone pH
and EC box. It keeps its own history and page, posts its readings here, and
asks here for the light's and pump's times to shade its own charts. Both use
the one token.

1. On the unit: **Sensors** → **External sources** → **Add source**, name it
   (for example "Water sensors box") and save the token.
2. On the box, add two blocks to `/etc/sensorsd/config.toml`. The file
   belongs to root, so edit it with `sudo`:

   ```toml
   [[publishers]]
   kind = "seedypod"
   name = "seedypod"
   url = "http://seedypod.local:3000"
   token = "spsrc_…"

   [[events]]
   name = "seedypod"
   url = "http://seedypod.local:3000"
   token = "spsrc_…"
   kinds = ["light", "pump"]
   ```

   `url` is the unit's base address: the box adds `/api/readings` and
   `/api/events` itself. Port 3000 always answers; on a unit whose installer
   set up the port 80 forward, `http://seedypod.local` works too.
3. Check the file and restart the box's service:

   ```bash
   sudo systemctl stop sensorsd
   sudo -u sensorsd /usr/local/bin/sensorsd --check
   sudo systemctl start sensorsd
   ```

Within a reading interval (60 s by default) the source's row on the unit
turns to **posting**, and pH and EC appear as sensors. On the box,
`http://<box>/api/health` lists the publisher with its state and what it has
delivered, and the event source with its last answer.

Things particular to the box:

- It sends everything it has stored, oldest first, so its history from before
  it was connected arrives too (back to the 90 days the unit takes).
- It sends only readings it stands by. While a probe is being calibrated, and
  for five minutes after, its readings are held back, so the sensor can go
  quiet on the unit for that long.
- Its probes are calibrated on the box's own page, and the dates show here.
- A box whose version reads faster during a watering asks to be told when the
  pump runs by itself. Its row here then says where it is told.
- It stores conductivity in mS/cm, as the unit does.

The box's own documentation has the rest:
[Connecting to seedypod](https://github.com/seedypod/sensorpod/blob/dev/docs/seedypod.md),
the same steps from the box's side with what it shows and its own
troubleshooting; [Using the page](https://github.com/seedypod/sensorpod/blob/dev/docs/using-the-page.md),
with calibration; its
[configuration](https://github.com/seedypod/sensorpod/blob/dev/docs/configuration.md)
and its [API](https://github.com/seedypod/sensorpod/blob/dev/docs/api.md).

## Troubleshooting

**The source says "never posted".** Nothing has reached the unit with that
token.

- Post once by hand with the `curl` under [Post readings](#post-readings),
  from the device or a machine beside it. The status tells you which case
  below you are in.
- No answer at all: the device can't reach the unit. Try the unit's IP
  address in place of `seedypod.local`; not every device resolves `.local`
  names. Try port 3000 if the address has none.
- Check the address ends where the device expects. The dialog shows the full
  `…/api/readings`; the sensors box wants the base address without it.

**`401`.** No token, a token the unit doesn't know, or a revoked source.

- The header must be exactly `Authorization: Bearer spsrc_…`, the whole
  token, with no quotes or line break in it.
- A token belongs to the unit that made it. On another unit, or one set up
  afresh, add the source again.
- The API key from **Settings** → **API access** is a different thing and
  isn't taken here.
- If the source shows under **Revoked**, add a new one and give the device
  the new token.

**`200`, but the sensor doesn't appear.** Read `refused` in the answer: each
entry names the reading (its place in `readings`, from 0) and why.

- "the unit has its own … probe, which wins": a probe of that quantity is
  fitted to the unit. Remove it under Sensors if the source should provide
  it.
- "ph comes from "Tank probe": one source per quantity": that source posted
  the quantity first and owns it. Revoke it to hand the quantity over.
- A unit or sensor that "isn't taken": send `ph` in `pH`, `ec` in `mS/cm` or
  `µS/cm`, `water_temp` in `°C` or `°F`.
- "more than 5 minutes ahead of the unit's clock": the device's clock is
  wrong, or the unit's is. Both should be set from a time server.
- Nothing refused, and `history` counts the readings while `current` is 0:
  their `ts` is too old to be the current reading. Check the device's clock
  and that it sends the time of each reading, with an offset.

**`503`.** The unit can't take the batch now; send it again later. It has
just started, or its clock hasn't been set since a power cut and some
readings are ahead of it, or its card refused the write.

**The source turns "quiet", or the sensor comes and goes.** A reading counts
for three of the device's intervals. A device that posts less often than it
says in `source.interval_s` drops out between posts: send the real interval.
Posts lost on the way have the same effect; a device that sends again what
wasn't delivered, as the sensors box does, fills the history in afterwards.

**The chart isn't shaded.** The light's times are on record only from the
update that added the chart, and the chart says from when. Pump runs are
marked back to 90 days.

**`GET /api/events` answers `401` or times out.** It takes the same token as
posting. Nothing depends on the answer but the shading: the sensors box
draws its charts unshaded when the unit doesn't answer in time, and asks
again for the next one.

## What doesn't show them yet

- **Home Assistant.** The hardware daemon publishes the unit's own sensors to
  Home Assistant, and it never sees a source's readings. If the probe is
  already in Home Assistant, it has it from there.
- **Apple Home.** HomeKit carries air temperature, humidity and the tank only.

## For developers

`GET /api/external-sources`, `POST /api/external-sources {name}` (the only
response with the token), `PATCH /api/external-sources/{id} {name}`,
`DELETE /api/external-sources/{id}` (revoke), `POST /api/readings` and
`GET /api/events`, all in `/api/openapi.json`. There is no MCP tool for
making or revoking a source: like adding a probe, it's a person's decision.
See [ADR 0033](adr/0033-external-readings.md), for events
[ADR 0034](adr/0034-events.md), and for the message a device gets when the
pump runs [ADR 0035](adr/0035-pump-run-hints.md).
