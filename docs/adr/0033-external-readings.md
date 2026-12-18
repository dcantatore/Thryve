---
type: "Decision record"
title: "ADR 0033: Readings from external sources"
description: "Any device can post pH, EC and water-temperature readings to core over a token-authenticated REST endpoint; core merges them into the unit's sensors and drops them when they go stale. Supersedes ADR 0025."
status: "draft"
generated: {"by": "claude/opus-5.5", "at": "2026-12-17T22:30:00+00:00"}
sources: [{"resource": "./0025-accessory-sensor-nodes.md", "title": "ADR 0025: Accessory sensor nodes (superseded)"}, {"resource": "./0018-runtime-sensor-inventory.md", "title": "ADR 0018: Runtime sensor inventory"}, {"resource": "./0019-pluggable-capture-analysis.md", "title": "ADR 0019: Pluggable capture analysis (the off-device ingest precedent)"}, {"resource": "./0012-deployment-and-trust.md", "title": "ADR 0012: Deployment and trust model"}, {"resource": "https://github.com/seedypod/sensors", "title": "seedypod/sensors: the standalone pH and EC box"}]
---

# ADR 0033: Readings from external sources

**Status:** Proposed
**Date:** 2026-12-17

## Context

The Gardyn's Pi Zero is soldered to its carrier, so probes can't be wired to it
without soldering next to the water (ADR 0025). ADR 0025 answered that with a
second `hald` that speaks the HAL contract to the unit's broker, which core
merges behind `HalClient`. None of it was built.

