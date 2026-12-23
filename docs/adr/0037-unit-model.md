---
type: "Decision record"
title: "ADR 0037: A selectable Gardyn model"
description: "A unit is set up as one Gardyn model, picked in the app: Home 1.0/2.0, Home 3.0, Home 4.0, Studio 1.0, Studio 2.0, or Other with its values entered by hand. hald keeps the model and applies its cameras and their rotation; core applies its pods, the tower's columns and the tank. hald suggests a model from the hardware, and nothing is applied until the owner accepts. An existing unit changes nothing until then."
status: "draft"
sources: [{"resource": "./0004-two-tier-hal-core.md", "title": "ADR 0004: Two tiers — hardware daemon and core"}, {"resource": "./0007-hal-contract.md", "title": "ADR 0007: HAL contract"}, {"resource": "./0018-runtime-sensor-inventory.md", "title": "ADR 0018: Runtime sensor inventory"}, {"resource": "./0023-homekit.md", "title": "ADR 0023: HomeKit bridge and per-unit identity"}, {"resource": "./0024-pod-planner.md", "title": "ADR 0024: Pod planner and Gardyn plant catalog"}, {"resource": "../hardware/hal.md", "title": "hald reference"}]
---

# ADR 0037: A selectable Gardyn model

**Status:** Proposed
**Date:** 2026-12-23

## Context

seedypod is set up for a Gardyn Home 3.0. Anything else is fixed by hand, one
setting or file at a time. A Studio 2.0 differs in six ways, and before this
change each had its own fix or none:

| What | As shipped | The fix until now |
|---|---|---|
| Cameras | two | a one-camera `[[camera]]` block in `hal.toml`, over SSH |
| Camera rotation | none | `rotate = 90` in that block |
| Pods and layout | 30 on three columns | none |
| Tank capacity | 19 L | Settings → Tank |
| Tank distances | a Home's | Settings → Tank |
| Which pods a camera sees | 1–15 and 16–30 | none |

The only Home-or-Studio choice in the app was inside the planner (ADR 0024),
which lays out a plan and sets nothing on the unit.

The models share more than they differ in. The stock firmware has one hardware
profile each for the Home 3.0, Home 4.0, Studio 1.0 and Studio 2.0 (`hw_gh30`,
`hw_gh40`, `hw_gm10`, `hw_gm20`), and they use the same pins, I²C addresses and
limits. A Studio 2.0 confirmed that against `pin-map.md`. So a model is a
small thing: cameras, pods, tank.

Two facts shape where it can live. Core runs without root and can't write
`hal.toml`, and hald decides which cameras exist when it starts, before core
is up and whether or not core is there at all.

## Decision

### One model per unit, picked in the app

**Settings → Unit → Gardyn model**, and the Welcome screen's *Set up a new
garden*, offer a list: Home 1.0 / 2.0, Home 3.0, Home 4.0, Studio 1.0,
Studio 2.0, and Other. A model sets:

| | Home | Studio | Kept by |
|---|---|---|---|
| Cameras | upper and lower | upper | hald |
| Stills rotated | 0° | 90° | hald |
| Pods | 30 on three columns | 16 on two | core |
| Tank | 19 L, 5 cm full, 20 cm empty | 15 L, 5 cm full, 22.8 cm empty | core |
| Pods each camera sees | 1–15, 16–30 | 1–16 | core |

Other opens those as options instead: how many cameras and each one's rotation,
the pod count and columns, and the tank's capacity and distances. A callout
under the list links an issue form for a Gardyn that isn't listed.

A model sets no pin, address or limit.

Home 4.0 and Studio 1.0 are listed as *unverified*: their values are Gardyn's
published figures, and nobody has run seedypod on one. The Studio's full-tank
distance has not been measured either and stays at a Home's 5 cm; its empty
distance, 22.8 cm, was read on a Studio 2.0.

### hald owns the model

The model is hald's, like the sensors added from the app (ADR 0018):

- `unit/model/set` carries `{requestId, model}`, and `cameras` with `other`.
  hald validates it, writes `<state_dir>/unit.json`, swaps its cameras as it
  runs, publishes `system`, then answers on `unit/model/result`.
- `system.unitModel` reports the model chosen, the model suggested with what it
  goes by, and the cameras in effect. `caps.cameras` follows.
