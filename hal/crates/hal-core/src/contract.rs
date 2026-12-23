//! HAL contract v1. Keep in lock-step with `src/hardware/contract.ts` and
//! `hal/contract/v1.schema.json` (ADR-0007).

use serde::{Deserialize, Serialize};

pub const CONTRACT_VERSION: u8 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SensorId {
    AirTemp,
    Humidity,
    PcbTemp,
    WaterDistance,
    WaterLevelPct,
    PumpV,
    PumpA,
    PumpW,
    Ph,
    Ec,
    WaterTemp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActuatorId {
    Light,
    Pump,
    #[serde(rename = "dose_1")]
    Dose1,
    #[serde(rename = "dose_2")]
    Dose2,
    #[serde(rename = "dose_3")]
    Dose3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    WaterLow,
    PumpFault,
    /// A dosing pump hit its daily cap or lockout (ADR-0014). Separate from
    /// `PumpFault` so acknowledging one never re-arms the other.
    DoseFault,
    OverTemp,
    CameraMissing,
    HalOffline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Quality {
    #[default]
    Good,
    Stale,
    Suspect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Reading {
    /// RFC 3339 timestamp.
    pub ts: String,
    pub value: f64,
    pub unit: String,
    #[serde(default)]
    pub quality: Quality,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActuatorState {
    pub on: bool,
    /// 0–100.
    pub level: f64,
    pub since: String,
    /// Latched fault; cleared only by an explicit acknowledge.
    pub fault: Option<String>,
    /// Remaining seconds on a bounded run, if any.
    pub remaining_s: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActuatorCommand {
    pub on: Option<bool>,
    pub level: Option<f64>,
    /// Bounded run; the HAL clamps to its own max.
    pub duration_s: Option<u64>,
    /// Pump only: this start's soft-start ramp (ms), 0 for none. Unset: hal.toml's
    /// `limits.pump_soft_start_ms`. The HAL clamps it to its own max.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soft_start_ms: Option<u64>,
}

/// Which dry-run guard stops a running pump. Set in hal.toml (`[limits]
/// pump_dry_guard`) and nowhere else: pump safety outranks any setting from the
/// app, so the contract carries it only as a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DryGuard {
    /// The tank level (ultrasonic) only.
    Level,
    /// The pump current (INA219) only.
    Current,
    /// Either one stops the pump.
    #[default]
    Both,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub pump_max_run_s: u64,
    pub pump_max_duty: f64,
    pub water_low_cm: Option<f64>,
    /// The dry-run guard in effect, after hald's fallbacks; absent from an older hald.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_guard: Option<DryGuard>,
    /// The current guard's spin-up grace in effect (ms), and the bounds a
    /// [`PumpGuardCommand`] is clamped into; absent from an older hald.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_grace_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_grace_min_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_grace_max_ms: Option<u64>,
    /// The brown-out guard, as hal.toml sets it and the unit can run it: the
    /// supply cutoff (V), absent when it's off or there is no pump monitor; how
    /// long a sag must last (ms), present from every hald that has the guard;
    /// and whether the Pi's under-voltage flag is read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_brownout_v: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_brownout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_brownout_pi: Option<bool>,
    /// What the app (or hal.toml) asked for, why the unit is running the
    /// effective `pump_dry_guard`, and the bounds a PumpGuardCommand is clamped into.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_guard_asked: Option<DryGuard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_guard_why: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub water_low_min_cm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub water_low_max_cm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_current_a: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_current_min_a: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_current_max_a: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_level_absent_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_level_absent_min_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_level_absent_max_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_last_wet_current_a: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_has_current_monitor: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_samples: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_samples_min: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_samples_max: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_gap_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_gap_min_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_gap_max_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_timeout_min_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_timeout_max_ms: Option<u64>,
}

/// `pump/guard/set`: the app may set the dry-run mode, tank and current
/// cutoffs, spin-up grace, and the no-trusted-reading window. hald clamps each
/// field into hal.toml's bounds, persists it, and republishes `system.limits`.
/// Every field is optional; a payload must name at least one. Unknown fields
/// are still refused.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PumpGuardCommand {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dry_grace_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dry_guard: Option<DryGuard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub water_low_cm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pump_dry_current_a: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dry_level_absent_ms: Option<u64>,
}

impl PumpGuardCommand {
    pub fn is_empty(&self) -> bool {
        self.dry_grace_ms.is_none()
            && self.dry_guard.is_none()
            && self.water_low_cm.is_none()
            && self.pump_dry_current_a.is_none()
            && self.dry_level_absent_ms.is_none()
    }
}

/// `tank/sensor/set`: the app may set how the ranger is sampled. hald clamps
/// each field into hal.toml's bounds, persists it, and republishes `system.limits`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TankSensorCommand {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_samples: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_gap_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance_timeout_ms: Option<u64>,
}

impl TankSensorCommand {
    pub fn is_empty(&self) -> bool {
        self.distance_samples.is_none()
            && self.distance_gap_ms.is_none()
            && self.distance_timeout_ms.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Caps {
    pub sensors: Vec<SensorId>,
    pub actuators: Vec<ActuatorId>,
    pub cameras: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub contract: u8,
    pub unit_id: String,
    pub model: String,
    /// The Raspberry Pi hald runs on, from the device tree ("Raspberry Pi Zero 2 W Rev 1.0");
    /// absent in the simulator and from a hald older than this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board: Option<String>,
    pub hal_version: String,
    pub caps: Caps,
    /// The Gardyn model this unit is set up as; absent from a hald older than this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit_model: Option<UnitModelInfo>,
    pub limits: Limits,
}

/// The Gardyn models a unit can be set up as. A model stands for its cameras
/// and how far each one's stills are turned; `Other` names them itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UnitModel {
    #[serde(rename = "home_1_2")]
    Home12,
    #[serde(rename = "home_3")]
    Home3,
    #[serde(rename = "home_4")]
    Home4,
    #[serde(rename = "studio_1")]
    Studio1,
    #[serde(rename = "studio_2")]
    Studio2,
    #[serde(rename = "other")]
    Other,
}

/// One camera of a unit's setup: its name, and the degrees its stills are
/// turned clockwise (0, 90, 180 or 270).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CameraSetup {
    pub name: String,
    #[serde(default)]
    pub rotate: u16,
}

/// `system.unitModel`: the model the owner chose, the one the hardware looks
/// like, and the cameras in effect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitModelInfo {
    /// None until the owner chooses: the cameras are then hal.toml's.
    pub selected: Option<UnitModel>,
    /// None when hald can't tell.
    pub suggested: Option<UnitModel>,
    /// What the suggestion goes by, for the app to show.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub suggested_why: String,
    pub cameras: Vec<CameraSetup>,
}

/// `unit/model/set`: set the unit up as a model. `cameras` goes with `other`
/// and only with it; every other model brings its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnitModelCommand {
    pub request_id: String,
    pub model: UnitModel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cameras: Option<Vec<CameraSetup>>,
}