The pH and EC box is now its own product, [seedypod/sensors](https://github.com/seedypod/sensors),
useful with or without seedypod. It shouldn't have to speak core's HAL
contract, and core shouldn't care what kind of device the readings come from:
that box, an ESPHome sensor, a Home Assistant automation or `curl`.

Core already takes data from off-device sources the same way:
`POST /api/analyses/results` (ADR 0019) authenticates with its own bearer
token, ahead of the API-key guard.

## Decision

**Readings from outside come in over one REST endpoint, from registered
sources, and join the unit's sensors as if a probe had reported them.**

### Sources

- A **source** is registered in Settings → Sensors → **External sources**:
  a name, and a token shown once. Core stores only the token's hash. Each source
  has its own token, so one can be revoked alone, and the token identifies the
  source: a device can't post as another.
- The Sensors screen lists each source with its last post, the quantities it
  provides and its calibration dates, if it sends them.

### The endpoint

```http
POST /api/readings
Authorization: Bearer <source token>
Content-Type: application/json

{
  "source": { "model": "seedypod-sensors 0.1", "interval_s": 60 },
  "readings": [
    { "sensor": "ph", "value": 6.12, "unit": "pH",    "ts": "2026-12-17T10:00:00Z" },
    { "sensor": "ec", "value": 1.42, "unit": "mS/cm", "ts": "2026-12-17T10:00:00Z" }
  ],
  "calibrated": { "ph": "2026-12-15T09:00:00Z", "ec": "2026-12-15T09:10:00Z" }
}
```

- **Sensors:** `ph`, `ec` and `water_temp`, the existing `SensorId`s. Other
  quantities are refused until an ADR adds them.
- **Units:** stored in canonical units (pH, mS/cm, °C). Core converts µS/cm and
  °F on the way in and refuses any other unit.
- **Timestamps:** required, with an offset. A reading more than 5 minutes in the
  future is refused (clock skew). Older readings are accepted as history, so a
  device can catch up after an outage, back to the telemetry retention limit.
- **Batches:** up to 1,000 readings or 1 MB per request.
- **`source` and `calibrated`** are optional metadata. `interval_s` tells core
  how often to expect readings.
- **Responses:** `200` with counts of readings taken as current, stored as
  history only, and refused (with the index and reason for each); `400` for a
  malformed body; `401` for a missing or unknown token; `413` over the size
  limit. Refusing one reading never refuses the batch.
- The endpoint is listed in `/api/openapi.json`, so other devices can be built
  against it.

### Merging

- Core wraps the hardware client: `createHal` returns a `HalClient` that adds
  external readings to `snapshot().sensors` and emits them as `sensor` events.
  The recorder, the Home Assistant bridge, HomeKit, Autopilot and the UI see
  them with no further change.
- **One source per quantity** (ADR 0018). The unit's own probe wins. Between
  external sources, the first registered for a quantity owns it; a reading of
  that quantity from another source is refused with the reason.
- **Freshness.** A reading is current while it's younger than three times the
  source's `interval_s` (default 60 s, so 3 minutes), capped at 15 minutes.
  After that the sensor leaves the snapshot and its history keeps the old
  values. A stale pH must not show as current or feed Autopilot (carried over
  from ADR 0025).
- **Calibration stays on the device.** `calibrate()` on an external sensor is
  refused with "calibrate it on the device". The calibration wizard isn't
  offered for it.

### Trust

The LAN trust model of ADR 0012. Tokens travel in clear over plain HTTP, like
the analysis ingest token and Home Assistant's broker password. Nothing on the
pump's safety path reads an external reading: `PumpGuard` and the dry-run
guard use the unit's own sensors.

## Consequences

- **ADR 0025 is superseded.** No `role` or `parent` in the HAL contract, no
  composite of `hald`s, no accessory mode in `install-hal`, and the parent
  doesn't need `--mqtt-lan` for this.
- Any device can feed seedypod pH, EC or water temperature without seedypod
  code on it.
- Losing a source costs its readings and nothing else.
- **Dosing (ADR 0014) is out of scope.** Whether a dosing controller may act on
  an external reading needs its own decision: the device can't be interlocked
  the way a probe on the unit's bus can.

## Implementation notes

Decided while building steps 1 to 3 (2026-12-18):

- **Owning a quantity.** A source owns a quantity from the first reading of it
  that core takes, and keeps it across restarts. Revoking the source frees the
  quantity: the next source to post it owns it. A revoked source's row stays,
  with what it provided.
- **History reaches back 90 days**, as far as telemetry is kept at full
  resolution. An older reading is refused with that reason.
- **Each reading is stored once** per sensor and time, so a batch sent twice
  adds nothing. A backlog goes to the card at once; live readings wait for the
  recorder's flush (ADR 0021).
- **A restart forgets what is current.** Sources and what they own are in the
  database; a source's sensors come back with its next post.
- **While the unit's clock isn't set** (a Pi has no RTC, and waits for NTP
  after a power cut) the endpoint answers `503`, so a device sends the batch
  again. Refusing every reading as
  "in the future" would lose them.
- **Sanity.** A pH outside 0–14 or a negative EC is refused.
- **Home Assistant and HomeKit don't show these readings yet.** `hald`
  publishes the unit's sensors to Home Assistant itself, and core's bridge
  (ADR 0013) has no sensor entities; HomeKit (ADR 0023) carries air
  temperature, humidity and the tank only. The recorder, Autopilot, the care
  advice and the UI read the `HalClient` and need no change.

Decided while building steps 4 and 5 (2026-12-18):

- **A posted quantity is a tile like any other**, marked "from" its source,
  for as long as it is current. It isn't in the unit's device list, so nothing
  offers to calibrate it.
- **Stale means stale for that source.** Home and the sidebar flag a reading
  older than three of `hald`'s 10 s ticks. A source's reading is flagged only
  once it is older than the source's own freshness, by when core has dropped
  it anyway.
- **Closing the token before copying it asks first.** Over plain HTTP the
  browser offers no clipboard, so the token can also be selected and copied
  by hand.

## Implementation order

1. Settings: external sources, token create and revoke, hashed at rest.
2. `POST /api/readings` with validation, unit conversion and per-reading
   refusals; OpenAPI entry; tests.
3. The merging `HalClient`: freshness, one source per quantity, refusing
   calibration; tests with `SimHal`.
4. Sensors screen: the External sources section.
5. Update [Adding a probe](../SENSORS.md) with external sources.
6. A real post from seedypod/sensors, then mark this ADR accepted.

**Authors**: @ng
