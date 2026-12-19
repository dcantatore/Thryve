---
type: "Guide"
title: "Adding a probe"
description: "Fit a pH, EC or water-temperature probe, add it from the Sensors screen, calibrate it, and remove it; or register an external source, a device off the unit that posts those readings to it and can ask it when the light was on and the pump ran."
status: "draft"
generated: {"by": "claude/opus-5.5", "at": "2026-10-31T08:30:00+00:00"}
sources: [{"resource": "/adr/0018-runtime-sensor-inventory.md", "title": "ADR 0018: Runtime sensor inventory"}, {"resource": "/hardware/hal.md", "title": "hald reference"}, {"resource": "/adr/0033-external-readings.md", "title": "ADR 0033: Readings from external sources"}, {"resource": "/adr/0034-events.md", "title": "ADR 0034: Events for charts"}, {"resource": "https://github.com/seedypod/sensors", "title": "seedypod/sensors: the standalone pH and EC box"}]
---

# Adding a probe

seedypod reads Atlas Scientific EZO circuits on the Pi's I²C bus: **pH**,
**conductivity (EC)** and **water temperature (RTD)**. You add them from the app;
there's no config file to edit and nothing to restart.

A probe doesn't have to be wired to the unit. Any device on your network can
send the same three readings instead: see [External sources](#external-sources).

## 1. Wire it

Put the EZO circuit in I²C mode, then connect it to the Pi's 3.3 V, GND, SDA
(GPIO2) and SCL (GPIO3). Each circuit has its own factory address: pH 0x63,
EC 0x64, RTD 0x66. Only re-address one if two parts collide.

## 2. Add it

Open **Sensors** → **Add sensor**, pick the probe type, keep the suggested
address and press **Add**. The daemon talks to the circuit first; if it
doesn't answer, nothing is added and you see why (wrong address, loose wire).
Once added, the probe's reading appears under **Water quality** on the home
screen, in Home Assistant, and in the API. It stays added across restarts.

The Sensors screen also lists the built-in parts, and flags any that didn't
respond at startup.

## 3. Calibrate it

Press **Calibrate** on the probe's card and follow the steps; each one shows
the live reading so you can wait for it to settle.

| Probe | Steps |
|---|---|
| pH | Midpoint in pH 7.00 buffer (required; clears earlier points), then optionally pH 4.00 and pH 10.00 |
| EC | Dry, in air; then in reference solution (1.413 mS/cm unless yours says otherwise) |
| Water temperature | In water of a known temperature (an ice-water bath is 0 °C) |

Enter the value printed on your solution if it differs from the suggestion.
Implausible values are refused before anything reaches the probe. **Advanced →
Clear** wipes the stored calibration.

## 4. Remove it

**Remove** on the probe's card stops its readings and deletes it from Home
Assistant; its history is kept. Built-in sensors can't be removed from the app
(the water-level sensor protects the pump).

## External sources

An external source is a device off the unit that measures pH, EC or water
temperature and posts the readings to it over your network. The unit shows
them as if its own probe had read them: on the Sensors screen, on the home
screen, in the history, to Autopilot rules and in the API.

### When to use one

- **You have a Gardyn.** Its Pi Zero is soldered to the carrier board, so
  wiring a probe to the I²C bus means soldering beside the water. A box of its
  own needs no change to the tower.
- **The probe is already on something else:** an ESPHome sensor, a Home
  Assistant automation, another controller. Anything that can make an HTTP
  request can be a source.
- **You want the reference device.** [seedypod/sensors](https://github.com/seedypod/sensors)
  is a standalone pH and EC box that posts here and also works by itself.

Wire the probe to the unit instead (steps 1 to 4 above) when the Pi's header
is free and you want the unit to calibrate it, publish it to Home Assistant
and keep reading it with the network down.

### Register it

1. Open **Sensors** → **External sources** → **Add source** and name the
   device.
2. The unit shows the address to post to and a **token**. Copy the token into
   the device now: it is shown once and the unit keeps only a hash of it. If
   you lose it, revoke the source and add another.

Each source has its own token, so one device can be cut off without touching
the others, and a device can't post as another.

The list shows each source's state (**posting**, **quiet since** a time once
its last post is older than its readings stay current, **never posted** or
**revoked**), the quantities it provides, its model, and the day it says each
probe was calibrated. A reading that comes from a source says so on its tile:
"from Tank probe".

**Rename** changes only the name; the device keeps its token. **Revoke** stops
the token: the source's readings stop counting at once, the device gets `401`
from its next post, and its history stays. A revoked token can't be brought
back.

### Post readings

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

### Fresh readings, and who owns a quantity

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

### See them against the light and the pump

Once a source has posted pH or EC, **Sensors** shows **Water quality over
time**: each as a line over the range picked at the top of the screen (6h, 24h
or 7d), with the hours the light was on shaded behind it, fainter while it was
dimmed, and each pump run marked along the bottom. pH climbs through the lit
day and steps when the pump runs; the shading shows which is which.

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

### Read the light's and pump's times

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
| `kinds` | Optional, comma-separated: `light`, `pump`. Left out or empty, every kind. A kind the unit doesn't have returns nothing and is left out of `kinds` in the answer. |
| `events[].start`, `end` | The event's own times, not clipped to the window. `end` is `null` while it is still going. |
| `events[].level` | The light's brightness, 0 to 1. A brightness change ends one event and starts the next. |
| `truncated` | `true` when there were more than 2,000 events and the oldest were dropped. |

Every event that overlaps the window is returned, ordered by `start`. Ignore
kinds you don't know: `dose` and `top-up` are reserved. Over 2,000 events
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

### What doesn't show them yet

- **Home Assistant.** The hardware daemon publishes the unit's own sensors to
  Home Assistant, and it never sees a source's readings. If the probe is
  already in Home Assistant, it has it from there.
- **Apple Home.** HomeKit carries air temperature, humidity and the tank only.

## For developers

`GET /api/devices`, `POST /api/devices/sensors {kind, addr}`,
`DELETE /api/devices/sensors/{kind}/{addr}` and
`POST /api/sensors/{id}/calibrate`. Agents can read the inventory
(`list_devices`, `seedypod://devices`) but can't change it. To support a new
probe type, see ADR-0018.

External sources: `GET /api/external-sources`,
`POST /api/external-sources {name}` (the only response with the token),
`PATCH /api/external-sources/{id} {name}`, `DELETE /api/external-sources/{id}`
(revoke), `POST /api/readings` and `GET /api/events`, all in
`/api/openapi.json`. There is no MCP tool for making or revoking one: like
adding a probe, it's a person's decision. See
[ADR 0033](adr/0033-external-readings.md) and, for events,
[ADR 0034](adr/0034-events.md).
