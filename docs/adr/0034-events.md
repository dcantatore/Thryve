---
type: "Decision record"
title: "ADR 0034: Events for charts"
description: "A device that charts readings can ask core when the grow light was on and when the pump ran, over a token-authenticated REST endpoint, and shade those times behind its lines. Core records what the light and pump were seen to do, so the answer is what happened and not what was scheduled."
status: "draft"
generated: {"by": "claude/fable-5", "at": "2026-12-18T21:00:00+00:00"}
sources: [{"resource": "./0033-external-readings.md", "title": "ADR 0033: Readings from external sources (the tokens this reuses)"}, {"resource": "./0021-sd-card-wear-and-recovery.md", "title": "ADR 0021: SD card wear and fast recovery (the write budget)"}, {"resource": "./0020-autopilot-reactive-automations.md", "title": "ADR 0020: Autopilot (who owns the light)"}, {"resource": "./0005-trpc.md", "title": "ADR 0005: tRPC for core's own clients"}, {"resource": "./0012-deployment-and-trust.md", "title": "ADR 0012: Deployment and trust model"}, {"resource": "https://github.com/seedypod/sensorpod", "title": "seedypod/sensorpod: the standalone pH and EC box, the first consumer"}]
---

# ADR 0034: Events for charts

**Status:** Proposed
**Date:** 2026-12-18

## Context

pH climbs while the light is on and steps when the pump runs. A chart of pH or
EC that doesn't show those times leaves the grower guessing which is which.