/// `unit/model/result`, matched by `requestId`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitModelResult {
    pub request_id: String,
    pub ok: bool,
    pub detail: String,
}

/// Which calibration point a probe should store. Atlas EZO naming: pH uses
/// `mid` (first, required), `low`, `high`; EC uses `dry` then `single` or
/// `low` + `high`; RTD uses `single`. `clear` wipes stored points.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalibrationPoint {
    Mid,
    Low,
    High,
    Dry,
    Single,
    Clear,
}

/// `sensor/<id>/calibrate` payload. `value` is the reference solution in the
/// sensor's reported unit (pH, mS/cm, °C); `dry` and `clear` take none.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct CalibrationCommand {
    pub point: CalibrationPoint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
}

/// `sensor/<id>/calibration` (retained): outcome of the last calibrate command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationResult {
    pub ts: String,
    pub point: CalibrationPoint,
    pub ok: bool,
    /// Points the probe reports as stored after the command, when it says.
    pub points: Option<u8>,
    pub detail: String,
}

/// One step of a probe's calibration procedure, shown by the app's wizard.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationStep {
    pub point: CalibrationPoint,
    pub label: String,
    pub instruction: String,
    /// Reference value to suggest (pH, mS/cm, °C); `None` for `dry`/`clear`.
    pub default_value: Option<f64>,
    /// Steps the wizard may skip (pH low/high after mid).
    pub optional: bool,
}

