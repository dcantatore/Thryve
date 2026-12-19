---
type: "Guide"
title: "Adding a probe"
description: "Fit a pH, EC or water-temperature probe, add it from the Sensors screen, calibrate it, and remove it; or register an external source, a device off the unit that posts those readings to it and can ask it when the light was on and the pump ran."
status: "draft"
generated: {"by": "claude/opus-5.5", "at": "2026-10-31T08:30:00+00:00"}
sources: [{"resource": "/adr/0018-runtime-sensor-inventory.md", "title": "ADR 0018: Runtime sensor inventory"}, {"resource": "/hardware/hal.md", "title": "hald reference"}, {"resource": "/adr/0033-external-readings.md", "title": "ADR 0033: Readings from external sources"}, {"resource": "/adr/0034-events.md", "title": "ADR 0034: Events for charts"}, {"resource": "https://github.com/seedypod/sensorpod", "title": "seedypod/sensorpod: the standalone pH and EC box"}]
---

# Adding a probe

seedypod reads Atlas Scientific EZO circuits on the Pi's I²C bus: **pH**,
**conductivity (EC)** and **water temperature (RTD)**. You add them from the app;
there's no config file to edit and nothing to restart.

A probe doesn't have to be wired to the unit. Any device on your network can
send the same three readings instead: see [External sources](EXTERNAL_SOURCES.md).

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
temperature and posts the readings to it over your network: the
[sensorpod box](https://github.com/seedypod/sensorpod), an ESPHome
probe, a Home Assistant automation. The unit shows them as if its own probe
had read them.

Register one under **Sensors** → **External sources** → **Add source**: name
the device, then give it the address and the token the unit shows, once. The
sensorpod box's side of that is in its own guide,
[Connecting to seedypod](https://github.com/seedypod/sensorpod/blob/dev/docs/seedypod.md).
[External sources](EXTERNAL_SOURCES.md) has the screen step by step, what a
device sends, how long a reading counts, the chart against the light and the
pump, connecting the sensors box, and troubleshooting.

## For developers

`GET /api/devices`, `POST /api/devices/sensors {kind, addr}`,
`DELETE /api/devices/sensors/{kind}/{addr}` and
`POST /api/sensors/{id}/calibrate`. Agents can read the inventory
(`list_devices`, `seedypod://devices`) but can't change it. To support a new
probe type, see ADR-0018.

The external sources' routes are listed in
[External sources](EXTERNAL_SOURCES.md#for-developers).