- The model decides which cameras exist and how far each is rotated. Every other
  camera setting stays `hal.toml`'s.

Core owning the model was the alternative. hald would still have had to save
the camera list, because it needs it at boot, so the model's name would have
lived in one process and its cameras in the other. Keeping both in hald means
they can't disagree, the cameras are right before core starts, and hald run
without the app can still be given a model over MQTT.

Core keeps its own half in its database: the pods are the pod table, and
`settings.unitLayout` holds the tower's columns and the cameras the pods are
shared between. `unit.setModel` does both halves in order: check that no pod
which would go holds anything, ask hald, then resize the pods and write the
layout and tank. If hald's cameras later change by another route, core's
layout follows what hald reports.

### A suggestion, never a guess

hald suggests a model from what it can see: an AM2320 air sensor is a Home
1.0 / 2.0; one camera on the Pi's own USB port with no hub is a Studio;
a DHT20 with cameras behind the hub is a Home 3.0. Nothing tells a Home 3.0
from a 4.0 or a Studio 1.0 from a 2.0, so the model this project has run on is
suggested and the screen says to check. With no camera on the bus nothing is
suggested.

The list opens on the suggestion, marked as such. Nothing is applied until the
owner presses the button.

### What must not happen

- **An existing unit doesn't change on upgrade.** With no model picked, the
  cameras are `hal.toml`'s, the pods and tank are as they were, and each camera
  sees the pods it did. This holds for a hald older than the model too: core
  reads no model and offers none.
- **A smaller tower never deletes a plant.** Picking a model with fewer pods is
  refused while a pod that would go holds a plant, a status other than empty,
  or a note, or while a seedling in the nursery waits on one: its target, or
  the pod whose harvest it moves after. The message names the pods.
- **A calibrated tank isn't overwritten unasked.** The picker offers to set the
  tank to the model's values, and leaves that off when the tank's settings
  match no model's, which means someone set them.
- **A refusal changes nothing.** hald refuses a model while a camera it would
  rebuild is taking a still, and core then leaves its half alone.
- **The choice survives a power cut.** hald syncs `unit.json` to the card before
  it answers, since the file is written once and not again.
- **Pod boxes follow the layout.** Boxes the owner placed, and the ones the
  pods' dot codes measured, are kept while the pods each camera sees stay the
  same, and dropped when they change. A Home's cameras and a Studio's start on
  default boxes measured on that model's stills. A camera that sees anything
  else has no defaults measured: its pods start on an even grid for the owner
  to place.

### What follows the model

The capture loop already follows `caps.cameras`. HomeKit builds its
accessories once (ADR 0023), so core publishes the bridge again when a model
changes the cameras; pairings stay. Core's Home Assistant bridge announces a
camera the unit gains and withdraws one it gives up as the model changes. The Grow page, the
Cameras page, Analysis and alerts read the layout, so a Studio shows two towers
of eight and one camera over pods 1–16.

## Consequences

- The contract (ADR 0007) gains `UnitModel`, `CameraSetup`, `UnitModelInfo`,
  `UnitModelCommand` and `UnitModelResult`, the two topics, and the optional
  `system.unitModel`. Fixtures: `system.json`, `system_unit_unchosen.json`,
  `unit_model_command.json`, `unit_model_result.json`.
- `device_settings` gains the nullable `unitLayout` column. Pods are seeded only
  on a card that has none, so a 16-pod tower stays 16 across restarts.
- A new model is one row in hald's table (`config::unit_cameras`) and one in
  core's (`src/unit/models.ts`), plus its name in the contract.
- A unit set up as a Studio that is then downgraded to a hald without the model
  falls back to `hal.toml`'s cameras, which are two unless the file says
  otherwise. Core's 16 pods and tank stay.
- Slots stay capped at 30 across the API, so Other can't describe a tower
  larger than a Home.

## Open

- The Studio's full-tank distance.
- The Studio's pod boxes are measured on one Studio 2.0 with nothing planted. A
  Studio 1.0's camera is a different part and may frame the tower differently.
- Whether the Home 4.0 and Studio 1.0 need anything of their own. The published
  differences (seals, lamp wattage, camera resolution) touch nothing a model
  sets here.