/// A kind of sensor the daemon can add at runtime: the serialised form of a
/// `SensorKind` implementation, so clients (UI, MCP) need no per-kind code.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceKindInfo {
    pub kind: String,
    pub label: String,
    pub description: String,
    pub ids: Vec<SensorId>,
    /// Bus the device sits on; `i2c` today.
    pub bus: String,
    pub default_addr: Option<u16>,
    pub calibration: Vec<CalibrationStep>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceSource {
    /// From `hal.toml` (stock or explicit `[[sensor]]`); not removable from the app.
    Config,
    /// Added at runtime; persisted in the state-dir overlay.
    User,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceStatus {
    Ready,
    /// Configured but did not probe; `detail` says why.
    Absent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceEntry {
    pub kind: String,
    /// Human name for the part ("pH probe", "Water level (ultrasonic)").
    pub label: String,
    pub addr: Option<u16>,
    pub ids: Vec<SensorId>,
    pub source: DeviceSource,
    pub status: DeviceStatus,
    pub detail: String,
}

/// `devices` (retained): every configured sensor device and what can be added.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInventory {
    pub sensors: Vec<DeviceEntry>,
    pub addable: Vec<DeviceKindInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceOp {
    Add,
    Remove,
}

/// `devices/set`: add or remove a user sensor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCommand {
    pub request_id: String,
    pub op: DeviceOp,
    pub kind: String,
    pub addr: u16,
}

/// `devices/result`: outcome of a `devices/set`, matched by `requestId`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceResult {
    pub request_id: String,
    pub ok: bool,
    pub detail: String,
}

