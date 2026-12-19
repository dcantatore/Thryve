# Docs update log

## 2026-12-19

- **Update**: [External sources](EXTERNAL_SOURCES.md#connect-the-sensorpod-box), [Adding a probe](SENSORS.md#external-sources) and [Feeding](FEEDING.md#with-seedypod) point at sensorpod's own guides (connecting to seedypod, using the page) and its demo, now that it has documentation of its own.
- **Update**: the pH and EC box is now sensorpod, at [seedypod/sensorpod](https://github.com/seedypod/sensorpod): [External sources](EXTERNAL_SOURCES.md#connect-the-sensorpod-box), [Adding a probe](SENSORS.md#external-sources) and ADRs 0025, 0033, 0034, 0035 and 0036 follow the new name and address.
- **Update**: [HAL](hardware/hal.md#configuration-haltoml) says which distances the tank's percentage goes by: the app's comes from **Settings → Tank** (core works it out from `water_distance`), and hal.toml's `[tank]` only shapes the `water_level_pct` hald publishes for Home Assistant. [Maintenance](MAINTENANCE.md#routine-care) says the same of the dashboard's tank level.
- **Update**: [External sources](EXTERNAL_SOURCES.md#see-them-against-the-light-and-the-pump): the tank's chart on Water has a pH lane under its time axis, over the target's band, while a pH reading is current.
- **Creation**: [ADR 0036](adr/0036-top-off-detection.md), recognising a top-off in the EC readings: a fall of 8 % (at least 0.1 mS/cm) from the median of the readings before it is logged in the tank log as detected; trends, the feed chore and Autopilot averages of pH and EC wait until the tank has mixed and then count from there. [ADR 0034](adr/0034-events.md#amendment-2026-12-19-the-top-up-kind) is amended: `GET /api/events` serves `top-up`.
- **Update**: [Feeding](FEEDING.md#top-offs-the-unit-sees-by-itself) covers detected top-offs in the tank log; [Autopilot](AUTOPILOT.md#starter-rules) says pH and EC rules wait through one; [External sources](EXTERNAL_SOURCES.md#see-them-against-the-light-and-the-pump) covers "Top-off detected, settling" on the sidebar and Water, and the `top-up` event kind.
- **Creation**: [ADR 0035](adr/0035-pump-run-hints.md), telling a source when the pump runs: a device that sends `source.boost_port` in its readings batch gets `POST /api/boost {reason, for_s}` at the address the batch came from when the pump turns on and when a run ends, so it can read faster. Best-effort, LAN-only and off the pump's path. [ADR 0033](adr/0033-external-readings.md#trust) and [ADR 0034](adr/0034-events.md#why-pull-and-why-rest) point to the exception.
- **Update**: [External sources](EXTERNAL_SOURCES.md#be-told-when-the-pump-runs) covers how a device asks, what arrives and the row's new line; "the unit never contacts the device" now names the exception.
- **Update**: [External sources](EXTERNAL_SOURCES.md#see-them-against-the-light-and-the-pump): the water quality chart is on Water too, and the sidebar gives pH and EC a line each with a trend arrow.
- **Creation**: [External sources](EXTERNAL_SOURCES.md), a guide of its own, moved out of Adding a probe and extended: how it works end to end, the Sensors screen's list and dialogs step by step, connecting the seedypod sensors box, and troubleshooting by status and symptom.
- **Update**: [Adding a probe](SENSORS.md#external-sources) keeps a summary and points there.

## 2026-12-18

- **Creation**: [ADR 0034](adr/0034-events.md), events for charts: `GET /api/events` answers when the light was on and the pump ran, to a source's token; core records what the light and pump were seen to do (`actuator_events`), and Sensors charts a source's pH and EC with those times shaded. [ADR 0021](adr/0021-sd-card-wear-and-recovery.md#amendment-2026-12-18-the-lights-and-pumps-changes) has the new writer's budget.
- **Update**: [Adding a probe](SENSORS.md#see-them-against-the-light-and-the-pump) covers the Water quality over time chart and the `GET /api/events` request, answer, limits and status codes.
- **Update**: [Adding a probe](SENSORS.md#external-sources) covers external sources ([ADR 0033](adr/0033-external-readings.md)): when to use one, registering it under **Sensors → External sources**, the `POST /api/readings` request and response, units and limits, freshness and who owns a quantity, calibration staying on the device, and that Home Assistant and Apple Home don't show these readings yet.
- **Update**: [ADR 0033](adr/0033-external-readings.md) records what review decided: a `503` always means "send the batch again" (clock not set by a time server, or the card refused history), a source is read again once its body is in, converted values are rounded, and a probe on the unit keeps the unit's staleness limit. [Adding a probe](SENSORS.md#external-sources) has the new `503` meaning.

## 2026-12-17

- **Creation**: [ADR 0033](adr/0033-external-readings.md), readings from external sources (proposed): any device posts pH, EC and water temperature to `POST /api/readings` with its own token; core merges them into the unit's sensors, the unit's own probe wins, and readings leave the snapshot once stale; calibration stays on the device.
- **Update**: [ADR 0025](adr/0025-accessory-sensor-nodes.md) is superseded by ADR 0033; the probe box is now [seedypod/sensors](https://github.com/seedypod/sensors).

## 2026-11-22

- **Update**: [ADR 0032](adr/0032-outbound-notifications.md) and [Notifications](NOTIFICATIONS.md): each notification leads with one emoji for what happened; JSON webhooks get it in a new `emoji` field and keep `title` plain.

## 2026-11-20

- **Update**: [ADR 0032](adr/0032-outbound-notifications.md) and [Notifications](NOTIFICATIONS.md) add a Lights group (off by default): on, off, dimmed or brightened once the light holds for 3 minutes, with who changed it.
- **Creation**: [ADR 0032](adr/0032-outbound-notifications.md), outbound notifications: ntfy with a random topic and QR, or a webhook (JSON, Discord, Slack, optional HMAC signature); opt-in event groups; https off the LAN; the webhook URL never returned. Guide: [Notifications](NOTIFICATIONS.md). Updated [Privacy](PRIVACY.md) and [Autopilot](AUTOPILOT.md).

## 2026-11-09

- **Creation**: [ADR 0029](adr/0029-care-engine-and-agent-boundary.md), care engine and agent boundary (proposed): deterministic chores and setup warnings in core, gated on reading quality, citing `knowledge/`; the agent reads, explains, logs tank actions and drafts rules over MCP, but never arms a rule or drives the pump or a doser.
- **Update**: User-facing addresses drop `:3000` now that a Pi install forwards port 80 to core: [Installation](INSTALLATION.md) (and when `:3000` is still the address), [Maintenance](MAINTENANCE.md) and [Capture analysis](ANALYSIS.md).
- **Update**: Replaced "hasn't run on a real Gardyn" warnings with what the bring-up verified and what it didn't (pump, water level against water, button, the USB hub) in the README, [handoff](HANDOFF.md), [hald reference](hardware/hal.md#verification-status), [hardware map](hardware/pin-map.md), [Maintenance](MAINTENANCE.md), [Debugging](DEBUGGING.md) and [Installation](INSTALLATION.md#how-long-it-takes); added a status update to [ADR 0023](adr/0023-homekit.md). The README shows the web UI.
- **Creation**: [Feeding and water quality](FEEDING.md): Gardyn's feeding routine, other nutrients (MaxiGro, MaxiBloom, Veg+Bloom), pH and EC targets, and feeding to a probe reading. Evidence is in `knowledge/nutrients/`.

## 2026-11-08

- **Update**: [Maintenance → Updates](MAINTENANCE.md#updates) covers **Settings → Updates**: channel, check, update, live progress and the rollback result.
- **Creation**: [ADR 0026](adr/0026-web-update.md), one-click update: a root helper core runs with fixed arguments, checked prebuilt releases, a swap that keeps the previous version, and rollback on a failed health check. The one exception to core's no-internet rule. [Maintenance](MAINTENANCE.md#updates), [Installation](INSTALLATION.md) and [Deployment](DEPLOYMENT.md) cover it.

## 2026-11-06

- **Update**: Recorded the first bring-up on a real unit in the [handoff](HANDOFF.md), with the open USB hub fault and next steps.
- **Update**: Added a marker check for telling the cameras apart to [Maintenance](MAINTENANCE.md#check-which-camera-is-which), and recorded the camera ports and USB routing confirmed on a real unit in the [hardware map](hardware/pin-map.md).
- **Update**: [ADR 0021](adr/0021-sd-card-wear-and-recovery.md) phase 4 built as amended: seedypod OS, the official Raspberry Pi OS Lite customised in a chroot by the installers themselves. [Installation](INSTALLATION.md) makes it the recommended path, and [Deployment](DEPLOYMENT.md) and [Maintenance](MAINTENANCE.md) cover it.
- **Update**: [ADR 0021](adr/0021-sd-card-wear-and-recovery.md) covers the Database view under **Settings → SD card**: what's writing to the card, table by table, from a read-only scan on a worker thread. [Maintenance](MAINTENANCE.md) and [Debugging](DEBUGGING.md) point to it.
- **Update**: [Installation](INSTALLATION.md) covers the SSH login logo, how to turn it off and how to remove it.

## 2026-11-05

- **Creation**: [ADR 0025](adr/0025-accessory-sensor-nodes.md), accessory sensor nodes (proposed): a sensors-only `hald` outside the unit, merged into its parent by core. First use is an external pH probe.
- **Update**: ADR 0025 covers buses: an accessory can use USB as well as I²C, and doesn't have to be a Pi.

## 2026-11-02

- **Creation**: [ADR 0024](adr/0024-pod-planner.md), the pod planner: a Gardyn-sourced plant catalog, zone-aware layout, staggered sowing and saved plans.

## 2026-11-01

- **Update**: [ADR 0017](adr/0017-ios-client.md): core now advertises `_seedypod._tcp` over Bonjour; [Installation](INSTALLATION.md) covers the TXT keys and `SEEDYPOD_MDNS=0`.
- **Creation**: [ADR 0023](adr/0023-homekit.md), HomeKit: the accessory mapping, the per-unit identity (porting sleepypod ADR 0020), the ciao advertiser and HomeKit in backups. [Maintenance](MAINTENANCE.md) and [Privacy](PRIVACY.md) cover the backup and the local-only pairing.

## 2026-10-31

- **Update**: ADR 0021 phases 1–3 accepted and built: SD card wear settings and the flash-writes meter, off-card backups with `backup_stale`, and one-step restore with undo. [Maintenance](MAINTENANCE.md) has the new card-replacement steps; [Installation](INSTALLATION.md), [Debugging](DEBUGGING.md), [Privacy](PRIVACY.md) and the [simulated bring-up](hardware/sim-bringup.md) checklist cover the rest.
- **Creation**: [Handoff](HANDOFF.md) for the repository transfer.
- **Creation**: ADRs 0010–0016 for the Store, MCP/MHS, deployment and trust, the HA bridge, dosing safety, the event bus and the shared design language. Added Home Assistant Lovelace and automation examples.
- **Update**: Documented CI secrets and variables in [Deployment](DEPLOYMENT.md).
- **Creation**: Converted `docs/` to an OKF v0.2 bundle: frontmatter on every ADR and guide, bundle index and this log. Added the [WebSocket amendment](adr/0005-trpc.md) to ADR 0005.
- **Creation**: ADRs 0001–0007 and 0009, the hardware pin map, installation/deployment/debugging/privacy guides, testing overview and the implementation plan.
