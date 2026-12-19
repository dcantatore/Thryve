---
type: "Decision record"
title: "ADR 0036: Recognising a top-off in the EC readings"
description: "A sudden fall in EC is plain water going into the tank, not drift. Core detects it by a fixed rule shared with the sensors box, logs it in the tank log as detected, and holds trends, chores and Autopilot averages of pH and EC until the tank has mixed, then reads them from that point on."
status: "draft"
generated: {"by": "claude/fable-5.2", "at": "2026-12-19T07:30:00+00:00"}
sources: [{"resource": "./0029-care-engine-and-agent-boundary.md", "title": "ADR 0029: Care engine and agent boundary (the tank log and chores)"}, {"resource": "./0020-autopilot-reactive-automations.md", "title": "ADR 0020: Autopilot (windowed averages)"}, {"resource": "./0033-external-readings.md", "title": "ADR 0033: Readings from external sources"}, {"resource": "./0034-events.md", "title": "ADR 0034: Events for charts (the top-up kind)"}, {"resource": "https://github.com/seedypod/core/blob/dev/src/lib/topOff.ts", "title": "src/lib/topOff.ts: the rule"}, {"resource": "https://github.com/seedypod/sensorpod", "title": "seedypod/sensorpod: the box, which judges by the same rule"}]
---

# ADR 0036: Recognising a top-off in the EC readings

**Status:** Proposed
**Date:** 2026-12-19

## Context

The owner added plain water to the tank. In one reading EC went from 3.07 to
2.50 mS/cm and pH from 7.8 to 7.2. The sidebar's arrow said "falling", as if
the tank had drifted there over the hour, and an hour's average taken across
the step described a tank that never existed: neither the one before the water
nor the one after.

A step down in EC of that size has one ordinary cause. Plants take up water
faster than salts, so between top-offs EC creeps up or holds; nutrient added
raises it; only dilution drops it sharply. So the step can be recognised
without anyone logging it, and everything that reads pH and EC over time can
be told where the old tank ends and the new one begins.

## Decision

### The rule

One rule, in `src/lib/topOff.ts`, pure and shared with the sensors box so the
unit and the box call the same things top-offs:

- **Baseline.** The median of up to the 5 EC readings before the newest that
  are at least 90 s and at most 20 minutes older than it. The 90 s gap keeps
  a pour that is under way out of its own baseline; the median keeps one odd
  reading out.
- **A top-off** is a newest reading below the baseline by at least 8 % of it,
  and by at least 0.1 mS/cm.
- **Not a top-off:** a newest reading under 0.05 mS/cm, which is a probe
  lifted out of the water; and a step whose baseline holds a reading from
  before the EC probe's last calibration (the `calibrated.ec` its source
  posted), which is the calibration.
- **Settling.** From the reading that showed it until 10 minutes have passed
  and the readings of the last 10 minutes span less than 2 % of their median,
  or 0.03 mS/cm if that is more. After 45 minutes it is called settled
  whatever the readings do. While it settles the readings after it aren't
  looked at for another top-off, so a pour seen reading by reading is one.

Slow drift never comes near 8 % in 20 minutes, and a pump run moves EC by
about 1 %.

### Where the state lives

The state is the stored readings. `waterTopOff(store, now, window)` scans the
EC telemetry and answers the newest top-off: when, the EC before and after,
and when it settled or `null`. Nothing is kept in memory that a restart could
lose, and every reader gets the same answer. `GET /api/tank/top-off` serves it
for the last hour.

### What a detection does

- **The tank log** gets a `top_off` row with `source: "sensor"`, shown with a
  **detected** mark. Its note carries the readings: "EC 3.07 → 2.50 mS/cm,
  pH 7.8 → 7.2". It is written when the step is seen, and rewritten once with
  the values the tank settled at. No row is added when a top-off or refresh
  is already in the log within 30 minutes of the step, and a person who logs
  one within 30 minutes of a detected row replaces it: one pour, one row.
  A row a person removes stays removed.
- **Chores** (ADR 0029). The detected row counts as a top-off done, so the
  top-off chore gets its usual hour for the level to catch up. The feed chore
  doesn't come due on an EC reading while the tank is still settling.
- **The sidebar and Water.** While the tank settles, the pH and EC lines say
  "Top-off detected, settling" where the trend arrow would be. Afterwards the
  trend is taken from the readings since it settled, and never across the
  step. Water says the same in words above its water quality chart.
- **Autopilot** (ADR 0020). A windowed aggregate of `sensor.ph` or
  `sensor.ec` is unknown while the tank settles, so a rule built on it skips
  with `condition-unknown`. After that the window starts where the tank
  settled until it no longer reaches back across the step. This is in the
  engine, so it covers the `ph_range` and `ec_low` starter rules and any rule
  a person builds on an average, minimum or maximum of either.
- **Events** (ADR 0034). `GET /api/events` now has the `top-up` kind: every
  `top_off` in the tank log as an instant (`end` equals `start`), with
  `label` `"detected"` or `"logged"`.

### What it doesn't do

- It doesn't act. No pump, no dose, no change to a schedule.
- It doesn't raise an alert of its own. A top-off is good news; it shows in
  the log and on the two screens.
- It doesn't read the tank level. The ranger's level steps on a top-off too,
  and Water already marks those; EC is the reading whose trend the step
  corrupts, and a source's box has no level sensor.
- A backtest (ADR 0020) replays recorded signals without this hold. It shows
  what a rule would have done on the averages as they were.

## Consequences

- No migration. `tank_actions.source` is text; `sensor` joins `user` and
  `agent` in the code.
- A top-off of water with nutrient in it that leaves EC where it was isn't
  seen. Neither is one so small it moves EC under 8 %. Both can still be
  logged by hand.
- Something other than water that drops EC by 8 % in a reading would be
  logged as a top-off. The row can be removed, and the hold lasts 45 minutes
  at most.
- The unit and the box each detect by the same rule on their own copies of
  the readings. They can differ by a reading when the box read faster than
  it posted.

**Authors**: @ng
