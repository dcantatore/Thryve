# Architecture decision records

Format follows [sleepypod/core](https://sleepypod.github.io/) (`# ADR NNNN: Title`, Status/Date, Context, Decision, Consequences, amendments appended) with OKF frontmatter on top. `status: stable` = Accepted, `draft` = Proposed.

- [0001 New repository and naming](0001-new-repository.md)
- [0002 License](0002-license.md)
- [0003 Core application stack](0003-core-stack.md)
- [0004 Two tiers — hardware daemon and core](0004-two-tier-hal-core.md)
- [0005 tRPC as the primary control plane](0005-trpc.md)
- [0006 Rust for the hardware daemon](0006-rust-for-the-hal.md)
- [0007 HAL contract v1](0007-hal-contract.md)
- 0008 Target controller per topology — *after Phase 1*
- [0009 Pump safety guard and latched faults](0009-pump-safety-guard.md) — amended 2026-11-14 (full duty by default, brown-out and current guards, guard settings in hal.toml only)
- [0010 Drizzle ORM + SQLite behind a Store interface](0010-drizzle-sqlite-store.md)
- [0011 MCP tool design and MHS alignment](0011-mcp-and-mhs.md)
- [0012 Deployment and trust model](0012-deployment-and-trust.md)
- [0013 Core-level MQTT bridge for Home Assistant](0013-ha-bridge.md)
- [0014 Auto-dosing safety](0014-auto-dosing-safety.md) — proposed
- [0015 Event bus and mutation broadcast](0015-event-bus.md)
- [0016 Shared design language with sleepypod](0016-shared-design-language.md)
- [0017 iOS client — reuse sleepypod's transport, not its app](0017-ios-client.md) — proposed
- [0018 Runtime sensor inventory](0018-runtime-sensor-inventory.md)
- [0019 Pluggable capture analysis](0019-pluggable-capture-analysis.md) — amended 2026-11-14: suggested labels and label provenance
- [0020 Autopilot — reactive automations](0020-autopilot-reactive-automations.md)
- [0021 SD card wear and fast recovery](0021-sd-card-wear-and-recovery.md) — phases 1–3 accepted, phase 4 (SD image) built as amended
- [0022 Harvest outlook from the camera, with optional plant profiles](0022-harvest-outlook.md)
- [0023 HomeKit bridge and per-unit identity](0023-homekit.md)
- [0024 Pod planner and Gardyn plant catalog](0024-pod-planner.md)
- [0025 Accessory sensor nodes](0025-accessory-sensor-nodes.md) — superseded by 0033
- [0026 One-click update from the web UI](0026-web-update.md)
- [0027 Cameras in HomeKit and Home Assistant](0027-camera-exposure.md)
- [0028 Camera capture format for image analysis](0028-camera-capture-format.md) — proposed
- [0029 Care engine and agent boundary](0029-care-engine-and-agent-boundary.md) — proposed
- [0030 Grow protocols](0030-grow-protocols.md) — proposed
- [0031 Shared pod codes](0031-shared-pod-codes.md)
- [0032 Outbound notifications](0032-outbound-notifications.md)
- [0033 Readings from external sources](0033-external-readings.md) — proposed
- [0034 Events for charts](0034-events.md) — proposed
- [0035 Telling a source when the pump runs](0035-pump-run-hints.md) — proposed
- [0036 Recognising a top-off in the EC readings](0036-top-off-detection.md) — proposed
