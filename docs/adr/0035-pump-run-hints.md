---
type: "Decision record"
title: "ADR 0035: Telling a source when the pump runs"
description: "Core posts a short hint to an external source that asked for it when the pump turns on and when a run ends, so the device can read faster while a watering stirs the tank. It is the one request the unit makes to a device, and it is best-effort, LAN-only and off the pump's path."
status: "draft"
generated: {"by": "claude/fable-5.2", "at": "2026-12-19T06:30:00+00:00"}
sources: [{"resource": "./0033-external-readings.md", "title": "ADR 0033: Readings from external sources (the sources and the batch this extends)"}, {"resource": "./0034-events.md", "title": "ADR 0034: Events for charts (the pull this sits beside)"}, {"resource": "./0032-outbound-notifications.md", "title": "ADR 0032: Outbound notifications (the LAN test for plain http)"}, {"resource": "./0009-pump-safety-guard.md", "title": "ADR 0009: Pump safety guard"}, {"resource": "./0012-deployment-and-trust.md", "title": "ADR 0012: Deployment and trust model"}, {"resource": "https://github.com/seedypod/sensorpod", "title": "seedypod/sensorpod: the standalone pH and EC box, the first consumer"}]
---

# ADR 0035: Telling a source when the pump runs

**Status:** Proposed
**Date:** 2026-12-19

## Context

A watering changes the tank within seconds: the pump stirs it, and the water
that drains back has passed the roots. A source that reads once a minute sees
two or three points of that. The owner asked for the sensors box to read faster
while a watering happens, and for core to tell it: "a post to the sensor: hey,
we're pumping".

Until now the unit never contacted a source. The device posted readings
(ADR 0033) and asked for events (ADR 0034), and core answered. ADR 0034 argues
for that pull: core keeps no delivery state, and a device that was off misses
nothing it can't ask for again.

A pull can't do this job. The device would have to learn that the pump turned
on within a few seconds of it happening, which means polling `GET /api/events`
every few seconds over a Wi-Fi link that drops packets, all day, to catch a
few minutes of pumping. The readings post is no better a carrier: it comes
once an interval, and the interval is what needs to change.

## Decision

Core tells a source that asked. It is a hint: the device may ignore it, and
core never depends on it having arrived.

### Asking

A device asks in its readings batch: `source.boost_port`, an integer from 1 to
65535, says "I read faster when asked at `POST /api/boost` on this port". Core
stores the port and the address that batch's connection came from
(`external_sources.boostPort`, `boostAddress`; migration `0030_source_boost`).

- **Every batch says it again.** A batch without the field clears both, so a
  device that stops asking stops being told within one interval, and a device
  that changed address is told at the new one.
- **The address is the socket's**, never a header's and never one the device
  names. A token holder can only direct the hint at the machine it posted
  from. An IPv4 address the socket reports mapped into IPv6
  (`::ffff:192.168.2.19`) is stored as that IPv4 address. The unit's port 80
  is a kernel redirect to core (`scripts/install`), not a proxy, so the socket
  has the device's address on both ports.
- **A port outside the range refuses the batch** (`400`), like any other
  malformed field of `source`.

### The message

```http
POST http://<address>:<boost_port>/api/boost
Content-Type: application/json

{ "reason": "pump", "for_s": 900 }
```

`for_s` is how long from now to keep reading fast, an integer from 0 to 3600.
A later message with the same `reason` replaces the earlier one.

| When | `for_s` |
|---|---|
| The pump turns on | The run's remaining seconds, rounded up, plus 600 for the tank to mix; at most 3600. 900 when the run's length isn't known. |
| A run ends, for any reason | 600 |

There is no token. The message carries nothing private and asks for nothing
the device must do, and the box's own LAN API has no auth either (ADR 0012).

### Which sources are told

A source is told when it is not revoked, its last batch asked, and its address
passes the test notifications use for plain http (ADR 0032): a private IPv4
range, loopback, or an IPv6 unique-local or link-local address. The test runs
when the message is sent, on the stored address. A redirect is never followed.
So the request can't leave the network, and the invariant that the unit
reaches the internet only for updates and the owner's notifications holds.

### Best-effort, and off the pump's path

The service listens on the event bus (ADR 0015), after the fact, like the
notifier and the recorder. No pump command waits for it, and nothing it does
can refuse or delay one: `PumpGuard` (ADR 0009) doesn't know it exists.

- One request per source, 3 s timeout, one more try a second later. A newer
  message for the same source cancels the older one's second try.
- A failure is logged once when it starts and shown on the source's row; it is
  not an alert. The same failure again says nothing.
- The broker's retained copies are ignored: a pump state that turned on more
  than an hour ago, and a run record that ended more than five minutes ago.
- A running pump reports its state repeatedly. It is told once, and again only
  when the end it implies moves by a minute (a run extended, or one whose
  length isn't known, which is then told once a minute).
- A run's end is taken from the pump's off state or from the run record,
  whichever comes first, and told once.

If the message is lost the device reads at its normal pace and nothing else
changes. If the "ended" message is lost the device stops reading fast when the
`for_s` it was given at the start runs out.

### What it is not

- **Not a general push channel.** One `reason`, `pump`. The light's times and
  the pump's history stay a pull (ADR 0034): they are wanted for a window, on
  demand, and must be complete, which a best-effort push is not.
- **Not a command.** Core doesn't set the device's interval or learn whether
  it changed. The readings that arrive say how fast it read.

## Consequences

- "The unit never contacts the device" now has one exception, and
  [External sources](../EXTERNAL_SOURCES.md) says so.
- A source's row gains a line, "Told when the pump runs, at 192.168.2.19:80",
  and the last failure when there is one.
- Faster readings mean more telemetry rows for the minutes around a watering.
  At one reading every 10 s for 15 minutes that is 90 rows per quantity per
  run, held and written in batches like the rest (ADR 0021).
- A device behind NAT or on another network is never told: its address isn't
  the one the socket saw, or isn't private.

**Authors**: @ng