/// Physical button gesture, published on `event/button` as `{"press": "single"}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ButtonPress {
    Single,
    Double,
    Long,
    /// Held for `setup_hold_ms` (10 s): core opens its Wi-Fi setup hotspot.
    Setup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ButtonEvent {
    pub press: ButtonPress,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Alert {
    pub kind: AlertKind,
    pub active: bool,
    pub ts: String,
    #[serde(default)]
    pub detail: String,
}

/// MQTT topic layout under `thryve/<unit-id>/`.
pub mod topics {
    use super::{ActuatorId, AlertKind, SensorId};

    fn snake<T: serde::Serialize>(v: &T) -> String {
        serde_json::to_value(v)
            .ok()
            .and_then(|j| j.as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    pub fn prefix(unit: &str) -> String {
        format!("thryve/{unit}")
    }
    pub fn availability(unit: &str) -> String {
        format!("{}/availability", prefix(unit))
    }
    pub fn system(unit: &str) -> String {
        format!("{}/system", prefix(unit))
    }
    pub fn sensor(unit: &str, id: SensorId) -> String {
        format!("{}/sensor/{}", prefix(unit), snake(&id))
    }
    pub fn actuator_state(unit: &str, id: ActuatorId) -> String {
        format!("{}/actuator/{}/state", prefix(unit), snake(&id))
    }
    pub fn actuator_set(unit: &str, id: ActuatorId) -> String {
        format!("{}/actuator/{}/set", prefix(unit), snake(&id))
    }
    pub fn sensor_calibrate(unit: &str, id: SensorId) -> String {
        format!("{}/sensor/{}/calibrate", prefix(unit), snake(&id))
    }
    pub fn sensor_calibration(unit: &str, id: SensorId) -> String {
        format!("{}/sensor/{}/calibration", prefix(unit), snake(&id))
    }
    pub fn devices(unit: &str) -> String {
        format!("{}/devices", prefix(unit))
    }
    pub fn devices_set(unit: &str) -> String {
        format!("{}/devices/set", prefix(unit))
    }
    pub fn devices_result(unit: &str) -> String {
        format!("{}/devices/result", prefix(unit))
    }
    pub fn button(unit: &str) -> String {
        format!("{}/event/button", prefix(unit))
    }
    pub fn alert(unit: &str, kind: AlertKind) -> String {
        format!("{}/alert/{}", prefix(unit), snake(&kind))
    }
    pub fn alert_ack(unit: &str, kind: AlertKind) -> String {
        format!("{}/alert/{}/ack", prefix(unit), snake(&kind))
    }
    pub fn pump_guard_set(unit: &str) -> String {
        format!("{}/pump/guard/set", prefix(unit))
    }
    pub fn tank_sensor_set(unit: &str) -> String {
        format!("{}/tank/sensor/set", prefix(unit))
    }
    pub fn unit_model_set(unit: &str) -> String {
        format!("{}/unit/model/set", prefix(unit))
    }
    pub fn unit_model_result(unit: &str) -> String {
        format!("{}/unit/model/result", prefix(unit))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_serialize_as_snake_case_matching_the_ts_contract() {
        assert_eq!(
            serde_json::to_string(&SensorId::WaterDistance).unwrap(),
            "\"water_distance\""
        );
        assert_eq!(serde_json::to_string(&ActuatorId::Dose1).unwrap(), "\"dose_1\"");
        assert_eq!(
            serde_json::to_string(&AlertKind::PumpFault).unwrap(),
            "\"pump_fault\""
        );
        assert_eq!(
            serde_json::to_string(&AlertKind::DoseFault).unwrap(),
            "\"dose_fault\""
        );
    }

    #[test]
    fn button_event_matches_adr_0007() {
        let e = ButtonEvent {
            press: ButtonPress::Double,
        };
        assert_eq!(serde_json::to_string(&e).unwrap(), r#"{"press":"double"}"#);
        assert_eq!(topics::button("u1"), "thryve/u1/event/button");
    }

    #[test]
    fn topics_match_the_ts_helpers() {
        assert_eq!(topics::sensor("u1", SensorId::Ph), "thryve/u1/sensor/ph");
        assert_eq!(
            topics::actuator_set("u1", ActuatorId::Pump),
            "thryve/u1/actuator/pump/set"
        );
        assert_eq!(
            topics::alert_ack("u1", AlertKind::WaterLow),
            "thryve/u1/alert/water_low/ack"
        );
        assert_eq!(
            topics::sensor_calibrate("u1", SensorId::Ph),
            "thryve/u1/sensor/ph/calibrate"
        );
        assert_eq!(
            topics::sensor_calibration("u1", SensorId::Ec),
            "thryve/u1/sensor/ec/calibration"
        );
        assert_eq!(topics::pump_guard_set("u1"), "thryve/u1/pump/guard/set");
        assert_eq!(topics::tank_sensor_set("u1"), "thryve/u1/tank/sensor/set");
    }

    #[test]
    fn the_pump_guard_command_accepts_mode_and_cutoffs_and_refuses_unknown_fields() {
        let c: PumpGuardCommand = serde_json::from_str(r#"{"dryGraceMs":1500}"#).unwrap();
        assert_eq!(c.dry_grace_ms, Some(1500));
        let full: PumpGuardCommand = serde_json::from_str(
            r#"{"dryGraceMs":1500,"dryGuard":"current","waterLowCm":16,"pumpDryCurrentA":0.33,"dryLevelAbsentMs":30000}"#,
        )
        .unwrap();
        assert_eq!(full.dry_guard, Some(DryGuard::Current));
        assert_eq!(full.pump_dry_current_a, Some(0.33));
        for bad in [
            r#"{"dryGraceMs":1500,"mode":"level"}"#,
            r#"{"dryGuard":"none"}"#,
            r#"{"dryGraceMs":-1}"#,
        ] {
            assert!(serde_json::from_str::<PumpGuardCommand>(bad).is_err(), "{bad}");
        }
        assert_eq!(
            serde_json::to_value(DryGuard::Both).unwrap(),
            serde_json::json!("both")
        );
        assert_eq!(DryGuard::default(), DryGuard::Both);
    }

    #[test]
    fn actuator_state_uses_camel_case_like_the_ts_side() {
        let s = ActuatorState {
            on: true,
            level: 30.0,
            since: "t".into(),
            fault: None,
            remaining_s: Some(5),
        };
        let j = serde_json::to_string(&s).unwrap();
        assert!(j.contains("\"remainingS\":5"), "{j}");
    }
}

#[cfg(test)]
mod fixture_tests {
    use super::*;

    fn fixture(name: &str) -> String {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contract/fixtures/");
        std::fs::read_to_string(format!("{p}{name}.json")).expect("fixture exists")
    }

    #[test]
    fn fixtures_parse_on_the_rust_side() {
        let s: SystemInfo = serde_json::from_str(&fixture("system")).unwrap();
        assert_eq!(s.limits.pump_max_duty, 100.0);
        assert_eq!(
            (
                s.limits.pump_brownout_v,
                s.limits.pump_brownout_ms,
                s.limits.pump_brownout_pi
            ),
            (Some(10.8), Some(300), Some(true))
        );
        assert_eq!(s.limits.pump_dry_guard, Some(DryGuard::Both));
        assert_eq!(
            (
                s.limits.pump_dry_grace_ms,
                s.limits.pump_dry_grace_min_ms,
                s.limits.pump_dry_grace_max_ms
            ),
            (Some(1200), Some(300), Some(5000))
        );
        let back = serde_json::to_value(&s).unwrap();
        let golden: serde_json::Value = serde_json::from_str(&fixture("system")).unwrap();
        for k in [
            "pumpDryGuard",
            "pumpDryGraceMs",
            "pumpDryGraceMinMs",
            "pumpDryGraceMaxMs",
            "pumpBrownoutV",
            "pumpBrownoutMs",
            "pumpBrownoutPi",
        ] {
            assert_eq!(back["limits"][k], golden["limits"][k], "{k} round-trips");
        }
        assert_eq!(s.board.as_deref(), Some("Raspberry Pi Zero 2 W Rev 1.0"));
        let old: SystemInfo = serde_json::from_str(&fixture("system_without_board")).unwrap();
        assert_eq!(old.board, None);
        assert_eq!(old.limits.pump_dry_guard, None);
        let old_json = serde_json::to_string(&old).unwrap();
        assert_eq!(old.limits.pump_brownout_ms, None);
        assert!(
            !old_json.contains("board")
                && !old_json.contains("pumpDry")
                && !old_json.contains("pumpBrownout")
        );
        let pg: PumpGuardCommand = serde_json::from_str(&fixture("pump_guard_command")).unwrap();
        assert_eq!(pg.dry_grace_ms, Some(1200));
        assert_eq!(
            serde_json::to_value(&pg).unwrap(),
            serde_json::from_str::<serde_json::Value>(&fixture("pump_guard_command")).unwrap()
        );
        let a: ActuatorState = serde_json::from_str(&fixture("actuator_state")).unwrap();
        assert_eq!(a.remaining_s, Some(19));
        let r: Reading = serde_json::from_str(&fixture("reading")).unwrap();
        assert_eq!(r.unit, "cm");
        let al: Alert = serde_json::from_str(&fixture("alert")).unwrap();
        assert_eq!(al.kind, AlertKind::PumpFault);
        let dl: Alert = serde_json::from_str(&fixture("alert_dose_fault")).unwrap();
        assert_eq!(dl.kind, AlertKind::DoseFault);
        let c: ActuatorCommand = serde_json::from_str(&fixture("command")).unwrap();
        assert_eq!(c.duration_s, Some(300));
        let cc: CalibrationCommand = serde_json::from_str(&fixture("calibration_command")).unwrap();
        assert_eq!(cc.point, CalibrationPoint::Mid);
        assert_eq!(cc.value, Some(7.0));
        let inv: DeviceInventory = serde_json::from_str(&fixture("device_inventory")).unwrap();
        assert_eq!(inv.sensors[1].source, DeviceSource::User);
        assert_eq!(inv.sensors[2].status, DeviceStatus::Absent);
        assert_eq!(inv.addable[0].default_addr, Some(0x63));
        assert!(inv.addable[0].calibration[1].optional);
        let dc: DeviceCommand = serde_json::from_str(&fixture("device_command")).unwrap();
        assert_eq!(dc.op, DeviceOp::Add);
        let be: ButtonEvent = serde_json::from_str(&fixture("button_event")).unwrap();
        assert_eq!(be.press, ButtonPress::Setup);
        let dr: DeviceResult = serde_json::from_str(&fixture("device_result")).unwrap();
        assert!(!dr.ok);
        let cr: CalibrationResult = serde_json::from_str(&fixture("calibration_result")).unwrap();
        assert!(cr.ok);
        assert_eq!(cr.points, Some(1));
    }

    #[test]
    fn the_unit_model_fixtures_parse_and_round_trip() {
        let golden = |name: &str| serde_json::from_str::<serde_json::Value>(&fixture(name)).unwrap();
        let s: SystemInfo = serde_json::from_str(&fixture("system")).unwrap();
        let unit = s.unit_model.clone().expect("the model block");
        assert_eq!(
            (unit.selected, unit.suggested),
            (Some(UnitModel::Home3), Some(UnitModel::Home3))
        );
        assert_eq!(
            unit.cameras,
            ["upper", "lower"].map(|name| CameraSetup {
                name: name.into(),
                rotate: 0
            })
        );
        assert_eq!(
            serde_json::to_value(&s).unwrap()["unitModel"],
            golden("system")["unitModel"]
        );

        // Before the owner has chosen: nothing selected, the suggestion and today's cameras.
        let unchosen: SystemInfo = serde_json::from_str(&fixture("system_unit_unchosen")).unwrap();
        let unit = unchosen.unit_model.clone().expect("the model block");
        assert_eq!((unit.selected, unit.suggested), (None, Some(UnitModel::Studio2)));
        assert_eq!(unit.cameras[0].rotate, 90);
        assert_eq!(
            serde_json::to_value(&unchosen).unwrap()["unitModel"],
            golden("system_unit_unchosen")["unitModel"]
        );

        // An older hald has no such block, and none is written for it.
        let old: SystemInfo = serde_json::from_str(&fixture("system_without_board")).unwrap();
        assert_eq!(old.unit_model, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("unitModel"));

        let cmd: UnitModelCommand = serde_json::from_str(&fixture("unit_model_command")).unwrap();
        assert_eq!(cmd.model, UnitModel::Other);
        assert_eq!(cmd.cameras.as_deref().map(<[_]>::len), Some(1));
        assert_eq!(serde_json::to_value(&cmd).unwrap(), golden("unit_model_command"));
        let res: UnitModelResult = serde_json::from_str(&fixture("unit_model_result")).unwrap();
        assert!(!res.ok);
        assert_eq!(serde_json::to_value(&res).unwrap(), golden("unit_model_result"));
    }

    #[test]
    fn every_unit_model_has_the_name_the_app_sends() {
        for (model, name) in [
            (UnitModel::Home12, "home_1_2"),
            (UnitModel::Home3, "home_3"),
            (UnitModel::Home4, "home_4"),
            (UnitModel::Studio1, "studio_1"),
            (UnitModel::Studio2, "studio_2"),
            (UnitModel::Other, "other"),
        ] {
            assert_eq!(serde_json::to_value(model).unwrap(), name);
            assert_eq!(serde_json::from_value::<UnitModel>(name.into()).unwrap(), model);
        }
        assert!(serde_json::from_str::<UnitModelCommand>(r#"{"requestId":"r","model":"home_9"}"#).is_err());
        assert!(
            serde_json::from_str::<UnitModelCommand>(r#"{"requestId":"r","model":"home_3","pods":30}"#)
                .is_err()
        );
    }
}