Two things chart these readings: core's own Sensors screen, and the
[seedypod/sensorpod](https://github.com/seedypod/sensorpod) box, which posts to
core (ADR 0033) and also draws its own charts. The box knows nothing about the
light or the pump. Core does.

Core didn't keep that knowledge. The light's state was held by `hald` as one
current value; core kept only a running total of light hours. The pump left a
sample of its current each minute in telemetry, and scheduled runs left a row
each, with no end. The schedule says what should have happened, which isn't
what did: a manual hold, an Autopilot lease, a refused run and a power cut all
part from it.

## Decision

**Core records when the light and the pump turn on, off or change level, and
serves those times as intervals over one REST endpoint, to any registered
source.** Core's own charts read the same intervals.

### The endpoint

```http
GET /api/events?from=2026-12-17T20:00:00Z&to=2026-12-18T20:00:00Z&kinds=light,pump
Authorization: Bearer <source token>
```

```json
{
  "from": "2026-12-17T20:00:00.000Z",
  "to": "2026-12-18T20:00:00.000Z",
  "kinds": ["light", "pump"],
  "events": [
    { "kind": "light", "start": "2026-12-18T14:00:00.000Z", "end": "2026-12-18T19:40:00.000Z", "level": 0.8 },
    { "kind": "pump",  "start": "2026-12-18T15:00:00.000Z", "end": "2026-12-18T15:05:00.000Z" },
    { "kind": "light", "start": "2026-12-18T19:40:00.000Z", "end": null, "level": 1 }
  ],
  "truncated": false
}
```

- **`from`, `to`:** required, RFC 3339 with an offset or `Z`, `from` before
  `to`, at most 400 days apart.
- **`kinds`:** optional and comma-separated. Left out or empty, it means every
  kind this server has. A kind it doesn't have is not an error: it returns
  nothing and is left out of `kinds` in the reply.
- **An event** is an interval that overlaps [`from`, `to`). `start` and `end`
  are its own bounds, not clipped to the window; the client clips. `end` is
  `null` while it is still going. Times are UTC instants.
- **Kinds:** `light` (the grow light is on) and `pump` (the pump is running).
  `dose` and `top-up` are reserved for later. A client ignores kinds it
  doesn't know. (`top-up` has since been built: see the amendment below.)
- **`level`:** the light's brightness from 0 to 1. A brightness change while
  on ends one event and starts the next. The pump has none. **`label`** is an
  optional short text; core sends none yet.
- **Order:** by `start`, then `kind`. Events of one kind never overlap.
- **`truncated`** is true when there were more than 2,000 events and the
  oldest were dropped. Before dropping any, core merges the light's brightness
  steps (see Limits).
- **Errors** are `{ "error": "…" }`: `400` for a bad window, `401` for a
  missing, unknown or revoked token, `503` while the unit has just started and
  its clock isn't set (ask again later).
- Listed in `/api/openapi.json`.

### Why pull, and why REST

- **Pull, by the consumer, when a chart needs it.** Shading is wanted only
  while someone looks at a chart, for the window on screen. Pushing every light
  and pump change to every source would make core keep delivery state for
  devices that may be off, and a box that missed a push would have a hole it
  couldn't fill. A pull is stateless on core and repeatable.
  [ADR 0035](0035-pump-run-hints.md) adds one push beside it, a hint that the
  pump is running: that one has to be timely and may be lost, and this one
  has to be complete and may be late.
- **Plain REST and JSON, not tRPC or GraphQL.** tRPC is for core's own UI and
  the iOS app (ADR 0005), which share its types. A device is built in whatever
  it is built in, against an OpenAPI document, as `POST /api/readings` and
  `POST /api/analyses/results` already are. One GET with three parameters needs
  no query language.
- **The contract isn't core's alone.** The box serves the same shape from its
  own API to its browser, merged across the systems it asks, so the shape names
  nothing specific to core.

### Auth

The same per-source token an external source posts readings with (ADR 0033),
sent as a bearer token. The route sits ahead of the API-key guard and CORS, as
`POST /api/readings` does: no cookies, no CORS headers, and the API key neither
helps nor is needed. A revoked source reads nothing more. The LAN trust model
of ADR 0012 stands: the token travels in clear over plain HTTP.

A token that can post readings can read when the light and pump ran. That is
less than the unit's API gives anyone on the network without a key.

### What is recorded

A new table, `actuator_events (ts, actuator, level)`, indexed on
`(actuator, ts)`. The Recorder writes a row when `hald` reports that the light
or the pump:

- **turned on or off**: always;
- **changed level by 5 points or more** since its last row;
- **changed by less and stayed there for 5 minutes**: one row, at the time the
  change began. This is what catches the last step of a ramp (96 to 100).

A sunrise that climbs a few points a minute would otherwise write a row a
minute. With the 5-point step, a ramp from 0 to 100 is about 20 rows however
long it takes, and brightness is right to within 5 points at every moment.
A minimum spacing in time was the other choice; it would blur when a manual
change happened, and on and off times are what a chart is read for.

The Recorder only observes HAL events. Nothing here commands the light or the
pump, and nothing on the pump's safety path reads the table.

**Where core stops knowing, the record says so.** A row with no level ends
whatever was on:

- when core stops cleanly, at that moment;
- when `hald` goes offline, at that moment;
- after a power cut or a crash, at the next start: at the time of the last
  telemetry row that reached the card, the last moment core is known to have
  been running.

The light or pump is recorded as on again only when `hald` next reports it on.
So an interval never stretches across a restart, and a chart shows a gap where
nobody was watching. An event still on when the reply is built has
`end: null`.

**Nothing is filled in from the schedule.** A unit has light events from the
day it starts recording them and none before; until then `light` returns no
events. Pump runs from before then are read from the pump's current in
telemetry (`pump_a` at 0.1 A or more, the lowest dry-run cutoff `hald` takes):
good to about a minute, missing any run shorter than a sample, and only for
the 90 days telemetry is kept a row a minute (ADR 0021). A unit with no pump
monitor has none.

### The write budget (ADR 0021)

Rows don't go to the card one by one. They wait in memory with the telemetry
and are written in the same transaction on the same timer (every 5 minutes by
default), so a flush that carries a change dirties three or four more pages
and a flush that carries none costs nothing.

| | Rows a day | Bytes a day (rows) | WAL a day |
|---|---|---|---|
| Light on at one level, off at night; 3 pump runs | 8 | about 0.4 KB | about 0.1 MB |
| Two 45-minute ramps a day (Follow the sun); 3 pump runs | about 46 | about 2 KB | about 0.4 MB |
| Telemetry, for scale | about 11,500 | about 350 KB | 21 MB |

Measured through the real Recorder and store: three hours holding a 45-minute
ramp and a pump run wrote 43 WAL frames (about 180 KB) more than three quiet
hours did. That is about 2% on top of the day's 22 MB.

**Worst case.** A row needs the light to switch, to move 5 points, or to sit
still for 5 minutes after a smaller move. A curve that moved 5 points every
minute all day would write 1,440 rows (about 65 KB); nothing the scheduler
produces does. On and off are never coalesced, so something toggling the light
by hand or over the API writes two rows a toggle.

**A power cut** loses the changes of at most one flush interval, as it does
telemetry. If the light came on in that time, it is recorded when `hald`
reports it after the restart.

### Retention

Kept for good and never thinned. At 46 rows a day the table grows by about
1.4 MB a year with its index, beside telemetry's 27 MB, and a window of 400
days is one indexed range read. Thinning would move on and off times, which
are the whole content. The table is in the database, so it is in every backup
and restore (ADR 0021) with no further step.

### Limits

- **Window:** 400 days; longer is `400`.
- **Events:** 2,000 a reply. A light that ramps twice a day is about 41 events
  a day, so 7 weeks would fill it. Over the cap, core first merges each run of
  light events that follow one another without a break into one event at its
  mean level over time, so a long window keeps every day and night and loses
  only the shape of the ramps. If that is still over 2,000, the oldest are
  dropped and `truncated` is true. A window that fits is never merged.
- **Rows read:** at most 20,000 for an actuator, a page of 30 days at a time.
- **Cost on the unit:** both reads use an index (`actuator_events_actuator_ts`,
  `telemetry_sensor_ts`) and are bounded. Long windows are read in slices (30
  days of recorded rows, 2 days of pump telemetry) with the event loop free
  between them. On a database shaped like a unit's after 400 days (1.6 million
  telemetry rows, 18,400 recorded rows), on a development laptop: 30 days of
  recorded events in about 4 ms, 400 days in about 35 ms, and 30 days read from
  pump telemetry in 13 to 40 ms. Not yet timed on a Pi Zero W.

### Core's own charts

**Sensors → Water quality over time** charts the pH and EC an external source
has posted, with the light's hours shaded behind the lines and the pump's runs
marked along the floor of the plot. It appears only when a source has provided
pH or EC and the unit has no probe of its own for it. It reads the same
intervals through tRPC (`telemetry.events`), which also says when the light's
record begins, so the chart can say "Light times are recorded from …" instead
of leaving an unshaded stretch to read as "off". As the window grows, bands and
gaps too narrow to see are dropped or closed.

## Consequences

- **A schema change and a new write path.** Migration `0029_actuator_events`
  creates one empty table and one index: no existing row is touched, so it is
  as quick on a database with months of telemetry as on a new one.
- A device can explain its charts with what the tower did, without knowing
  anything about the tower.
- The light's history starts the day a unit is updated. Earlier charts have
  pump runs only, and say so.
- The record is of what `hald` reported. A light that failed while `hald`
  reported it on is recorded as on; `light_fault` is the place that shows.
- **Not built:** `label` (which source owned the light: the schedule, a manual
  hold, Autopilot), and the reserved kinds `dose` and `top-up`. Dosing waits
  for ADR 0014's hardware; top-ups could come from the tank log (ADR 0029).

## Amendment 2026-12-19: the `top-up` kind

`top-up` is served ([ADR 0036](0036-top-off-detection.md)). Each `top_off` in
the tank log is an event of one instant: `end` equals `start`, and `label` is
`"detected"` when the EC readings showed it or `"logged"` when a person or an
agent entered it. An instant inside the window is returned though it has no
length to overlap with. `kinds` left out now includes it. `dose` stays
reserved.

## Implementation order

1. `actuator_events`, the store and the Recorder, with the write-budget test.
2. `GET /api/events`, the OpenAPI entry and `telemetry.events`; tests.
3. Sensors → Water quality over time.
4. [Adding a probe](../SENSORS.md) covers the endpoint.
5. seedypod/sensorpod reads it and shades its charts, then mark this ADR
   accepted.

**Authors**: @ng
