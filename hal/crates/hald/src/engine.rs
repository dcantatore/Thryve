//! The engine: one synchronous owner of the registry and the guards. Every
//! input — MQTT command, HA mirror topic, button, HTTP camera result — is an
//! [`Inbound`]; every effect on the outside world is an [`Outbound`] publish.
//! The engine is clock-injected ([`Now`]) so the whole daemon behaviour is
//! unit-tested against `hal-sim` with virtual time.
//!
//! Invariant (AGENTS.md, ADR-0009): the pump driver's `set_level` is called
//! only from [`Engine::apply_pump`], which only acts on a `PumpGuard`
//! decision. Dosing pumps likewise only through their `DoseGuard`.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use hal_core::derived::DistanceTune;
use hal_core::device::{now_epoch_s, rfc3339_from_epoch};
use hal_core::registry::Registry;
use hal_core::safety::{
    describe_brownout, is_dry_run, resolve_dry_guard, Decision, DoseGuard, DoseLimits, Env, PumpGuard,
    PumpLimits, DRY_RUN, TANK_SAFE_MARGIN_CM,
};
use hal_core::{
    topics, ActuatorCommand, ActuatorId, ActuatorState, Alert, AlertKind, BinarySensor, ButtonEvent,
    ButtonPress, CalibrationCommand, CalibrationResult, DeviceCommand, DeviceEntry, DeviceInventory,
    DeviceOp, DeviceResult, DeviceSource, DeviceStatus, DryGuard, PumpGuardCommand, Quality, Reading,
    SensorId, SystemInfo, TankSensorCommand, UnitModelCommand, UnitModelInfo, UnitModelResult,
};
use serde::Serialize;
use tracing::{error, info, warn};

use crate::config::{CameraEntry, SensorEntry, I2C_ADDR_RANGE};
use crate::devices::CameraFactory;
use crate::fade::LightFader;
use crate::http::{CameraHealth, SharedCamera, SharedCameras};
use crate::kinds::SensorFactory;
use crate::overlay::Overlay;
use crate::state::{Persisted, StateFile};
use crate::unit::{Choice, ChoiceFile};

/// One MQTT publish (or one JSON line in `--stdout` mode).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outbound {
    pub topic: String,
    pub payload: String,
    pub retain: bool,
}

impl Outbound {
    pub fn retained(topic: impl Into<String>, payload: impl Into<String>) -> Self {
        Self {
            topic: topic.into(),
            payload: payload.into(),
            retain: true,
        }
    }
    pub fn json<T: Serialize>(topic: impl Into<String>, v: &T, retain: bool) -> Self {
        Self {
            topic: topic.into(),
            payload: serde_json::to_string(v).unwrap_or_else(|_| "null".into()),
            retain,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Inbound {
    ActuatorSet(ActuatorId, ActuatorCommand),
    AlertAck(AlertKind),
    /// Store a calibration point on a probe (EZO); the result is published retained.
    Calibrate(SensorId, CalibrationCommand),
    /// Add or remove a sensor at runtime (`devices/set`).
    Devices(DeviceCommand),
    /// The app asks for dry-run guard settings (`pump/guard/set`).
    PumpGuard(PumpGuardCommand),
    /// The app asks for ranger sampling settings (`tank/sensor/set`).
    TankSensor(TankSensorCommand),
    /// The app sets the unit up as a Gardyn model (`unit/model/set`).
    UnitModel(UnitModelCommand),
    Button(ButtonPress),
    /// Outcome of a camera capture (from the HTTP server) → `camera_missing`.
    CameraResult {
        name: String,
        ok: bool,
        detail: String,
    },
    /// The broker (re)connected: republish every retained topic.
    Resync,
    Shutdown,
}

/// Injected clock: monotonic for deadlines, wall for timestamps and ledgers.
#[derive(Debug, Clone, Copy)]
pub struct Now {
    pub instant: Instant,
    pub epoch_s: u64,
    /// What `advance` added short of a whole second, so steps of 100 ms still add up.
    pub frac: Duration,
}

impl Now {
    pub fn real() -> Self {
        Self {
            instant: Instant::now(),
            epoch_s: now_epoch_s(),
            frac: Duration::ZERO,
        }
    }
    pub fn advance(&mut self, d: Duration) {
        self.instant += d;
        let total = self.frac + d;
        self.epoch_s += total.as_secs();
        self.frac = Duration::from_nanos(u64::from(total.subsec_nanos()));
    }
    pub fn ts(&self) -> String {
        rfc3339_from_epoch(self.epoch_s)
    }
}

/// What `GET /state` returns.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub unit_id: String,
    pub ts: String,
    pub sensors: BTreeMap<String, Reading>,
    pub actuators: BTreeMap<String, ActuatorState>,
    pub alerts: BTreeMap<String, Alert>,
    pub light_hours_total: f64,
    /// Current capabilities, for HTTP `/system` (they change when sensors are added).
    #[serde(skip)]
    pub system: Option<SystemInfo>,
}

pub type SharedSnapshot = Arc<RwLock<Snapshot>>;

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub telemetry_interval: Duration,
    /// How long a full swing of the light takes; zero for no fade.
    pub light_fade: Duration,
    pub pump: PumpLimits,
    pub dosing: DoseLimits,
    /// Bounded run requested by a double press.
    pub button_pump_run_s: u64,
    /// `Some(prefix)` publishes HA discovery.
    pub ha_prefix: Option<String>,
    /// The bounds (ms) a grace from the app is clamped into: hal.toml's
    /// `pump_dry_grace_min_ms` and `pump_dry_grace_max_ms`.
    pub dry_grace_bounds: (u64, u64),
    /// Where the Pi's under-voltage flag is read for the brown-out guard
    /// (`config::PI_THROTTLED`); `None` doesn't read it (`--sim`, or
    /// `pump_brownout_pi = false`).
    pub pi_throttled: Option<std::path::PathBuf>,
    /// Live bounds and ranger sampling the app may change.
    pub app_tune: AppTune,
}

/// Bounds and live sampling knobs from hal.toml, shared with the ranger.
#[derive(Debug, Clone)]
pub struct AppTune {
    pub water_low_bounds_cm: (f64, f64),
    pub dry_current_bounds_a: (f64, f64),
    pub dry_level_absent_bounds_ms: (u64, u64),
    pub distance_samples_bounds: (u64, u64),
    pub distance_gap_bounds_ms: (u64, u64),
    pub distance_timeout_bounds_ms: (u64, u64),
    pub distance_samples: u64,
    pub distance_gap_ms: u64,
    pub distance_timeout_ms: u64,
    pub distance: Option<std::sync::Arc<DistanceTune>>,
}

impl Default for AppTune {
    fn default() -> Self {
        Self {
            water_low_bounds_cm: (5.0, 20.0),
            dry_current_bounds_a: (0.1, 3.2),
            dry_level_absent_bounds_ms: (3_000, 60_000),
            distance_samples_bounds: (3, 15),
            distance_gap_bounds_ms: (30, 250),
            distance_timeout_bounds_ms: (30, 250),
            distance_samples: 5,
            distance_gap_ms: 60,
            distance_timeout_ms: 60,
            distance: None,
        }
    }
}

impl AppTune {
    pub fn from_hal(cfg: &crate::config::Config, distance: std::sync::Arc<DistanceTune>) -> Self {
        let empty = cfg.tank.empty_cm;
        let lo = cfg.limits.water_low_min_cm;
        let hi = cfg.limits.water_low_max_cm.unwrap_or(empty).min(empty).max(lo);
        let (s, g, to) = distance.values();
        Self {
            water_low_bounds_cm: (lo, hi),
            dry_current_bounds_a: (
                cfg.limits.pump_dry_current_min_a,
                cfg.limits.pump_dry_current_max_a,
            ),
            dry_level_absent_bounds_ms: (
                cfg.limits.pump_dry_level_absent_min_ms,
                cfg.limits.pump_dry_level_absent_max_ms,
            ),
            distance_samples_bounds: (
                cfg.limits.distance_samples_min as u64,
                cfg.limits.distance_samples_max as u64,
            ),
            distance_gap_bounds_ms: (cfg.limits.distance_gap_min_ms, cfg.limits.distance_gap_max_ms),
            distance_timeout_bounds_ms: (
                cfg.limits.distance_timeout_min_ms,
                cfg.limits.distance_timeout_max_ms,
            ),
            distance_samples: s,
            distance_gap_ms: g,
            distance_timeout_ms: to,
            distance: Some(distance),
        }
    }
}

/// A grace from the app, held to hal.toml's bounds.
fn clamp_grace(ms: u64, (min, max): (u64, u64)) -> u64 {
    ms.clamp(min, max.max(min))
}

fn clamp_f64(v: f64, (min, max): (f64, f64)) -> f64 {
    v.clamp(min, max.max(min))
}

fn fill_published_limits(
    limits: &mut hal_core::Limits,
    cfg: &EngineConfig,
    asked: DryGuard,
    why: &str,
    last_wet: Option<f64>,
    has_current_monitor: bool,
) {
    limits.pump_dry_guard = Some(cfg.pump.dry_guard);
    limits.pump_dry_guard_asked = Some(asked);
    limits.pump_dry_guard_why = Some(why.to_string());
    limits.pump_dry_grace_ms = Some(cfg.pump.dry_grace_ms);
    limits.pump_dry_grace_min_ms = Some(cfg.dry_grace_bounds.0);
    limits.pump_dry_grace_max_ms = Some(cfg.dry_grace_bounds.1);
    limits.water_low_cm = cfg.pump.water_low_cm;
    limits.water_low_min_cm = Some(cfg.app_tune.water_low_bounds_cm.0);
    limits.water_low_max_cm = Some(cfg.app_tune.water_low_bounds_cm.1);
    limits.pump_dry_current_a = cfg.pump.dry_current_a;
    limits.pump_dry_current_min_a = Some(cfg.app_tune.dry_current_bounds_a.0);
    limits.pump_dry_current_max_a = Some(cfg.app_tune.dry_current_bounds_a.1);
    limits.pump_dry_level_absent_ms = Some(cfg.pump.dry_level_absent_ms);
    limits.pump_dry_level_absent_min_ms = Some(cfg.app_tune.dry_level_absent_bounds_ms.0);
    limits.pump_dry_level_absent_max_ms = Some(cfg.app_tune.dry_level_absent_bounds_ms.1);
    limits.pump_last_wet_current_a = last_wet;
    limits.pump_has_current_monitor = Some(has_current_monitor);
    limits.distance_samples = Some(cfg.app_tune.distance_samples);
    limits.distance_samples_min = Some(cfg.app_tune.distance_samples_bounds.0);
    limits.distance_samples_max = Some(cfg.app_tune.distance_samples_bounds.1);
    limits.distance_gap_ms = Some(cfg.app_tune.distance_gap_ms);
    limits.distance_gap_min_ms = Some(cfg.app_tune.distance_gap_bounds_ms.0);
    limits.distance_gap_max_ms = Some(cfg.app_tune.distance_gap_bounds_ms.1);
    limits.distance_timeout_ms = Some(cfg.app_tune.distance_timeout_ms);
    limits.distance_timeout_min_ms = Some(cfg.app_tune.distance_timeout_bounds_ms.0);
    limits.distance_timeout_max_ms = Some(cfg.app_tune.distance_timeout_bounds_ms.1);
}

const HOURS_PERSIST_EVERY: Duration = Duration::from_secs(900);

/// The fault latched when the pump driver refuses a stop. It waits for a person.
pub const STOP_FAILED: &str = "stop-failed";

/// How often the pump guard reads the pump current while the pump runs, and for
/// [`PUMP_WATCH_TAIL`] after it stops. The reads feed the guard in memory only:
/// telemetry keeps its own interval.
pub const PUMP_SAMPLE_EVERY: Duration = Duration::from_millis(100);
/// How often a soft start steps its duty: 20 a second, a few 50 Hz PWM periods each.
pub const PUMP_RAMP_STEP: Duration = Duration::from_millis(50);
/// How long the fast reads go on after the pump stops.
pub const PUMP_WATCH_TAIL: Duration = Duration::from_secs(2);
/// How often the ranger is read for the guard while the pump runs. Its median of
/// pings holds the engine for ~0.3 s, so it can't keep up with the current.
const LEVEL_READ_EVERY: Duration = Duration::from_secs(1);
/// How often the Pi's under-voltage flag is read while the pump runs.
const PI_FLAG_READ_EVERY: Duration = Duration::from_secs(1);

fn key<T: Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|j| j.as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub struct Engine {
    unit: String,
    system: SystemInfo,
    cfg: EngineConfig,
    registry: Registry,
    over_temp_input: Option<Box<dyn BinarySensor>>,
    pump: PumpGuard,
    pump_since: String,
    pump_was_on: bool,
    /// The level last written to the pump driver; a ramp step only writes a change.
    pump_written: f64,
    /// Until when a current-guard trip holds before it may clear like a dry-run.
    dry_hold_until: Option<Instant>,
    /// Until when the pump guard's fast reads go on after the pump stopped.
    watch_until: Option<Instant>,
    /// When the guard's next fast read of the pump current is due.
    next_pump_sample: Option<Instant>,
    /// When the guard's next read of the ranger is due, while the pump runs.
    next_level_read: Option<Instant>,
    /// When the guard's next read of the Pi's under-voltage flag is due, while the pump runs.
    next_pi_flag_read: Option<Instant>,
    /// A stop the pump driver refused, retried until it takes.
    stop_pending: bool,
    doses: BTreeMap<ActuatorId, DoseGuard>,
    dose_since: BTreeMap<ActuatorId, String>,
    /// Where the light is going; a fade may still be on its way there.
    light_level: f64,
    light_since: String,
    /// Owns the light's driver, taken out of the registry.
    light: Option<LightFader>,
    /// The last light fault published; a failed fade step has no command to report it.
    light_fault: Option<&'static str>,
    persisted: Persisted,
    state_file: Option<StateFile>,
    env: Env,
    last_published: BTreeMap<SensorId, (f64, Instant)>,
    last_telemetry: Option<Instant>,
    last_tick: Option<Instant>,
    last_hours_persist: Option<Instant>,
    alerts: BTreeMap<AlertKind, Alert>,
    water: WaterAlert,
    camera_activity: crate::camera_activity::CameraActivity,
    snapshot: SharedSnapshot,
    devices: Devices,
    unit_setup: UnitSetup,
    asked_dry_guard: DryGuard,
    dry_guard_why: String,
    last_wet_current_a: Option<f64>,
    wet_run_max_a: Option<f64>,
}

/// Telemetry rounds the water alert looks back over: a minute at the default 10 s.
const WATER_WINDOW: usize = 6;
/// Rounds without a good reading in that window that raise it.
const WATER_RAISE_AT: usize = 3;

/// The `water_low` alert, debounced. A tank lifted out leaves the ranger on stray
/// echoes that alternate with no reading at all, and each raise is an alert row
/// in core. So a reading at the limit raises at once, a lost reading only when
/// lost ones pile up, and it clears after a whole window of good readings.
/// When the last trusted reading is still far above the cutoff, a dropped or
/// suspect round is not low water: only a sustained silence (a few 10 s
/// telemetry rounds, ~30 s) is "ranger gone".
#[derive(Debug, Default)]
struct WaterAlert {
    /// Newest last; `true` for a round that read low or that the ranger is gone.
    rounds: VecDeque<bool>,
    active: bool,
    detail: String,
    /// Last trusted distance still clearly above the cutoff, if any.
    last_trusted_cm: Option<f64>,
    /// Consecutive missing rounds since that last trusted reading.
    misses: usize,
    /// Missing telemetry rounds within the same bounded alert window.
    missing_recent: VecDeque<bool>,
}

impl WaterAlert {
    /// A whole window of rounds that each read the water above the limit.
    fn all_good(&self) -> bool {
        self.rounds.len() == WATER_WINDOW && self.rounds.iter().all(|b| !*b)
    }

    fn last_trusted_is_safe(&self, low: f64) -> bool {
        self.last_trusted_cm
            .is_some_and(|d| d + TANK_SAFE_MARGIN_CM < low)
    }

    /// Excuse one capture-overlapped miss immediately after a trusted wet
    /// round. It is not a good reading for recovery, and a second miss counts
    /// even if cameras are still busy. Boot failure and low water still report.
    fn observe_with_camera(&mut self, distance: Option<f64>, low: f64, capture_overlap: bool) {
        if distance.is_none()
            && capture_overlap
            && !self.active
            && self.rounds.back() == Some(&false)
            && self.last_trusted_is_safe(low)
        {
            if self.rounds.len() == WATER_WINDOW {
                self.rounds.pop_front();
            }
            self.rounds.push_back(true);
        } else {
            self.observe(distance, low);
        }
    }

    fn observe(&mut self, distance: Option<f64>, low: f64) {
        let is_low = distance.is_some_and(|d| d >= low);
        let good = distance.is_some_and(|d| d < low);
        if self.missing_recent.len() == WATER_WINDOW {
            self.missing_recent.pop_front();
        }
        self.missing_recent.push_back(distance.is_none());
        if good {
            self.last_trusted_cm = distance;
            self.misses = 0;
        } else if distance.is_none() {
            self.misses = self.misses.saturating_add(1);
        } else {
            self.misses = 0;
        }
        // A missing round on a still-wet tank is not "unavailable" until the
        // ranger-gone window of consecutive misses has elapsed.
        let gone = distance.is_none() && (!self.last_trusted_is_safe(low) || self.misses >= WATER_RAISE_AT);
        // The window tracks trusted-good readings only: a dropped round never
        // counts as the water being back, even when it shouldn't raise either.
        if self.rounds.is_empty() && !good {
            self.rounds.extend([true; WATER_RAISE_AT]);
        }
        if self.rounds.len() == WATER_WINDOW {
            self.rounds.pop_front();
        }
        self.rounds.push_back(!good);
        if is_low || gone {
            self.active = true;
        } else if self.all_good() {
            self.active = false;
            self.detail.clear();
        }
        // Do not relabel a confirmed low-water condition as a sensor fault
        // merely because the next camera-busy telemetry round missed the ranger.
        // Once a genuine sustained outage is established, report the sensor
        // fault explicitly. The pump's separate safety interlock is unchanged.
        if self.active && is_low {
            if let Some(d) = distance {
                self.detail = format!("water distance {d:.1} cm ≥ {low:.1} cm");
            }
        } else if self.active && distance.is_none() {
            let missing_in_window = self.missing_recent.iter().filter(|missing| **missing).count();
            if gone && (self.misses >= WATER_RAISE_AT || self.detail.is_empty())
                || missing_in_window >= WATER_RAISE_AT
            {
                self.detail = "water level sensor unavailable".to_owned();
            }
        }
    }
}

/// Runtime sensor inventory: what is configured, what was added from the app,
/// and how to build more. Without a factory, `devices/set` is refused.
#[derive(Default)]
pub struct Devices {
    pub entries: Vec<DeviceEntry>,
    /// The app-added entries, as persisted in the overlay.
    pub user: Vec<SensorEntry>,
    pub factory: Option<Box<dyn SensorFactory>>,
    pub overlay: Option<Overlay>,
}

impl Devices {
    /// Inventory entries for every configured sensor, from the boot outcome.
    pub fn from_boot(status: &[(SensorEntry, Option<String>)], user: &[SensorEntry]) -> Vec<DeviceEntry> {
        status
            .iter()
            .map(|(s, err)| DeviceEntry {
                kind: s.kind.clone(),
                label: crate::kinds::label(&s.kind),
                addr: s.addr,
                ids: crate::kinds::ids_for(&s.kind),
                source: if user.contains(s) {
                    DeviceSource::User
                } else {
                    DeviceSource::Config
                },
                status: if err.is_some() {
                    DeviceStatus::Absent
                } else {
                    DeviceStatus::Ready
                },
                detail: err.clone().unwrap_or_default(),
            })
            .collect()
    }
}

/// What the engine needs to set the unit up as another model while it runs.
#[derive(Default)]
pub struct UnitSetup {
    /// `hal.toml`'s cameras, before any model is applied.
    pub base: Vec<CameraEntry>,
    /// The cameras in effect.
    pub entries: Vec<CameraEntry>,
    pub file: Option<ChoiceFile>,
    /// The cameras the HTTP server serves stills from.
    pub cameras: SharedCameras,
    /// None where cameras can't be rebuilt; the model then can't be changed.
    pub factory: Option<Box<dyn CameraFactory>>,
    pub health: CameraHealth,
    /// Cameras a model took away. A failure of one that was already on its way
    /// to the engine when it went is about nothing any more.
    pub given_up: std::collections::BTreeSet<String>,
}

impl UnitSetup {
    /// Whether a camera result names, or lists among its failures, a camera the unit gave up.
    fn is_about_a_camera_given_up(&self, name: &str, detail: &str) -> bool {
        self.given_up
            .iter()
            .any(|gone| name == format!("{gone} camera") || detail.contains(&format!("; {gone} camera: ")))
    }
}

impl Engine {
    pub(crate) fn with_camera_activity(mut self, activity: crate::camera_activity::CameraActivity) -> Self {
        self.camera_activity = activity;
        self
    }
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        system: SystemInfo,
        cfg: EngineConfig,
        registry: Registry,
        over_temp_input: Option<Box<dyn BinarySensor>>,
        state_file: Option<StateFile>,
        snapshot: SharedSnapshot,
    ) -> Self {
        let mut cfg = cfg;
        let mut system = system;
        let mut registry = registry;
        let light = registry
            .remove_actuator(ActuatorId::Light)
            .map(|driver| LightFader::new(driver, cfg.light_fade));
        let persisted = state_file.as_ref().map(StateFile::load).unwrap_or_default();
        // App-set values, if any, held to the current hal.toml bounds.
        let asked_dry_guard = persisted.pump_dry_guard.unwrap_or(cfg.pump.dry_guard);
        if let Some(cm) = persisted.water_low_cm {
            cfg.pump.water_low_cm = Some(clamp_f64(cm, cfg.app_tune.water_low_bounds_cm));
        }
        if let Some(a) = persisted.pump_dry_current_a {
            cfg.pump.dry_current_a = Some(clamp_f64(a, cfg.app_tune.dry_current_bounds_a));
        }
        if let Some(ms) = persisted.pump_dry_grace_ms {
            cfg.pump.dry_grace_ms = clamp_grace(ms, cfg.dry_grace_bounds);
        }
        if let Some(ms) = persisted.pump_dry_level_absent_ms {
            cfg.pump.dry_level_absent_ms = clamp_grace(ms, cfg.app_tune.dry_level_absent_bounds_ms);
        }
        if let Some(n) = persisted.distance_samples {
            cfg.app_tune.distance_samples = clamp_grace(n, cfg.app_tune.distance_samples_bounds);
        }
        if let Some(ms) = persisted.distance_gap_ms {
            cfg.app_tune.distance_gap_ms = clamp_grace(ms, cfg.app_tune.distance_gap_bounds_ms);
        }
        if let Some(ms) = persisted.distance_timeout_ms {
            cfg.app_tune.distance_timeout_ms = clamp_grace(ms, cfg.app_tune.distance_timeout_bounds_ms);
        }
        if let Some(d) = &cfg.app_tune.distance {
            d.set(
                cfg.app_tune.distance_samples,
                cfg.app_tune.distance_gap_ms,
                cfg.app_tune.distance_timeout_ms,
            );
        }
        let last_wet_current_a = persisted.pump_last_wet_current_a;
        let guard = resolve_dry_guard(
            asked_dry_guard,
            cfg.pump.dry_current_a,
            system.caps.sensors.contains(&SensorId::PumpA),
            cfg.pump.water_low_cm.is_some(),
        );
        if guard.warn {
            warn!(mode = %key(&guard.mode), why = %guard.why, "pump dry-run guard");
        } else {
            info!(mode = %key(&guard.mode), why = %guard.why, "pump dry-run guard");
        }
        cfg.pump.dry_guard = guard.mode;
        let dry_guard_why = guard.why.clone();
        // The brown-out guard: the supply needs a pump monitor, the Pi's flag a readable file.
        let monitor = system.caps.sensors.contains(&SensorId::PumpV);
        let pi_flag = match cfg.pi_throttled.as_deref() {
            Some(p) if crate::pi_power::under_voltage(p).is_some() => true,
            Some(p) => {
                warn!(path = %p.display(), "the Pi's under-voltage flag can't be read; the brown-out guard goes without it");
                false
            }
            None => false,
        };
        let brownout = describe_brownout(cfg.pump.brownout_v, cfg.pump.brownout_ms, monitor, pi_flag);
        if cfg.pump.brownout_v.is_none() || !monitor {
            cfg.pump.brownout_v = None;
            warn!(why = %brownout, "pump brown-out guard");
        } else {
            info!(why = %brownout, "pump brown-out guard");
        }
        if !pi_flag {
            cfg.pi_throttled = None;
        }
        system.limits.pump_brownout_v = cfg.pump.brownout_v;
        system.limits.pump_brownout_ms = Some(cfg.pump.brownout_ms);
        system.limits.pump_brownout_pi = Some(pi_flag);
        fill_published_limits(
            &mut system.limits,
            &cfg,
            asked_dry_guard,
            &dry_guard_why,
            last_wet_current_a,
            system.caps.sensors.contains(&SensorId::PumpA),
        );
        let mut doses = BTreeMap::new();
        for id in &system.caps.actuators {
            if matches!(id, ActuatorId::Dose1 | ActuatorId::Dose2 | ActuatorId::Dose3) {
                let mut g = DoseGuard::new(cfg.dosing.clone());
                if let Some(l) = persisted.doses.get(&key(id)) {
                    g.restore(l.clone());
                }
                doses.insert(*id, g);
            }
        }
        Self {
            unit: system.unit_id.clone(),
            pump: PumpGuard::new(cfg.pump.clone()),
            pump_since: String::new(),
            pump_was_on: false,
            pump_written: 0.0,
            dry_hold_until: None,
            watch_until: None,
            next_pump_sample: None,
            next_level_read: None,
            next_pi_flag_read: None,
            stop_pending: false,
            doses,
            dose_since: BTreeMap::new(),
            light_level: 0.0,
            light_since: persisted.light_since.clone().unwrap_or_default(),
            light,
            light_fault: None,
            persisted,
            system,
            cfg,
            registry,
            over_temp_input,
            state_file,
            env: Env::default(),
            last_published: BTreeMap::new(),
            last_telemetry: None,
            last_tick: None,
            last_hours_persist: None,
            alerts: BTreeMap::new(),
            water: WaterAlert::default(),
            camera_activity: Default::default(),
            snapshot,
            devices: Devices::default(),
            unit_setup: UnitSetup::default(),
            asked_dry_guard,
            dry_guard_why,
            last_wet_current_a,
            wet_run_max_a: None,
        }
    }

    /// Starts the thread that steps light fades. Without it, light changes are instant.
    pub fn start_light_fades(&self) {
        if let Some(Err(e)) = self.light.as_ref().map(LightFader::spawn) {
            warn!(%e, "light changes won't fade");
        }
    }

    pub fn with_devices(mut self, devices: Devices) -> Self {
        self.devices = devices;
        self
    }

    pub fn with_unit(mut self, unit_setup: UnitSetup) -> Self {
        self.unit_setup = unit_setup;
        self
    }

    fn inventory(&self) -> DeviceInventory {
        DeviceInventory {
            sensors: self.devices.entries.clone(),
            addable: if self.devices.factory.is_some() {
                crate::kinds::addable().iter().map(|k| k.info()).collect()
            } else {
                Vec::new()
            },
        }
    }

    // ---- boot / resync -----------------------------------------------------

    /// Probe everything, restore the light, publish the retained picture.
    pub fn boot(&mut self, now: Now) -> Vec<Outbound> {
        for s in self.registry.sensors_mut() {
            if let Err(e) = s.probe() {
                warn!(sensor = ?s.id(), %e, "probe failed at boot; will retry on read");
            }
        }
        for id in self.system.caps.actuators.clone() {
            if let Some(a) = self.registry.actuator_mut(id) {
                if let Err(e) = a.probe() {
                    warn!(actuator = ?id, %e, "probe failed at boot");
                }
            }
        }
        if let Some(Err(e)) = self.light.as_ref().map(LightFader::probe) {
            warn!(actuator = ?ActuatorId::Light, %e, "probe failed at boot");
        }
        if let Some(b) = &mut self.over_temp_input {
            if let Err(e) = b.probe() {
                warn!(%e, "over-temperature input probe failed");
            }
        }
        // Restore the light exactly where it was (upstream #131: never glitch it).
        let restore = self.persisted.light_level.clamp(0.0, 100.0);
        if restore > 0.0 {
            info!(level = restore, "restoring light level from state file");
        }
        self.set_light(restore, now, false);
        self.pump_since = now.ts();
        for id in self.doses.keys().copied().collect::<Vec<_>>() {
            self.dose_since.insert(id, now.ts());
        }
        self.last_tick = Some(now.instant);
        // Read first so the retained alerts reflect the real tank, then publish
        // system → discovery → states → alerts → readings.
        let readings = self.telemetry(now, true);
        let mut out = self.resync(now);
        out.extend(readings);
        out
    }

    /// Everything retained: system, actuator states (+ HA mirrors), alerts, discovery.
    fn resync(&mut self, now: Now) -> Vec<Outbound> {
        let mut out = vec![Outbound::json(topics::system(&self.unit), &self.system, true)];
        if let Some(prefix) = &self.cfg.ha_prefix {
            out.extend(crate::ha::discovery(prefix, &self.system));
        }
        for id in self.system.caps.actuators.clone() {
            out.extend(self.publish_actuator(id, now));
        }
        self.refresh_alerts(now, true, &mut out);
        out.push(Outbound::json(
            topics::devices(&self.unit),
            &self.inventory(),
            true,
        ));
        out
    }

    // ---- inbound -----------------------------------------------------------

    pub fn handle(&mut self, msg: Inbound, now: Now) -> Vec<Outbound> {
        let mut out = Vec::new();
        match msg {
            Inbound::ActuatorSet(id, cmd) => out.extend(self.actuator_set(id, &cmd, now)),
            Inbound::AlertAck(kind) => {
                warn!(?kind, "alert acknowledged");
                match kind {
                    AlertKind::PumpFault => {
                        self.pump.acknowledge();
                        self.dry_hold_until = None;
                        out.extend(self.publish_actuator(ActuatorId::Pump, now));
                        self.save_state(now);
                    }
                    AlertKind::DoseFault => {
                        for g in self.doses.values_mut() {
                            g.acknowledge();
                        }
                        for id in self.doses.keys().copied().collect::<Vec<_>>() {
                            out.extend(self.publish_actuator(id, now));
                        }
                        self.save_state(now);
                    }
                    _ => {}
                }
                self.refresh_alerts(now, false, &mut out);
            }
            Inbound::Button(press) => {
                out.push(Outbound::json(
                    topics::button(&self.unit),
                    &ButtonEvent { press },
                    false,
                ));
                match press {
                    ButtonPress::Single => {
                        let target = if self.light_level > 0.0 {
                            0.0
                        } else {
                            self.last_light_on()
                        };
                        out.extend(self.actuator_set(
                            ActuatorId::Light,
                            &ActuatorCommand {
                                on: Some(target > 0.0),
                                level: Some(target),
                                duration_s: None,
                                soft_start_ms: None,
                            },
                            now,
                        ));
                    }
                    ButtonPress::Double => {
                        let want_on = !self.pump.is_running(now.instant);
                        out.extend(self.actuator_set(
                            ActuatorId::Pump,
                            &ActuatorCommand {
                                on: Some(want_on),
                                level: None,
                                duration_s: Some(self.cfg.button_pump_run_s),
                                soft_start_ms: None,
                            },
                            now,
                        ));
                    }
                    // Someone is standing at the unit: clear every latched fault.
                    ButtonPress::Long => {
                        out.extend(self.handle(Inbound::AlertAck(AlertKind::PumpFault), now));
                        if !self.doses.is_empty() {
                            out.extend(self.handle(Inbound::AlertAck(AlertKind::DoseFault), now));
                        }
                    }
                    // Networking is core's job (ADR-0004); hald only reports the gesture.
                    ButtonPress::Setup => {}
                }
            }
            // What the cameras look like without it was already worked out when it went.
            Inbound::CameraResult {
                ref name,
                ok: false,
                ref detail,
            } if self.unit_setup.is_about_a_camera_given_up(name, detail) => {}
            Inbound::CameraResult { name, ok, detail } => {
                let kind = AlertKind::CameraMissing;
                let prev = self.alerts.get(&kind).map(|a| a.active).unwrap_or(false);
                let active = !ok;
                let detail = if ok {
                    String::new()
                } else {
                    format!("{name}: {detail}")
                };
                if active != prev || (active && self.alerts.get(&kind).is_some_and(|a| a.detail != detail)) {
                    let a = Alert {
                        kind,
                        active,
                        ts: now.ts(),
                        detail,
                    };
                    out.push(Outbound::json(topics::alert(&self.unit, kind), &a, true));
                    self.alerts.insert(kind, a);
                    self.update_snapshot(now);
                }
            }
            Inbound::Calibrate(id, cmd) => {
                let res = match self.registry.sensor_mut(id) {
                    Some(s) => s.calibrate(&cmd).map_err(|e| e.to_string()),
                    None => Err(format!("no {} sensor configured", key(&id))),
                };
                match &res {
                    Ok(points) => info!(sensor = %key(&id), point = ?cmd.point, ?points, "calibrated"),
                    Err(e) => warn!(sensor = %key(&id), point = ?cmd.point, %e, "calibration refused"),
                }
                let result = CalibrationResult {
                    ts: now.ts(),
                    point: cmd.point,
                    ok: res.is_ok(),
                    points: res.as_ref().ok().copied().flatten(),
                    detail: res.err().unwrap_or_default(),
                };
                out.push(Outbound::json(
                    topics::sensor_calibration(&self.unit, id),
                    &result,
                    true,
                ));
            }
            Inbound::Devices(cmd) => out.extend(self.devices_cmd(cmd, now)),
            Inbound::PumpGuard(cmd) => out.extend(self.set_guard(cmd, now)),
            Inbound::TankSensor(cmd) => out.extend(self.set_tank_sensor(cmd, now)),
            Inbound::UnitModel(cmd) => out.extend(self.unit_model_cmd(cmd, now)),
            Inbound::Resync => out.extend(self.resync(now)),
            Inbound::Shutdown => out.extend(self.shutdown(now)),
        }
        out
    }

    fn last_light_on(&self) -> f64 {
        if self.persisted.light_level > 0.0 {
            self.persisted.light_level
        } else {
            100.0
        }
    }

    fn actuator_set(&mut self, id: ActuatorId, cmd: &ActuatorCommand, now: Now) -> Vec<Outbound> {
        if !self.system.caps.actuators.contains(&id) {
            warn!(?id, "command for an actuator this unit does not have");
            return Vec::new();
        }
        match id {
            ActuatorId::Light => {
                let level = match (cmd.on, cmd.level) {
                    (Some(false), _) => 0.0,
                    (_, Some(l)) => l,
                    (Some(true), None) => self.last_light_on(),
                    (None, None) => self.light_level,
                };
                self.set_light(level.clamp(0.0, 100.0), now, true);
                self.publish_actuator(id, now)
            }
            ActuatorId::Pump => {
                let mut out = Vec::new();
                self.refresh_env(now);
                match self.pump.request(cmd, self.start_env(), now.instant) {
                    Ok(Decision::Run { level, deadline_in }) => {
                        info!(level, secs = deadline_in.as_secs(), "pump run accepted");
                        self.apply_pump(self.pump.output(now.instant), now);
                        self.persisted.last_pump_run = Some(now.ts());
                    }
                    Ok(Decision::Stop) => self.apply_pump(0.0, now),
                    Err(e) => warn!(%e, "pump command refused"),
                }
                out.extend(self.publish_actuator(id, now));
                self.refresh_alerts(now, false, &mut out);
                out
            }
            ActuatorId::Dose1 | ActuatorId::Dose2 | ActuatorId::Dose3 => {
                let mut out = Vec::new();
                let decision = self.doses.get_mut(&id).map(|g| g.request(cmd, now.epoch_s));
                match decision {
                    Some(Ok(Decision::Run { deadline_in, .. })) => {
                        info!(?id, secs = deadline_in.as_secs(), "dose accepted");
                        self.apply_dose(id, true, now);
                        self.save_state(now);
                    }
                    Some(Ok(Decision::Stop)) => self.apply_dose(id, false, now),
                    Some(Err(e)) => warn!(?id, %e, "dose refused"),
                    None => {}
                }
                out.extend(self.publish_actuator(id, now));
                self.refresh_alerts(now, false, &mut out);
                out
            }
        }
    }

    // ---- periodic ----------------------------------------------------------

    pub fn tick(&mut self, now: Now) -> Vec<Outbound> {
        let mut out = Vec::new();
        self.account_light_hours(now);

        let due = self.last_telemetry.map_or(true, |t| {
            now.instant.duration_since(t) >= self.cfg.telemetry_interval
        });
        if due {
            out.extend(self.telemetry(now, false));
            // A dry-run clears itself once the water has read good for a whole window, as
            // `water_low` does: a trip on a lost read clears a round later, a real one once
            // the tank is filled. Over-temp and other latches still wait for a person.
            let held = self.dry_hold_until.is_some_and(|t| now.instant < t);
            if self.pump.fault().is_some_and(is_dry_run)
                && !held
                && !self.water.active
                && self.water.all_good()
            {
                self.pump.acknowledge();
                self.dry_hold_until = None;
                info!("pump dry-run cleared: the water has read good for a minute");
                out.extend(self.publish_actuator(ActuatorId::Pump, now));
            }
        }
        if self.watching(now.instant) {
            self.sample_for_guard(now);
        }

        let tripped = self.guard_tick(now, &mut out);
        self.step_pump_ramp(now);
        for id in self.doses.keys().copied().collect::<Vec<_>>() {
            let stop = self.doses.get_mut(&id).and_then(|g| g.tick(now.epoch_s));
            if let Some(Decision::Stop) = stop {
                self.apply_dose(id, false, now);
                info!(?id, "dose complete");
                out.extend(self.publish_actuator(id, now));
            }
        }
        let light_fault = self.light.as_ref().and_then(LightFader::fault);
        if light_fault != self.light_fault {
            self.light_fault = light_fault;
            out.extend(self.publish_actuator(ActuatorId::Light, now));
        }
        // A trip between telemetry rounds raises its alert now, not a round later.
        if due || tripped {
            self.refresh_alerts(now, false, &mut out);
        }
        if self
            .last_hours_persist
            .map_or(true, |t| now.instant.duration_since(t) >= HOURS_PERSIST_EVERY)
        {
            self.save_state(now);
        }
        self.last_tick = Some(now.instant);
        out
    }

    /// Read every sensor; publish on change or when the interval elapsed.
    fn telemetry(&mut self, now: Now, force: bool) -> Vec<Outbound> {
        let mut out = Vec::new();
        let mut distance = None;
        let mut trusted_distance = None;
        let mut has_ranger = false;
        let mut capture_overlap = false;
        let mut pcb = None;
        let mut pump_a = None;
        let mut pump_v = None;
        let mut readings = Vec::new();
        for s in self.registry.sensors_mut() {
            let ranger = s.id() == SensorId::WaterDistance;
            has_ranger |= ranger;
            let before = ranger.then(|| self.camera_activity.mark());
            let result = s.read();
            if let Some(mark) = before {
                capture_overlap = self.camera_activity.overlapped(mark);
            }
            match result {
                Ok(r) => {
                    match s.id() {
                        SensorId::WaterDistance => {
                            distance = Some(r.value);
                            // Too few pings answered: the guard keeps the number, but a
                            // run of stray echoes mustn't count as water being back.
                            trusted_distance = (r.quality != Quality::Suspect).then_some(r.value);
                        }
                        SensorId::PcbTemp => pcb = Some(r.value),
                        SensorId::PumpA => pump_a = Some(r.value),
                        SensorId::PumpV => pump_v = Some(r.value),
                        _ => {}
                    }
                    readings.push((s.id(), r));
                }
                Err(e) => {
                    warn!(sensor = ?s.id(), %e, "read failed; reprobing");
                    let _ = s.probe();
                }
            }
        }
        self.env.water_distance_cm = distance;
        self.env.water_suspect = distance.is_some() && trusted_distance.is_none();
        if has_ranger {
            self.env.water_fresh = true;
            self.next_level_read = Some(now.instant + LEVEL_READ_EVERY);
        }
        self.env.pcb_temp_c = pcb;
        self.env.pump_current_a = pump_a;
        self.env.supply_v = pump_v;
        if let Some(low) = self.cfg.pump.water_low_cm {
            self.water
                .observe_with_camera(trusted_distance, low, capture_overlap);
        }
        self.env.over_temp_signal = self.read_over_temp_signal();
        for (id, r) in readings {
            let changed = self.last_published.get(&id).map_or(true, |(v, t)| {
                *v != r.value || now.instant.duration_since(*t) >= self.cfg.telemetry_interval
            });
            if changed || force {
                out.push(Outbound::json(topics::sensor(&self.unit, id), &r, false));
                self.last_published.insert(id, (r.value, now.instant));
            }
            if let Ok(mut snap) = self.snapshot.write() {
                snap.sensors.insert(key(&id), r);
            }
        }
        self.last_telemetry = Some(now.instant);
        self.update_snapshot(now);
        out
    }

    /// Everything the guard needs, before a pump decision.
    fn refresh_env(&mut self, now: Now) {
        // One more try before calling it no reading: a start shouldn't be refused on one bad read.
        self.read_level(now, true);
        self.read_pcb_temp();
        self.read_pump_current();
        self.env.over_temp_signal = self.read_over_temp_signal();
    }

    /// The ranger, for the guard: the reading, whether it's suspect, and that it's new.
    fn read_level(&mut self, now: Now, retry: bool) {
        if let Some(s) = self.registry.sensor_mut(SensorId::WaterDistance) {
            let r = if retry {
                s.read().or_else(|_| s.read())
            } else {
                s.read()
            };
            let r = r.ok();
            self.env.water_distance_cm = r.as_ref().map(|r| r.value);
            self.env.water_suspect = r.is_some_and(|r| r.quality == Quality::Suspect);
            self.env.water_fresh = true;
        } else {
            // A removed ranger must not leave its previous sample marked new.
            self.env.water_distance_cm = None;
            self.env.water_suspect = false;
            self.env.water_fresh = false;
        }
        self.next_level_read = Some(now.instant + LEVEL_READ_EVERY);
    }

    fn read_pcb_temp(&mut self) {
        if let Some(s) = self.registry.sensor_mut(SensorId::PcbTemp) {
            self.env.pcb_temp_c = s.read().ok().map(|r| r.value);
        }
    }

    /// A fresh read of the pump monitor: the facets' cache would hand the guard
    /// one number for 500 ms. The supply voltage comes from the same
    /// transaction, which the current's fresh read just cached. A failed read is
    /// `None`, which neither the current guard nor the brown-out guard trips on.
    fn read_pump_current(&mut self) {
        self.env.pump_current_a = self
            .registry
            .sensor_mut(SensorId::PumpA)
            .and_then(|s| s.read_fresh().ok())
            .map(|r| r.value);
        self.env.supply_v = self
            .registry
            .sensor_mut(SensorId::PumpV)
            .and_then(|s| s.read().ok())
            .map(|r| r.value);
        self.note_wet_current();
    }

    fn note_wet_current(&mut self) {
        if !self.pump_was_on {
            return;
        }
        let Some(a) = self.env.pump_current_a else {
            return;
        };
        let floor = self.cfg.pump.dry_current_a.unwrap_or(0.15).max(0.1);
        if a >= floor {
            self.wet_run_max_a = Some(self.wet_run_max_a.unwrap_or(0.0).max(a));
        }
    }

    fn commit_wet_current(&mut self, now: Now) {
        if self.pump.fault().is_some() {
            self.wet_run_max_a = None;
            return;
        }
        let Some(a) = self.wet_run_max_a.take() else {
            return;
        };
        self.last_wet_current_a = Some(a);
        self.persisted.pump_last_wet_current_a = Some(a);
        self.system.limits.pump_last_wet_current_a = Some(a);
        self.save_state(now);
    }

    /// The Pi's under-voltage flag, at most once a second while the pump runs.
    fn read_pi_flag(&mut self, now: Now) {
        let Some(path) = &self.cfg.pi_throttled else {
            return;
        };
        if self.next_pi_flag_read.is_some_and(|t| now.instant < t) {
            return;
        }
        self.env.under_voltage = crate::pi_power::under_voltage(path);
        self.next_pi_flag_read = Some(now.instant + PI_FLAG_READ_EVERY);
    }

    /// The pump is (or may still be) driven, or stopped less than [`PUMP_WATCH_TAIL`] ago.
    fn watching(&self, now: Instant) -> bool {
        self.pump_was_on || self.stop_pending || self.watch_until.is_some_and(|t| now < t)
    }

    /// When the guard's next fast read is due, while the pump runs and for a
    /// moment after it stops; `None` otherwise. The engine loop wakes for it.
    pub fn pump_watch_due(&self, now: Now) -> Option<Instant> {
        self.watching(now.instant)
            .then(|| self.next_pump_sample.unwrap_or(now.instant))
    }

    /// The guard's fast path, between ticks: read the pump current (and the ranger
    /// when its read is due) and let the guard judge them. It publishes nothing
    /// but a stop: readings go out with telemetry, on its own interval.
    pub fn pump_watch(&mut self, now: Now) -> Vec<Outbound> {
        let mut out = Vec::new();
        let due = self.next_pump_sample.map_or(true, |t| now.instant >= t);
        if !self.watching(now.instant) || !due {
            return out;
        }
        self.sample_for_guard(now);
        if self.guard_tick(now, &mut out) {
            self.refresh_alerts(now, false, &mut out);
        }
        self.step_pump_ramp(now);
        out
    }

    fn sample_for_guard(&mut self, now: Now) {
        self.read_pump_current();
        let level_due = self.next_level_read.map_or(true, |t| now.instant >= t);
        if self.pump.is_running(now.instant) && level_due {
            self.read_level(now, false);
            self.read_pcb_temp();
        }
        if self.pump.is_running(now.instant) {
            self.read_pi_flag(now);
        }
        self.env.over_temp_signal = self.read_over_temp_signal();
        // Late reads don't bunch up: the next is a whole step from this one.
        self.next_pump_sample = Some(now.instant + PUMP_SAMPLE_EVERY);
    }

    /// One guard decision on the readings in hand; true when it latched a fault.
    fn guard_tick(&mut self, now: Now, out: &mut Vec<Outbound>) -> bool {
        if self.stop_pending {
            self.apply_pump(0.0, now);
            if !self.stop_pending {
                info!("pump stopped: the driver took the stop on a retry");
                out.extend(self.publish_actuator(ActuatorId::Pump, now));
            }
        }
        let env = self.env;
        self.env.water_fresh = false;
        // One read of the Pi's flag counts once, like a ranger reading.
        self.env.under_voltage = None;
        let Some(Decision::Stop) = self.pump.tick(env, now.instant) else {
            return false;
        };
        self.apply_pump(0.0, now);
        let tripped = match self.pump.fault() {
            Some(f) => {
                warn!(fault = f, "pump stopped by guard; latched until acknowledged");
                // A full tank says nothing about a pump pulling air: the window it
                // clears on starts at the trip, not before it.
                if is_dry_run(f) && f != DRY_RUN {
                    self.dry_hold_until =
                        Some(now.instant + self.cfg.telemetry_interval * WATER_WINDOW as u32);
                }
                true
            }
            None => {
                info!("pump run complete");
                false
            }
        };
        out.extend(self.publish_actuator(ActuatorId::Pump, now));
        tripped
    }

    /// When the soft-start ramp wants its next step, while a start is ramping up.
    pub fn pump_ramp_due(&self, now: Now) -> Option<Instant> {
        self.pump
            .ramping(now.instant)
            .then(|| now.instant + PUMP_RAMP_STEP)
    }

    /// Writes the ramp's level for `now` to a running pump. Never starts one: a
    /// pump the guard has stopped, or never started, outputs 0 and is left alone.
    pub fn step_pump_ramp(&mut self, now: Now) {
        if !self.pump.is_running(now.instant) {
            return;
        }
        let level = self.pump.output(now.instant);
        if level > 0.0 && level != self.pump_written {
            self.apply_pump(level, now);
        }
    }

    /// Whether the pump is commanded on (for `--pump-trace`).
    pub fn pump_on(&self, now: Now) -> bool {
        self.pump.is_running(now.instant)
    }

    /// One read of the pump monitor for `--pump-trace`: duty, then V, A and W, `None` where a read failed.
    pub fn pump_sample(&mut self) -> crate::pump_trace::Sample {
        let mut read = |id| {
            self.registry
                .sensor_mut(id)
                .and_then(|s| s.read().ok())
                .map(|r| r.value)
        };
        let (v, a, w) = (
            read(SensorId::PumpV),
            read(SensorId::PumpA),
            read(SensorId::PumpW),
        );
        crate::pump_trace::Sample {
            duty: self.pump_written,
            v,
            a,
            w,
        }
    }

    /// What the guard judges a pump start on. A held water alert counts as no
    /// reading, so a stray good echo can't start the pump while the app says the
    /// water is low (upstream #111). It only holds that way round: the guard judges
    /// each live read, so one lost read can refuse a start or trip the pump while
    /// `water_low`, which counts telemetry rounds, stays inactive.
    fn start_env(&self) -> Env {
        Env {
            water_distance_cm: self.env.water_distance_cm.filter(|_| !self.water.active),
            ..self.env
        }
    }

    fn read_over_temp_signal(&mut self) -> bool {
        match &mut self.over_temp_input {
            Some(b) => b.is_active().unwrap_or(false),
            None => false,
        }
    }

    // ---- drivers (the only places that touch set_level) --------------------

    /// The pump driver is driven from here and nowhere else. A stop the driver
    /// refuses latches a fault and is retried on every guard decision until it
    /// takes: the pump may still be running, with nothing else to stop it.
    fn apply_pump(&mut self, level: f64, now: Now) {
        let res = self
            .registry
            .actuator_mut(ActuatorId::Pump)
            .map(|p| p.set_level(level));
        if let Some(Err(e)) = res {
            if level > 0.0 {
                error!(%e, "pump driver write failed");
            } else {
                if !self.stop_pending {
                    error!(%e, "pump driver refused a stop; retrying until it takes");
                }
                self.stop_pending = true;
                // It outranks a dry-run, which would clear itself with the pump still on.
                if !self.pump.fault().is_some_and(|f| f.starts_with(STOP_FAILED)) {
                    self.pump
                        .latch(&format!("{STOP_FAILED}: the pump driver refused a stop: {e}"));
                }
                return;
            }
        }
        if level == 0.0 {
            self.stop_pending = false;
        }
        let on = level > 0.0;
        if on != self.pump_was_on {
            self.pump_since = now.ts();
            self.pump_was_on = on;
            if on {
                self.wet_run_max_a = None;
            } else {
                self.watch_until = Some(now.instant + PUMP_WATCH_TAIL);
                self.commit_wet_current(now);
            }
        }
        if on {
            self.next_pump_sample = Some(now.instant + PUMP_SAMPLE_EVERY);
        }
        self.pump_written = level;
    }

    fn apply_dose(&mut self, id: ActuatorId, on: bool, now: Now) {
        if let Some(a) = self.registry.actuator_mut(id) {
            if let Err(e) = a.set_level(if on { 100.0 } else { 0.0 }) {
                error!(?id, %e, "dosing driver write failed");
            }
        }
        self.dose_since.insert(id, now.ts());
    }

    fn set_light(&mut self, level: f64, now: Now, persist: bool) {
        if let Some(l) = &self.light {
            // Only a boot restore doesn't persist, and that must land exactly, never fade.
            if persist {
                l.fade_to(level);
            } else {
                l.jump(level);
            }
        }
        if level != self.light_level || self.light_since.is_empty() {
            self.light_since = now.ts();
        }
        self.light_level = level;
        if persist {
            if level > 0.0 {
                self.persisted.light_level = level;
            } else {
                // Keep the last on-level for the button toggle; record off separately.
                self.persisted.light_level = 0.0;
            }
            self.persisted.light_since = Some(self.light_since.clone());
            self.save_state(now);
        }
    }

    fn account_light_hours(&mut self, now: Now) {
        if let Some(t) = self.last_tick {
            if self.light_level > 0.0 {
                self.persisted.light_hours_total += now.instant.duration_since(t).as_secs_f64() / 3600.0;
            }
        }
    }

    fn save_state(&mut self, now: Now) {
        for (id, g) in &self.doses {
            self.persisted.doses.insert(key(id), g.ledger());
        }
        if let Some(f) = &self.state_file {
            if let Err(e) = f.save(&self.persisted) {
                error!(path = %f.path().display(), %e, "could not persist state");
            }
        }
        self.last_hours_persist = Some(now.instant);
    }

    // ---- state publishing --------------------------------------------------

    pub fn actuator_state(&self, id: ActuatorId, now: Now) -> ActuatorState {
        match id {
            ActuatorId::Light => ActuatorState {
                on: self.light_level > 0.0,
                level: self.light_level,
                since: self.light_since.clone(),
                fault: self.light.as_ref().and_then(LightFader::fault).map(str::to_owned),
                remaining_s: None,
            },
            ActuatorId::Pump => ActuatorState {
                on: self.pump.is_running(now.instant),
                level: self.pump.level(),
                since: self.pump_since.clone(),
                fault: self.pump.fault().map(str::to_owned),
                remaining_s: self.pump.remaining(now.instant),
            },
            ActuatorId::Dose1 | ActuatorId::Dose2 | ActuatorId::Dose3 => {
                let g = self.doses.get(&id);
                ActuatorState {
                    on: g.is_some_and(|g| g.is_running(now.epoch_s)),
                    level: if g.is_some_and(|g| g.is_running(now.epoch_s)) {
                        100.0
                    } else {
                        0.0
                    },
                    since: self.dose_since.get(&id).cloned().unwrap_or_default(),
                    fault: g.and_then(|g| g.fault()).map(str::to_owned),
                    remaining_s: g.and_then(|g| g.remaining(now.epoch_s)),
                }
            }
        }
    }

    fn publish_actuator(&mut self, id: ActuatorId, now: Now) -> Vec<Outbound> {
        let st = self.actuator_state(id, now);
        let mut out = vec![Outbound::json(topics::actuator_state(&self.unit, id), &st, true)];
        if self.cfg.ha_prefix.is_some() {
            out.extend(crate::ha::state_mirror(&self.unit, id, &st));
        }
        if let Ok(mut snap) = self.snapshot.write() {
            snap.actuators.insert(key(&id), st);
        }
        out
    }

    fn compute_alerts(&self, now: Now) -> Vec<Alert> {
        let ts = now.ts();
        let mut v = Vec::new();
        let has_distance = self.system.caps.sensors.contains(&SensorId::WaterDistance);
        if has_distance && self.cfg.pump.water_low_cm.is_some() {
            v.push(Alert {
                kind: AlertKind::WaterLow,
                active: self.water.active,
                ts: ts.clone(),
                detail: self.water.detail.clone(),
            });
        }
        let pump_fault = self.pump.fault();
        v.push(Alert {
            kind: AlertKind::PumpFault,
            active: pump_fault.is_some(),
            ts: ts.clone(),
            detail: pump_fault.map(|f| format!("pump: {f}")).unwrap_or_default(),
        });
        if !self.doses.is_empty() {
            let dose_detail: Vec<String> = self
                .doses
                .iter()
                .filter_map(|(id, g)| g.fault().map(|f| format!("{}: {f}", key(id))))
                .collect();
            v.push(Alert {
                kind: AlertKind::DoseFault,
                active: !dose_detail.is_empty(),
                ts: ts.clone(),
                detail: dose_detail.join("; "),
            });
        }
        let hot_by_temp = matches!(
            (self.cfg.pump.over_temp_c, self.env.pcb_temp_c),
            (Some(max), Some(t)) if t >= max
        );
        v.push(Alert {
            kind: AlertKind::OverTemp,
            active: hot_by_temp || self.env.over_temp_signal,
            ts,
            detail: if self.env.over_temp_signal {
                "board alert line asserted".into()
            } else if hot_by_temp {
                format!("pcb {:.1} °C", self.env.pcb_temp_c.unwrap_or_default())
            } else {
                String::new()
            },
        });
        v
    }

    /// Publish alerts whose `active`/`detail` changed (or all of them on `force`).
    fn refresh_alerts(&mut self, now: Now, force: bool, out: &mut Vec<Outbound>) {
        for a in self.compute_alerts(now) {
            let prev = self.alerts.get(&a.kind);
            let changed = prev.map_or(true, |p| p.active != a.active || p.detail != a.detail);
            if changed || force {
                // A live detail (the water distance) changes every reading; log transitions only.
                let was_active = prev.is_some_and(|p| p.active);
                if a.active && !was_active {
                    warn!(kind = ?a.kind, detail = %a.detail, "alert raised");
                } else if !a.active && was_active {
                    info!(kind = ?a.kind, "alert cleared");
                }
                out.push(Outbound::json(topics::alert(&self.unit, a.kind), &a, true));
                self.alerts.insert(a.kind, a);
            }
        }
        if force && !self.alerts.contains_key(&AlertKind::CameraMissing) {
            let a = Alert {
                kind: AlertKind::CameraMissing,
                active: false,
                ts: now.ts(),
                detail: String::new(),
            };
            out.push(Outbound::json(topics::alert(&self.unit, a.kind), &a, true));
            self.alerts.insert(a.kind, a);
        } else if force {
            if let Some(a) = self.alerts.get(&AlertKind::CameraMissing) {
                out.push(Outbound::json(topics::alert(&self.unit, a.kind), a, true));
            }
        }
        self.update_snapshot(now);
    }

    // ---- app-settable guard and ranger sampling ----------------------------

    fn publish_system(&mut self, now: Now) -> Vec<Outbound> {
        self.fill_limits();
        self.save_state(now);
        self.update_snapshot(now);
        vec![Outbound::json(topics::system(&self.unit), &self.system, true)]
    }

    fn fill_limits(&mut self) {
        fill_published_limits(
            &mut self.system.limits,
            &self.cfg,
            self.asked_dry_guard,
            &self.dry_guard_why,
            self.last_wet_current_a,
            self.system.caps.sensors.contains(&SensorId::PumpA),
        );
    }

    /// `pump/guard/set`: mode, cutoffs, grace, and the no-trusted-reading window.
    /// Each named field is held to hal.toml's bounds (logged when clamped, never
    /// refused), kept in the state file, and reported in `system.limits`.
    fn set_guard(&mut self, cmd: PumpGuardCommand, now: Now) -> Vec<Outbound> {
        if cmd.is_empty() {
            warn!("pump/guard/set named no field");
            return self.publish_system(now);
        }
        if let Some(asked) = cmd.dry_grace_ms {
            let ms = clamp_grace(asked, self.cfg.dry_grace_bounds);
            let (min, max) = self.cfg.dry_grace_bounds;
            if ms != asked {
                warn!(
                    asked,
                    ms, min, max, "pump dry-run grace held to hal.toml's bounds"
                );
            } else {
                info!(ms, "pump dry-run grace set");
            }
            self.cfg.pump.dry_grace_ms = ms;
            self.pump.set_dry_grace_ms(ms);
            self.persisted.pump_dry_grace_ms = Some(ms);
        }
        if let Some(cm) = cmd.water_low_cm {
            let got = clamp_f64(cm, self.cfg.app_tune.water_low_bounds_cm);
            if (got - cm).abs() > f64::EPSILON {
                warn!(asked = cm, got, "water low cutoff held to hal.toml's bounds");
            } else {
                info!(cm = got, "water low cutoff set");
            }
            self.cfg.pump.water_low_cm = Some(got);
            self.pump.set_water_low_cm(Some(got));
            self.persisted.water_low_cm = Some(got);
        }
        if let Some(a) = cmd.pump_dry_current_a {
            let got = clamp_f64(a, self.cfg.app_tune.dry_current_bounds_a);
            if (got - a).abs() > f64::EPSILON {
                warn!(asked = a, got, "pump dry current held to hal.toml's bounds");
            } else {
                info!(a = got, "pump dry current set");
            }
            self.cfg.pump.dry_current_a = Some(got);
            self.pump.set_dry_current_a(Some(got));
            self.persisted.pump_dry_current_a = Some(got);
        }
        if let Some(asked) = cmd.dry_level_absent_ms {
            let ms = clamp_grace(asked, self.cfg.app_tune.dry_level_absent_bounds_ms);
            if ms != asked {
                warn!(asked, ms, "ranger-gone window held to hal.toml's bounds");
            } else {
                info!(ms, "ranger-gone window set");
            }
            self.cfg.pump.dry_level_absent_ms = ms;
            self.pump.set_dry_level_absent_ms(ms);
            self.persisted.pump_dry_level_absent_ms = Some(ms);
        }
        if let Some(mode) = cmd.dry_guard {
            self.asked_dry_guard = mode;
            self.persisted.pump_dry_guard = Some(mode);
        }
        let guard = resolve_dry_guard(
            self.asked_dry_guard,
            self.cfg.pump.dry_current_a,
            self.system.caps.sensors.contains(&SensorId::PumpA),
            self.cfg.pump.water_low_cm.is_some(),
        );
        if guard.warn {
            warn!(mode = %key(&guard.mode), why = %guard.why, "pump dry-run guard");
        } else if cmd.dry_guard.is_some() {
            info!(mode = %key(&guard.mode), why = %guard.why, "pump dry-run guard");
        }
        self.cfg.pump.dry_guard = guard.mode;
        self.dry_guard_why = guard.why;
        self.pump.set_dry_guard(guard.mode);
        self.publish_system(now)
    }

    /// `tank/sensor/set`: ranger sample count, gap, and timeout, clamped, persisted,
    /// applied live, and reported in `system.limits`.
    fn set_tank_sensor(&mut self, cmd: TankSensorCommand, now: Now) -> Vec<Outbound> {
        if cmd.is_empty() {
            warn!("tank/sensor/set named no field");
            return self.publish_system(now);
        }
        if let Some(n) = cmd.distance_samples {
            let got = clamp_grace(n, self.cfg.app_tune.distance_samples_bounds);
            if got != n {
                warn!(asked = n, got, "distance samples held to hal.toml's bounds");
            } else {
                info!(n = got, "distance samples set");
            }
            self.cfg.app_tune.distance_samples = got;
            self.persisted.distance_samples = Some(got);
        }
        if let Some(ms) = cmd.distance_gap_ms {
            let got = clamp_grace(ms, self.cfg.app_tune.distance_gap_bounds_ms);
            if got != ms {
                warn!(asked = ms, got, "distance gap held to hal.toml's bounds");
            } else {
                info!(ms = got, "distance gap set");
            }
            self.cfg.app_tune.distance_gap_ms = got;
            self.persisted.distance_gap_ms = Some(got);
        }
        if let Some(ms) = cmd.distance_timeout_ms {
            let got = clamp_grace(ms, self.cfg.app_tune.distance_timeout_bounds_ms);
            if got != ms {
                warn!(asked = ms, got, "distance timeout held to hal.toml's bounds");
            } else {
                info!(ms = got, "distance timeout set");
            }
            self.cfg.app_tune.distance_timeout_ms = got;
            self.persisted.distance_timeout_ms = Some(got);
        }
        if let Some(d) = &self.cfg.app_tune.distance {
            d.set(
                self.cfg.app_tune.distance_samples,
                self.cfg.app_tune.distance_gap_ms,
                self.cfg.app_tune.distance_timeout_ms,
            );
        }
        self.publish_system(now)
    }

    // ---- runtime sensors ----------------------------------------------------

    /// `devices/set`: apply, then publish the result and the new inventory.
    fn devices_cmd(&mut self, cmd: DeviceCommand, now: Now) -> Vec<Outbound> {
        let res = match cmd.op {
            DeviceOp::Add => self.add_sensor(&cmd.kind, cmd.addr),
            DeviceOp::Remove => self.remove_sensor(&cmd.kind, cmd.addr),
        };
        let (mut out, ok, detail) = match res {
            Ok(out) => {
                info!(op = ?cmd.op, kind = %cmd.kind, addr = cmd.addr, "sensor inventory changed");
                (out, true, String::new())
            }
            Err(e) => {
                warn!(op = ?cmd.op, kind = %cmd.kind, addr = cmd.addr, %e, "sensor change refused");
                (Vec::new(), false, e)
            }
        };
        self.update_snapshot(now);
        out.push(Outbound::json(
            topics::devices(&self.unit),
            &self.inventory(),
            true,
        ));
        out.push(Outbound::json(
            topics::devices_result(&self.unit),
            &DeviceResult {
                request_id: cmd.request_id,
                ok,
                detail,
            },
            false,
        ));
        out
    }

    fn add_sensor(&mut self, kind: &str, addr: u16) -> Result<Vec<Outbound>, String> {
        let spec = crate::kinds::find(kind).ok_or_else(|| format!("{kind} can't be added from the app"))?;
        if self.devices.factory.is_none() {
            return Err("this daemon can't add sensors at runtime".into());
        }
        if !I2C_ADDR_RANGE.contains(&addr) {
            return Err(format!("address 0x{addr:02X} is outside 0x08–0x77"));
        }
        if let Some(d) = self.devices.entries.iter().find(|d| d.addr == Some(addr)) {
            return Err(format!("0x{addr:02X} is already used by {}", d.label));
        }
        let info = spec.info();
        if let Some(id) = info.ids.iter().find(|id| {
            self.system.caps.sensors.contains(id) || self.devices.entries.iter().any(|d| d.ids.contains(id))
        }) {
            return Err(format!("a {} sensor is already installed", key(id)));
        }
        let drivers = self
            .devices
            .factory
            .as_mut()
            .expect("checked above")
            .build(spec.as_ref(), addr)
            .map_err(|e| e.to_string())?;
        let entry = SensorEntry {
            kind: kind.into(),
            addr: Some(addr),
            pin: None,
            trigger: None,
            echo: None,
            optional: false,
            active_low: None,
        };
        let mut user = self.devices.user.clone();
        user.push(entry);
        if let Some(o) = &self.devices.overlay {
            o.save(&user)
                .map_err(|e| format!("could not save the sensor list: {e}"))?;
        }
        self.devices.user = user;
        for d in drivers {
            self.registry.add_sensor(d);
        }
        self.system.caps.sensors.extend(info.ids.iter().copied());
        self.devices.entries.push(DeviceEntry {
            kind: kind.into(),
            label: info.label,
            addr: Some(addr),
            ids: info.ids,
            source: DeviceSource::User,
            status: DeviceStatus::Ready,
            detail: String::new(),
        });
        Ok(self.publish_caps(&[]))
    }

    fn remove_sensor(&mut self, kind: &str, addr: u16) -> Result<Vec<Outbound>, String> {
        let idx = self
            .devices
            .entries
            .iter()
            .position(|d| d.kind == kind && d.addr == Some(addr))
            .ok_or_else(|| format!("no {kind} sensor at 0x{addr:02X}"))?;
        if self.devices.entries[idx].source == DeviceSource::Config {
            return Err("built-in sensors come from hal.toml and can't be removed from the app".into());
        }
        let user: Vec<SensorEntry> = self
            .devices
            .user
            .iter()
            .filter(|s| !(s.kind == kind && s.addr == Some(addr)))
            .cloned()
            .collect();
        if let Some(o) = &self.devices.overlay {
            o.save(&user)
                .map_err(|e| format!("could not save the sensor list: {e}"))?;
        }
        self.devices.user = user;
        let entry = self.devices.entries.remove(idx);
        for id in &entry.ids {
            self.registry.remove_sensor(*id);
            self.last_published.remove(id);
            if let Ok(mut snap) = self.snapshot.write() {
                snap.sensors.remove(&key(id));
            }
        }
        self.system.caps.sensors.retain(|id| !entry.ids.contains(id));
        Ok(self.publish_caps(&entry.ids))
    }

    /// `unit/model/set`: set the unit up as a model, then publish the new
    /// `system` and the result. A refusal changes nothing.
    fn unit_model_cmd(&mut self, cmd: UnitModelCommand, now: Now) -> Vec<Outbound> {
        let (request_id, model) = (cmd.request_id.clone(), cmd.model);
        let (mut out, ok, detail) = match self.set_unit_model(cmd, now) {
            Ok(out) => {
                info!(?model, cameras = ?self.system.caps.cameras, "unit model set");
                (out, true, String::new())
            }
            Err(e) => {
                warn!(?model, %e, "unit model refused");
                (Vec::new(), false, e)
            }
        };
        out.push(Outbound::json(
            topics::unit_model_result(&self.unit),
            &UnitModelResult {
                request_id,
                ok,
                detail,
            },
            false,
        ));
        out
    }

    /// Checks the choice, saves it, and swaps the cameras: ones the model
    /// doesn't have go, new ones are built, and one whose settings change is
    /// rebuilt in place. A camera in the middle of a still can't be rebuilt, so
    /// the choice is refused until it has finished.
    fn set_unit_model(&mut self, cmd: UnitModelCommand, now: Now) -> Result<Vec<Outbound>, String> {
        let choice = Choice {
            model: cmd.model,
            cameras: cmd.cameras,
        };
        let setup = choice.cameras()?;
        let Some(factory) = self.unit_setup.factory.as_deref() else {
            return Err("this daemon can't change its cameras while it runs".into());
        };
        let entries = crate::unit::apply(&self.unit_setup.base, &setup);
        let names: Vec<String> = entries.iter().map(|e| e.name.clone()).collect();

        let shared = self.unit_setup.cameras.clone();
        let mut live = shared.write().unwrap_or_else(|e| e.into_inner());
        let rebuilt: Vec<(SharedCamera, &CameraEntry)> = entries
            .iter()
            .filter(|e| !self.unit_setup.entries.contains(e))
            .filter_map(|e| live.get(&e.name).map(|cam| (cam.clone(), e)))
            .collect();
        let mut idle = Vec::with_capacity(rebuilt.len());
        for (cam, entry) in &rebuilt {
            match cam.try_lock() {
                Ok(guard) => idle.push((guard, *entry)),
                Err(std::sync::TryLockError::Poisoned(p)) => idle.push((p.into_inner(), *entry)),
                Err(std::sync::TryLockError::WouldBlock) => {
                    return Err(format!(
                        "the {} camera is taking a photo; try again in a moment",
                        entry.name
                    ));
                }
            }
        }
        if let Some(file) = &self.unit_setup.file {
            file.save(&choice)
                .map_err(|e| format!("could not save the model: {e}"))?;
        }
        for (mut guard, entry) in idle {
            *guard = factory.build(entry);
        }
        let gone: Vec<String> = live.keys().filter(|n| !names.contains(n)).cloned().collect();
        live.retain(|name, _| names.contains(name));
        for entry in &entries {
            if !live.contains_key(&entry.name) {
                let cam: SharedCamera = Arc::new(std::sync::Mutex::new(factory.build(entry)));
                live.insert(entry.name.clone(), cam);
            }
        }
        // Before the map is released, so a still that was in flight on a camera
        // now gone can't report after this.
        let recovered = self.unit_setup.health.forget(&gone);
        drop(live);
        self.unit_setup.given_up.retain(|name| !names.contains(name));
        self.unit_setup.given_up.extend(gone);

        let was = self.system.unit_model.take();
        self.system.unit_model = Some(UnitModelInfo {
            selected: Some(choice.model),
            suggested: was.as_ref().and_then(|u| u.suggested),
            suggested_why: was.map(|u| u.suggested_why).unwrap_or_default(),
            cameras: setup,
        });
        // By name, as at boot.
        self.system.caps.cameras = shared
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        self.unit_setup.entries = entries;
        let mut out = self.publish_caps(&[]);
        self.update_snapshot(now);
        if let Some(result) = recovered {
            out.extend(self.handle(result, now));
        }
        Ok(out)
    }

    /// Retained `system` + HA discovery after the capability set changed;
    /// `removed` sensors get their discovery entity deleted.
    fn publish_caps(&self, removed: &[SensorId]) -> Vec<Outbound> {
        let mut out = vec![Outbound::json(topics::system(&self.unit), &self.system, true)];
        if let Some(prefix) = &self.cfg.ha_prefix {
            out.extend(crate::ha::discovery(prefix, &self.system));
            out.extend(
                removed
                    .iter()
                    .map(|id| crate::ha::remove_sensor(prefix, &self.unit, *id)),
            );
        }
        out
    }

    fn update_snapshot(&self, now: Now) {
        if let Ok(mut snap) = self.snapshot.write() {
            snap.system = Some(self.system.clone());
            snap.unit_id = self.unit.clone();
            snap.ts = now.ts();
            snap.alerts = self.alerts.iter().map(|(k, a)| (key(k), a.clone())).collect();
            snap.light_hours_total = self.persisted.light_hours_total;
        }
    }

    // ---- shutdown ----------------------------------------------------------

    /// SIGTERM: pump and dosers off, light left as-is, state saved, offline.
    pub fn shutdown(&mut self, now: Now) -> Vec<Outbound> {
        info!("shutting down: pump off, light left as-is");
        let mut out = Vec::new();
        let stop = ActuatorCommand {
            on: Some(false),
            ..Default::default()
        };
        if self.system.caps.actuators.contains(&ActuatorId::Pump) {
            let _ = self.pump.request(&stop, self.env, now.instant);
            self.apply_pump(0.0, now);
            out.extend(self.publish_actuator(ActuatorId::Pump, now));
        }
        for id in self.doses.keys().copied().collect::<Vec<_>>() {
            if let Some(g) = self.doses.get_mut(&id) {
                let _ = g.request(&stop, now.epoch_s);
            }
            self.apply_dose(id, false, now);
            out.extend(self.publish_actuator(id, now));
        }
        if let Some(l) = &self.light {
            l.finish();
        }
        self.account_light_hours(now);
        self.save_state(now);
        out.push(Outbound::retained(topics::availability(&self.unit), "offline"));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hal_core::{Caps, Limits, UnitModel, CONTRACT_VERSION};

    // Phase 1: guard against transient ranger dropouts during camera capture.
    // These tests intentionally exercise the existing alert state machine
    // without changing the live pump interlock or calibration.
    #[test]
    fn water_alert_ignores_isolated_missing_round_on_wet_tank() {
        let mut alert = WaterAlert::default();
        alert.observe(Some(8.0), 16.0);
        for _ in 0..8 {
            alert.observe(None, 16.0);
            assert!(!alert.active, "one missing round must not alarm on a wet tank");
            alert.observe(Some(8.0), 16.0);
        }
    }

    #[test]
    fn water_alert_requires_sustained_loss_when_last_level_is_safe() {
        let mut alert = WaterAlert::default();
        alert.observe(Some(8.0), 16.0);
        for _ in 0..(WATER_RAISE_AT - 1) {
            alert.observe(None, 16.0);
            assert!(!alert.active);
        }
        alert.observe(None, 16.0);
        assert!(alert.active);
        assert_eq!(alert.detail, "water level sensor unavailable");
    }

    #[test]
    fn water_alert_keeps_confirmed_low_water_detail_during_one_missing_round() {
        let mut alert = WaterAlert::default();
        alert.observe(Some(17.0), 16.0);
        assert!(alert.active);
        alert.observe(None, 16.0);
        assert!(alert.active);
        assert!(
            alert.detail.contains("water distance"),
            "one missed ranger sample must not disguise confirmed low water"
        );
    }

    #[test]
    fn water_alert_distinguishes_low_water_from_sensor_loss() {
        let mut alert = WaterAlert::default();
        alert.observe(Some(8.0), 16.0);
        alert.observe(Some(16.5), 16.0);
        assert!(alert.active, "a trusted low level must alert immediately");
        assert!(alert.detail.contains("water distance"));
        for _ in 0..WATER_WINDOW {
            alert.observe(Some(8.0), 16.0);
        }
        assert!(!alert.active, "a complete window of good levels clears the alert");
        assert!(alert.detail.is_empty());
    }

    fn system(actuators: Vec<ActuatorId>) -> SystemInfo {
        SystemInfo {
            contract: CONTRACT_VERSION,
            unit_id: "u1".into(),
            model: "sim".into(),
            board: None,
            hal_version: "0.1.0".into(),
            caps: Caps {
                sensors: vec![
                    SensorId::AirTemp,
                    SensorId::PcbTemp,
                    SensorId::WaterDistance,
                    SensorId::WaterLevelPct,
                ],
                actuators,
                cameras: vec![],
            },
            unit_model: None,
            limits: Limits {
                pump_max_run_s: 900,
                pump_max_duty: 100.0,
                water_low_cm: Some(16.0),
                ..Limits::default()
            },
        }
    }

    fn cfg(ha: bool) -> EngineConfig {
        EngineConfig {
            telemetry_interval: Duration::from_secs(10),
            light_fade: Duration::from_millis(800),
            // Tests that start without a level want an immediate, full-power run.
            // Production default_duty is 30 % with a 1.5 s ramp (see the ramp_* tests).
            pump: PumpLimits {
                default_duty: 100.0,
                soft_start_ms: 0,
                ..PumpLimits::default()
            },
            dosing: DoseLimits {
                enabled: true,
                ..DoseLimits::default()
            },
            button_pump_run_s: 300,
            ha_prefix: ha.then(|| "homeassistant".to_owned()),
            dry_grace_bounds: (300, 5000),
            pi_throttled: None,
            app_tune: AppTune::default(),
        }
    }

    struct Rig {
        engine: Engine,
        world: hal_sim::Shared,
        now: Now,
        snapshot: SharedSnapshot,
        dir: std::path::PathBuf,
        /// 100 ms steps taken by [`step`].
        steps: u64,
    }

    /// 100 ms as main.rs runs it: the guard's fast read, and a tick every second.
    fn step(r: &mut Rig) -> Vec<Outbound> {
        r.now.advance(PUMP_SAMPLE_EVERY);
        r.steps += 1;
        if r.steps % 10 == 0 {
            r.engine.tick(r.now)
        } else {
            r.engine.pump_watch(r.now)
        }
    }

    fn rig(actuators: Vec<ActuatorId>, ha: bool, tag: &str) -> Rig {
        let world = hal_sim::world();
        let mut registry = Registry::default();
        for id in [
            SensorId::AirTemp,
            SensorId::PcbTemp,
            SensorId::WaterDistance,
            SensorId::WaterLevelPct,
        ] {
            registry.add_sensor(Box::new(hal_sim::SimSensor::new(id, world.clone())));
        }
        for a in &actuators {
            registry.add_actuator(Box::new(hal_sim::SimActuator::new(*a, world.clone())));
        }
        let dir = std::env::temp_dir().join(format!("hald-engine-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let snapshot: SharedSnapshot = Arc::default();
        let engine = Engine::new(
            system(actuators),
            cfg(ha),
            registry,
            None,
            Some(StateFile::new(&dir)),
            snapshot.clone(),
        );
        Rig {
            engine,
            world,
            now: Now {
                instant: Instant::now(),
                epoch_s: 1_793_419_043,
                frac: Duration::ZERO,
            },
            snapshot,
            dir,
            steps: 0,
        }
    }

    fn topics_of(out: &[Outbound]) -> Vec<&str> {
        out.iter().map(|o| o.topic.as_str()).collect()
    }
    fn payload(out: &[Outbound], topic: &str) -> serde_json::Value {
        let o = out
            .iter()
            .rev()
            .find(|o| o.topic == topic)
            .unwrap_or_else(|| panic!("no {topic}"));
        serde_json::from_str(&o.payload).unwrap()
    }
    fn on(level: Option<f64>, duration_s: Option<u64>) -> ActuatorCommand {
        ActuatorCommand {
            on: Some(true),
            level,
            duration_s,
            soft_start_ms: None,
        }
    }
    fn off() -> ActuatorCommand {
        ActuatorCommand {
            on: Some(false),
            ..Default::default()
        }
    }

    #[test]
    fn boot_publishes_system_states_alerts_discovery_and_telemetry() {
        let mut r = rig(vec![ActuatorId::Light, ActuatorId::Pump], true, "boot");
        let out = r.engine.boot(r.now);
        let t = topics_of(&out);
        assert_eq!(t[0], "thryve/u1/system");
        assert!(t
            .iter()
            .any(|x| x.starts_with("homeassistant/light/u1_light/config")));
        assert!(t.contains(&"thryve/u1/actuator/light/state"));
        assert!(t.contains(&"thryve/u1/ha/light/state"));
        assert!(t.contains(&"thryve/u1/actuator/pump/state"));
        for k in ["water_low", "pump_fault", "over_temp", "camera_missing"] {
            assert!(t.contains(&format!("thryve/u1/alert/{k}").as_str()), "{k}");
        }
        assert!(t.contains(&"thryve/u1/sensor/air_temp"));
        assert!(t.contains(&"thryve/u1/sensor/water_level_pct"));
        assert_eq!(payload(&out, "thryve/u1/alert/water_low")["active"], false);
        assert_eq!(payload(&out, "thryve/u1/system")["unitId"], "u1");
        // Retained flags.
        assert!(out
            .iter()
            .filter(|o| o.topic.starts_with("thryve/u1/alert/"))
            .all(|o| o.retain));
        assert!(out
            .iter()
            .filter(|o| o.topic.starts_with("thryve/u1/sensor/"))
            .all(|o| !o.retain));
        let snap = r.snapshot.read().unwrap();
        assert_eq!(snap.sensors.len(), 4);
        assert_eq!(snap.actuators.len(), 2);
        assert_eq!(snap.alerts.len(), 4);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn light_commands_apply_persist_and_mirror() {
        let mut r = rig(vec![ActuatorId::Light], true, "light");
        r.engine.boot(r.now);
        let out = r.engine.handle(
            Inbound::ActuatorSet(ActuatorId::Light, on(Some(60.0), None)),
            r.now,
        );
        assert_eq!(payload(&out, "thryve/u1/actuator/light/state")["level"], 60.0);
        assert_eq!(
            out.iter()
                .find(|o| o.topic.ends_with("ha/light/brightness/state"))
                .unwrap()
                .payload,
            "60"
        );
        assert_eq!(r.world.lock().unwrap().light_level, 60.0);
        // Over-range clamps; `on` without level restores the last level.
        r.engine.handle(
            Inbound::ActuatorSet(ActuatorId::Light, on(Some(500.0), None)),
            r.now,
        );
        assert_eq!(r.engine.light_level, 100.0);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Light, off()), r.now);
        assert_eq!(r.world.lock().unwrap().light_level, 0.0);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Light, on(None, None)), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/light/state")["level"], 100.0);
        // Empty command is a no-op state publish.
        let out = r.engine.handle(
            Inbound::ActuatorSet(ActuatorId::Light, ActuatorCommand::default()),
            r.now,
        );
        assert_eq!(payload(&out, "thryve/u1/actuator/light/state")["on"], true);
        // Persisted and restored by a fresh engine on the same state dir.
        let saved = StateFile::new(&r.dir).load();
        assert_eq!(saved.light_level, 100.0);
        let mut registry = Registry::default();
        registry.add_actuator(Box::new(hal_sim::SimActuator::new(
            ActuatorId::Light,
            r.world.clone(),
        )));
        r.world.lock().unwrap().light_level = 0.0;
        let mut e2 = Engine::new(
            system(vec![ActuatorId::Light]),
            cfg(false),
            registry,
            None,
            Some(StateFile::new(&r.dir)),
            Arc::default(),
        );
        e2.boot(r.now);
        assert_eq!(r.world.lock().unwrap().light_level, 100.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn pump_runs_only_through_the_guard_and_ends_on_deadline() {
        let mut r = rig(vec![ActuatorId::Pump], false, "pump");
        r.engine.boot(r.now);
        let out = r.engine.handle(
            Inbound::ActuatorSet(ActuatorId::Pump, on(Some(150.0), Some(20))),
            r.now,
        );
        let st = payload(&out, "thryve/u1/actuator/pump/state");
        assert_eq!(st["on"], true);
        assert_eq!(st["level"], 100.0, "clamped to max duty");
        assert_eq!(st["remainingS"], 20);
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        assert!(
            topics_of(&out).iter().all(|t| !t.starts_with("thryve/u1/ha/")),
            "no HA mirror without prefix"
        );
        r.now.advance(Duration::from_secs(21));
        let out = r.engine.tick(r.now);
        let st = payload(&out, "thryve/u1/actuator/pump/state");
        assert_eq!(st["on"], false);
        assert!(st["fault"].is_null());
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    /// A rig whose pump runs to full power with a 1 s soft start, and a 30 % default.
    fn ramp_rig(tag: &str) -> Rig {
        let mut r = rig(vec![ActuatorId::Pump], false, tag);
        r.engine.cfg.pump = PumpLimits {
            default_duty: 30.0,
            soft_start_ms: 1000,
            ..PumpLimits::default()
        };
        r.engine.pump = PumpGuard::new(r.engine.cfg.pump.clone());
        r.engine.boot(r.now);
        r
    }

    #[test]
    fn a_start_ramps_the_driver_up_to_its_level_while_reporting_its_target() {
        let mut r = ramp_rig("ramp");
        let out = r.engine.handle(
            Inbound::ActuatorSet(ActuatorId::Pump, on(Some(100.0), Some(60))),
            r.now,
        );
        let st = payload(&out, "thryve/u1/actuator/pump/state");
        assert_eq!(st["level"], 100.0, "full power when asked for: the cap is 100");
        let pump = |r: &Rig| r.world.lock().unwrap().pump_level;
        let first = pump(&r);
        assert!(first > 0.0 && first < 30.0, "starts gently, at {first}");
        assert!(r.engine.pump_ramp_due(r.now).is_some());
        let mut last = first;
        for _ in 0..19 {
            r.now.advance(PUMP_RAMP_STEP);
            r.engine.step_pump_ramp(r.now);
            assert!(pump(&r) > last, "climbs every step");
            last = pump(&r);
        }
        r.now.advance(PUMP_RAMP_STEP);
        r.engine.step_pump_ramp(r.now);
        assert_eq!(pump(&r), 100.0);
        assert_eq!(
            r.engine.pump_ramp_due(r.now),
            None,
            "no more wakes once it's there"
        );
        assert_eq!(r.engine.pump_sample().duty, 100.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_start_without_a_level_keeps_30_and_one_may_turn_its_ramp_off() {
        let mut r = ramp_rig("ramp-default");
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["level"], 30.0);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, off()), r.now);
        let straight = ActuatorCommand {
            soft_start_ms: Some(0),
            ..on(Some(80.0), Some(60))
        };
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, straight), r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 80.0, "no ramp: straight on");
        assert_eq!(r.engine.pump_ramp_due(r.now), None);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_stop_mid_ramp_lands_at_once_and_the_ramp_never_restarts_it() {
        let mut r = ramp_rig("ramp-stop");
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        r.now.advance(Duration::from_millis(300));
        r.engine.step_pump_ramp(r.now);
        assert!(r.world.lock().unwrap().pump_level > 0.0);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, off()), r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        for _ in 0..30 {
            r.now.advance(PUMP_RAMP_STEP);
            r.engine.step_pump_ramp(r.now);
            assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        }
        assert_eq!(r.engine.pump_ramp_due(r.now), None);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_dry_tank_mid_ramp_still_refuses_and_trips() {
        let mut r = ramp_rig("ramp-dry");
        // A longer ramp, so the trip still lands while it's climbing.
        r.engine.cfg.pump.soft_start_ms = 10_000;
        r.engine.pump = PumpGuard::new(r.engine.cfg.pump.clone());
        r.world.lock().unwrap().water_distance_cm = 150.0;
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0, "refused: never ramps");
        r.engine.step_pump_ramp(r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        r.world.lock().unwrap().water_distance_cm = 8.0;
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        assert!(r.world.lock().unwrap().pump_level > 0.0);
        r.world.lock().unwrap().water_distance_cm = 150.0;
        // The ranger is read once a second; the first low reading starts the count,
        // and the next (1 s later, past LEVEL_CONFIRM) trips it, still mid-ramp.
        r.now.advance(Duration::from_secs(1));
        r.engine.tick(r.now);
        r.now.advance(Duration::from_secs(1));
        r.engine.tick(r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0, "the trip lands mid-ramp");
        r.now.advance(PUMP_RAMP_STEP);
        r.engine.step_pump_ramp(r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn dry_tank_refuses_trips_latches_and_acknowledge_clears() {
        let mut r = rig(vec![ActuatorId::Pump], false, "dry");
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        // Drain the tank past the threshold; once it has stayed low for DRY_CONFIRM, the guard trips.
        r.world.lock().unwrap().water_distance_cm = 17.0;
        r.now.advance(Duration::from_secs(10));
        let first = r.engine.tick(r.now);
        assert_eq!(
            r.world.lock().unwrap().pump_level,
            100.0,
            "one low read is not enough"
        );
        assert_eq!(payload(&first, "thryve/u1/alert/water_low")["active"], true);
        r.now.advance(hal_core::safety::DRY_CONFIRM);
        let out = r.engine.tick(r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        let st = payload(&out, "thryve/u1/actuator/pump/state");
        assert_eq!(st["fault"], "dry-run");
        // The trip raises its alert at once, between telemetry rounds.
        assert_eq!(payload(&out, "thryve/u1/alert/pump_fault")["active"], true);
        // Refill: still latched, start refused, and the refusal is visible in state.
        r.world.lock().unwrap().water_distance_cm = 7.0;
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["fault"], "dry-run");
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        let out = r.engine.handle(Inbound::AlertAck(AlertKind::PumpFault), r.now);
        assert!(payload(&out, "thryve/u1/actuator/pump/state")["fault"].is_null());
        assert_eq!(payload(&out, "thryve/u1/alert/pump_fault")["active"], false);
        // A window of good readings clears the water alert, and only then may it start.
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        let mut cleared = None;
        for _ in 0..WATER_WINDOW {
            r.now.advance(Duration::from_secs(10));
            cleared = r
                .engine
                .tick(r.now)
                .into_iter()
                .find(|o| o.topic == "thryve/u1/alert/water_low");
        }
        assert!(cleared.unwrap().payload.contains(r#""active":false"#));
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_dry_run_clears_itself_once_the_water_reads_good_for_a_window() {
        let mut r = rig(vec![ActuatorId::Pump], false, "dry-clears");
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        r.world.lock().unwrap().water_distance_cm = 17.0;
        r.now.advance(Duration::from_secs(10));
        r.engine.tick(r.now);
        r.now.advance(hal_core::safety::DRY_CONFIRM);
        r.engine.tick(r.now);
        assert_eq!(r.engine.pump.fault(), Some("dry-run"));
        // Topped off: still latched until a whole window has read good, then clear without an ack.
        r.world.lock().unwrap().water_distance_cm = 7.0;
        let mut last = Vec::new();
        for i in 0..WATER_WINDOW {
            assert_eq!(r.engine.pump.fault(), Some("dry-run"), "round {i}");
            r.now.advance(Duration::from_secs(10));
            last = r.engine.tick(r.now);
        }
        assert_eq!(r.engine.pump.fault(), None);
        assert!(payload(&last, "thryve/u1/actuator/pump/state")["fault"].is_null());
        assert_eq!(payload(&last, "thryve/u1/alert/pump_fault")["active"], false);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    /// A pump with the current guard on, and the INA219's three quantities unless `monitor` is false.
    fn current_rig(tag: &str, monitor: bool) -> Rig {
        let mut r = rig(vec![ActuatorId::Pump], false, tag);
        r.engine = current_engine(&r, current_cfg(), monitor);
        r
    }

    fn current_cfg() -> EngineConfig {
        let mut c = cfg(false);
        // The sim draws 0.5 A wet at 100 % and a quarter of that pulling air.
        c.pump.dry_current_a = Some(0.15);
        c
    }

    /// An engine over the rig's world and state dir, as after a restart.
    fn current_engine(r: &Rig, c: EngineConfig, monitor: bool) -> Engine {
        let mut sys = system(vec![ActuatorId::Pump]);
        let mut registry = Registry::default();
        let mut ids = sys.caps.sensors.clone();
        if monitor {
            ids.extend([SensorId::PumpV, SensorId::PumpA, SensorId::PumpW]);
        }
        for id in &ids {
            registry.add_sensor(Box::new(hal_sim::SimSensor::new(*id, r.world.clone())));
        }
        registry.add_actuator(Box::new(hal_sim::SimActuator::new(
            ActuatorId::Pump,
            r.world.clone(),
        )));
        sys.caps.sensors = ids;
        Engine::new(
            sys,
            c,
            registry,
            None,
            Some(StateFile::new(&r.dir)),
            r.snapshot.clone(),
        )
    }

    fn grace(ms: u64) -> Inbound {
        Inbound::PumpGuard(PumpGuardCommand {
            dry_grace_ms: Some(ms),
            ..Default::default()
        })
    }

    #[test]
    fn the_app_sets_the_grace_within_hal_toml_bounds_and_it_survives_a_restart() {
        let mut r = current_rig("grace", true);
        let out = r.engine.boot(r.now);
        let limits = &payload(&out, "thryve/u1/system")["limits"];
        assert_eq!(limits["pumpDryGuard"], "both");
        assert_eq!(
            (
                &limits["pumpDryGraceMs"],
                &limits["pumpDryGraceMinMs"],
                &limits["pumpDryGraceMaxMs"]
            ),
            (
                &serde_json::json!(1000),
                &serde_json::json!(300),
                &serde_json::json!(5000)
            )
        );
        // In bounds it's taken as asked; out of them, held to the nearer bound, never refused.
        for (asked, got) in [(1200, 1200), (10, 300), (60_000, 5000), (2500, 2500)] {
            let out = r.engine.handle(grace(asked), r.now);
            let sys = payload(&out, "thryve/u1/system");
            assert_eq!(sys["limits"]["pumpDryGraceMs"], got, "asked {asked}");
            assert!(out.iter().all(|o| o.topic != "thryve/u1/system" || o.retain));
            assert_eq!(r.engine.pump.limits().dry_grace_ms, got);
        }
        let snap = r.snapshot.read().unwrap().system.clone().unwrap();
        assert_eq!(snap.limits.pump_dry_grace_ms, Some(2500));
        // The guard goes by it: a dry intake trips 0.3 s past a 2.5 s grace.
        r.world.lock().unwrap().intake_dry = true;
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        let mut tripped = None;
        for n in 1..=40 {
            step(&mut r);
            if r.world.lock().unwrap().pump_level == 0.0 {
                tripped = Some(n * 100);
                break;
            }
        }
        assert_eq!(tripped, Some(2800));
        // Restarted, hald uses the grace it kept, without waiting on core.
        let again = current_engine(&r, current_cfg(), true);
        assert_eq!(again.pump.limits().dry_grace_ms, 2500);
        assert_eq!(again.system.limits.pump_dry_grace_ms, Some(2500));
        // hal.toml's bounds outrank what was kept: narrowed, the kept grace is held to them.
        let mut narrow = current_cfg();
        narrow.dry_grace_bounds = (300, 2000);
        let held = current_engine(&r, narrow, true);
        assert_eq!(held.pump.limits().dry_grace_ms, 2000);
        assert_eq!(held.system.limits.pump_dry_grace_max_ms, Some(2000));
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn the_app_sets_the_dry_guard_and_tank_sampling_within_bounds() {
        let mut r = current_rig("guard-set", true);
        let _ = r.engine.boot(r.now);
        let cmd = PumpGuardCommand {
            dry_guard: Some(DryGuard::Current),
            water_low_cm: Some(16.0),
            pump_dry_current_a: Some(0.33),
            dry_level_absent_ms: Some(1),
            ..Default::default()
        };
        let out = r.engine.handle(Inbound::PumpGuard(cmd), r.now);
        let limits = &payload(&out, "thryve/u1/system")["limits"];
        assert_eq!(limits["pumpDryGuard"], "current");
        assert_eq!(limits["pumpDryGuardAsked"], "current");
        assert_eq!(limits["waterLowCm"], 16.0);
        assert_eq!(limits["pumpDryCurrentA"], 0.33);
        // 1 ms is held to the 3 s floor.
        assert_eq!(limits["pumpDryLevelAbsentMs"], 3_000);
        let out = r.engine.handle(
            Inbound::TankSensor(TankSensorCommand {
                distance_samples: Some(99),
                distance_gap_ms: Some(80),
                distance_timeout_ms: Some(80),
            }),
            r.now,
        );
        let limits = &payload(&out, "thryve/u1/system")["limits"];
        assert_eq!(limits["distanceSamples"], 15);
        assert_eq!(limits["distanceGapMs"], 80);
        assert_eq!(limits["distanceTimeoutMs"], 80);
        // Restarted, the clamped values survive.
        let again = current_engine(&r, current_cfg(), true);
        assert_eq!(again.pump.limits().dry_guard, DryGuard::Current);
        assert_eq!(again.pump.limits().dry_current_a, Some(0.33));
        assert_eq!(again.pump.limits().dry_level_absent_ms, 3_000);
        assert_eq!(again.system.limits.distance_samples, Some(15));
        assert_eq!(again.system.limits.distance_gap_ms, Some(80));
        // Current without a monitor falls back to level and says why.
        let fallback = current_engine(&r, current_cfg(), false);
        assert_eq!(fallback.pump.limits().dry_guard, DryGuard::Level);
        assert_eq!(
            fallback.system.limits.pump_dry_guard_asked,
            Some(DryGuard::Current)
        );
        assert!(
            fallback
                .system
                .limits
                .pump_dry_guard_why
                .as_deref()
                .is_some_and(|s| s.to_lowercase().contains("current")),
            "{:?}",
            fallback.system.limits.pump_dry_guard_why
        );
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn current_mode_still_refuses_a_trusted_low_tank_and_reports_itself() {
        let mut r = rig(vec![ActuatorId::Pump], false, "mode-current");
        let mut c = current_cfg();
        c.pump.dry_guard = DryGuard::Current;
        r.engine = current_engine(&r, c, true);
        r.world.lock().unwrap().water_distance_cm = 17.0;
        let out = r.engine.boot(r.now);
        assert_eq!(
            payload(&out, "thryve/u1/system")["limits"]["pumpDryGuard"],
            "current"
        );
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(30))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        assert_eq!(
            r.world.lock().unwrap().pump_level,
            0.0,
            "a trusted low tank still refuses a start"
        );
        // Asked for current with no monitor, it runs on the tank level instead,
        // but keeps the asked current cutoff so the app can show it.
        let mut c = current_cfg();
        c.pump.dry_guard = DryGuard::Current;
        let fallback = current_engine(&r, c, false);
        assert_eq!(fallback.system.limits.pump_dry_guard, Some(DryGuard::Level));
        assert_eq!(fallback.pump.limits().dry_current_a, Some(0.15));
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_pump_pulling_air_stops_on_its_current_names_it_and_clears_like_a_dry_run() {
        let mut r = current_rig("air", true);
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        // Wet, it runs on.
        for _ in 0..120 {
            assert!(!topics_of(&step(&mut r)).contains(&"thryve/u1/actuator/pump/state"));
        }
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        // The intake comes out of the water: the tank still reads full, the current falls.
        r.world.lock().unwrap().intake_dry = true;
        let mut tripped = None;
        for n in 1..=50 {
            let out = step(&mut r);
            if r.world.lock().unwrap().pump_level == 0.0 {
                tripped = Some((n * 100, out));
                break;
            }
        }
        let (after, out) = tripped.expect("the current guard never tripped");
        // The first low read comes 100 ms in, then 0.3 s of them.
        assert_eq!(after, 400, "tripped {after} ms after the intake went dry");
        let why = "dry-run: pump drew 0.12 A, below 0.15 A for 0.3 s: it's pulling air";
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["fault"], why);
        let alert = payload(&out, "thryve/u1/alert/pump_fault");
        assert_eq!(alert["active"], true);
        assert_eq!(alert["detail"], format!("pump: {why}"));
        assert!(!r.engine.water.active, "the tank reads full throughout");
        // Same latch as a level dry-run: refused until the water has read good for a
        // window, though here the window starts at the trip, as the tank was full all along.
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        let mut cleared = None;
        for s in 1..=(2 * WATER_WINDOW as u64 * 10) {
            r.now.advance(Duration::from_secs(1));
            r.engine.tick(r.now);
            if r.engine.pump.fault().is_none() {
                cleared = Some(s);
                break;
            }
        }
        let cleared = cleared.expect("the dry-run never cleared");
        assert!((60..=70).contains(&cleared), "cleared {cleared} s after the trip");
        assert_eq!(r.engine.dry_hold_until, None);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    /// Runs the rig in 100 ms steps until the pump stops: how long after the start, and the last publishes.
    fn run_until_stopped(r: &mut Rig, steps: u64) -> Option<(u64, Vec<Outbound>)> {
        (1..=steps).find_map(|n| {
            let out = step(r);
            (r.world.lock().unwrap().pump_level == 0.0).then(|| (n * 100, out))
        })
    }

    #[test]
    fn a_sagging_supply_stops_the_pump_past_the_grace_and_waits_for_a_person() {
        let mut r = current_rig("brownout", true);
        let out = r.engine.boot(r.now);
        let limits = &payload(&out, "thryve/u1/system")["limits"];
        assert_eq!(limits["pumpBrownoutV"], 10.8);
        assert_eq!(limits["pumpBrownoutMs"], 300);
        assert_eq!(limits["pumpBrownoutPi"], false);
        // A healthy run sees 12.1 V and runs on.
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(r.engine.env.supply_v, Some(12.3), "read idle, before the start");
        step(&mut r);
        assert_eq!(
            r.engine.env.supply_v,
            Some(12.1),
            "read with the current, every 100 ms"
        );
        let (ended, _) = run_until_stopped(&mut r, 60).expect("the run ends");
        assert_eq!(ended + 100, 5000, "on its deadline");
        assert_eq!(r.engine.pump.fault(), None);
        // The supply sags under the pump: past the 1 s grace, 0.3 s of it stops the pump.
        r.world.lock().unwrap().supply_sag_v = Some(10.2);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        let (after, out) = run_until_stopped(&mut r, 50).expect("the brown-out guard never tripped");
        assert_eq!(after, 1300);
        let why = "brown-out: supply fell to 10.2 V for 0.3 s";
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["fault"], why);
        assert_eq!(
            payload(&out, "thryve/u1/alert/pump_fault")["detail"],
            format!("pump: {why}")
        );
        // Unlike a dry-run it doesn't clear itself on a full tank: it waits for an acknowledge.
        r.world.lock().unwrap().supply_sag_v = None;
        for _ in 0..(2 * WATER_WINDOW as u64 * 10) {
            r.now.advance(Duration::from_secs(1));
            r.engine.tick(r.now);
        }
        assert_eq!(r.engine.pump.fault(), Some(why));
        r.engine.handle(Inbound::AlertAck(AlertKind::PumpFault), r.now);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(30))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn without_a_pump_monitor_the_supply_isnt_judged_and_isnt_reported() {
        let r = current_rig("brownout-bare", false);
        assert_eq!(r.engine.pump.limits().brownout_v, None);
        assert_eq!(r.engine.system.limits.pump_brownout_v, None);
        assert_eq!(r.engine.system.limits.pump_brownout_ms, Some(300));
        let mut c = current_cfg();
        c.pump.brownout_v = None;
        let off = current_engine(&r, c, true);
        assert_eq!(off.system.limits.pump_brownout_v, None);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn the_pis_under_voltage_flag_stops_the_pump_when_it_can_be_read() {
        let r0 = current_rig("pi-flag", true);
        let flag = r0.dir.join("get_throttled");
        std::fs::create_dir_all(&r0.dir).unwrap();
        std::fs::write(&flag, "0\n").unwrap();
        let mut c = current_cfg();
        c.pi_throttled = Some(flag.clone());
        let mut r = Rig {
            engine: current_engine(&r0, c.clone(), true),
            ..r0
        };
        assert_eq!(r.engine.system.limits.pump_brownout_pi, Some(true));
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        // Clear, it runs on.
        for _ in 0..30 {
            step(&mut r);
        }
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        std::fs::write(&flag, "50005\n").unwrap();
        let (after, out) = run_until_stopped(&mut r, 50).expect("the Pi's flag never tripped it");
        // Read once a second: the second read in a row that says so trips it.
        assert!(
            (1000..=2100).contains(&after),
            "tripped {after} ms after the flag went up"
        );
        let fault = payload(&out, "thryve/u1/actuator/pump/state")["fault"].clone();
        assert_eq!(fault, "brown-out: the Pi reported under-voltage for 1 s");
        // A flag that can't be read leaves the guard without it, and says so.
        c.pi_throttled = Some(r.dir.join("missing"));
        let without = current_engine(&r, c, true);
        assert_eq!(without.system.limits.pump_brownout_pi, Some(false));
        assert_eq!(without.cfg.pi_throttled, None);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn acknowledging_a_current_trip_lets_the_pump_run_at_once() {
        let mut r = current_rig("air-ack", true);
        r.engine.boot(r.now);
        r.world.lock().unwrap().intake_dry = true;
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        for _ in 0..10 {
            r.now.advance(Duration::from_secs(1));
            r.engine.tick(r.now);
        }
        assert!(r.engine.pump.fault().is_some_and(|f| f.contains("pulling air")));
        assert!(r.engine.dry_hold_until.is_some());
        r.world.lock().unwrap().intake_dry = false;
        let out = r.engine.handle(Inbound::AlertAck(AlertKind::PumpFault), r.now);
        assert_eq!(payload(&out, "thryve/u1/alert/pump_fault")["active"], false);
        assert_eq!(r.engine.dry_hold_until, None);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(30))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn without_a_pump_monitor_the_current_guard_is_off() {
        let mut r = current_rig("no-monitor", false);
        assert_eq!(r.engine.pump.limits().dry_guard, DryGuard::Level);
        assert_eq!(r.engine.pump.limits().dry_current_a, Some(0.15));
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        r.world.lock().unwrap().intake_dry = true;
        for _ in 0..30 {
            r.now.advance(Duration::from_secs(1));
            r.engine.tick(r.now);
        }
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        assert_eq!(r.engine.pump.fault(), None);
        assert!(current_rig("with-monitor", true)
            .engine
            .pump
            .limits()
            .dry_current_a
            .is_some());
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_pump_sample_reads_the_monitor_and_leaves_gaps_for_what_is_missing() {
        let mut r = current_rig("sample", true);
        r.engine.boot(r.now);
        assert!(!r.engine.pump_on(r.now));
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        assert!(r.engine.pump_on(r.now));
        let s = r.engine.pump_sample();
        assert_eq!((s.duty, s.v, s.a), (100.0, Some(12.1), Some(0.5)));
        assert!(s.w.is_some());
        let mut bare = current_rig("sample-bare", false);
        let s = bare.engine.pump_sample();
        assert_eq!((s.v, s.a, s.w), (None, None, None));
        let _ = std::fs::remove_dir_all(&r.dir);
        let _ = std::fs::remove_dir_all(&bare.dir);
    }

    #[test]
    fn fast_reads_open_on_a_start_and_close_two_seconds_after_the_stop() {
        let mut r = current_rig("watch", true);
        r.engine.boot(r.now);
        assert_eq!(r.engine.pump_watch_due(r.now), None);
        assert!(r.engine.pump_watch(r.now).is_empty());
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(3))), r.now);
        assert_eq!(
            r.engine.pump_watch_due(r.now),
            Some(r.now.instant + PUMP_SAMPLE_EVERY)
        );
        // Not due yet: nothing happens.
        assert!(r.engine.pump_watch(r.now).is_empty());
        let mut stopped = None;
        for _ in 0..40 {
            let out = step(&mut r);
            if out
                .iter()
                .any(|o| o.topic == "thryve/u1/actuator/pump/state" && o.payload.contains(r#""on":false"#))
            {
                stopped = Some(r.steps);
                break;
            }
            assert_eq!(r.engine.env.pump_current_a, Some(0.5));
        }
        // The 3 s run ends on its deadline, not up to a tick late.
        assert_eq!(stopped, Some(30));
        // The current goes on being read for 2 s, then the reads stop.
        for _ in 31..50 {
            step(&mut r);
            assert!(r.engine.pump_watch_due(r.now).is_some(), "{} steps", r.steps);
        }
        assert_eq!(r.engine.env.pump_current_a, Some(0.0));
        step(&mut r);
        assert_eq!(r.engine.pump_watch_due(r.now), None);
        r.world.lock().unwrap().pump_level = 30.0;
        step(&mut r);
        assert_eq!(r.engine.env.pump_current_a, Some(0.0), "no reads past the tail");
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn telemetry_goes_out_on_its_interval_whether_or_not_the_pump_runs() {
        let mut r = current_rig("cadence", true);
        r.engine.boot(r.now);
        // (telemetry rounds, readings the fast reads published) over 30 s.
        let rounds = |r: &mut Rig| {
            let (mut rounds, mut fast) = (0, 0);
            for _ in 0..300 {
                let out = step(r);
                let readings = out
                    .iter()
                    .filter(|o| o.topic.starts_with("thryve/u1/sensor/"))
                    .count();
                if r.steps % 10 != 0 {
                    fast += readings;
                } else if readings > 0 {
                    rounds += 1;
                }
            }
            (rounds, fast)
        };
        assert_eq!(rounds(&mut r), (3, 0));
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        assert_eq!(rounds(&mut r), (3, 0));
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_tank_running_low_stops_the_pump_on_its_second_trusted_reading() {
        let mut r = rig(vec![ActuatorId::Pump], false, "level-fast");
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        for _ in 0..25 {
            step(&mut r);
        }
        r.world.lock().unwrap().water_distance_cm = 17.0;
        let mut tripped = None;
        for n in 1..=40 {
            let out = step(&mut r);
            if r.world.lock().unwrap().pump_level == 0.0 {
                tripped = Some((n, out));
                break;
            }
        }
        let (n, out) = tripped.expect("never tripped");
        // The ranger is read once a second: the first low reading at 0.5 s, the second a second on.
        assert_eq!(n, 15, "tripped {n} steps after the tank went low");
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["fault"], "dry-run");
        assert_eq!(payload(&out, "thryve/u1/alert/pump_fault")["active"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    /// The sim pump, but a stop can be made to fail.
    struct StuckPump {
        inner: hal_sim::SimActuator,
        stuck: Arc<std::sync::atomic::AtomicBool>,
    }

    impl hal_core::device::Actuator for StuckPump {
        fn id(&self) -> ActuatorId {
            ActuatorId::Pump
        }
        fn probe(&mut self) -> Result<(), hal_core::device::DeviceError> {
            self.inner.probe()
        }
        fn set_level(&mut self, level: f64) -> Result<(), hal_core::device::DeviceError> {
            if level == 0.0 && self.stuck.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(hal_core::device::DeviceError::Bus("stuck".into()));
            }
            self.inner.set_level(level)
        }
        fn level(&self) -> f64 {
            self.inner.level()
        }
    }

    #[test]
    fn a_stop_the_driver_refuses_latches_a_fault_and_is_retried_until_it_takes() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let mut r = rig(vec![ActuatorId::Pump], false, "stuck");
        let stuck = Arc::new(AtomicBool::new(false));
        let mut registry = Registry::default();
        for id in [
            SensorId::AirTemp,
            SensorId::PcbTemp,
            SensorId::WaterDistance,
            SensorId::WaterLevelPct,
        ] {
            registry.add_sensor(Box::new(hal_sim::SimSensor::new(id, r.world.clone())));
        }
        registry.add_actuator(Box::new(StuckPump {
            inner: hal_sim::SimActuator::new(ActuatorId::Pump, r.world.clone()),
            stuck: stuck.clone(),
        }));
        r.engine = Engine::new(
            system(vec![ActuatorId::Pump]),
            cfg(false),
            registry,
            None,
            Some(StateFile::new(&r.dir)),
            r.snapshot.clone(),
        );
        r.engine.boot(r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(60))), r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        stuck.store(true, Ordering::Relaxed);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, off()), r.now);
        let why = "stop-failed: the pump driver refused a stop: bus error: stuck";
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["fault"], why);
        let alert = payload(&out, "thryve/u1/alert/pump_fault");
        assert_eq!(alert["active"], true);
        // Retried on every read while it won't take; the pump is still on.
        for _ in 0..15 {
            step(&mut r);
            assert!(r.engine.pump_watch_due(r.now).is_some());
        }
        assert_eq!(r.world.lock().unwrap().pump_level, 100.0);
        // Acknowledged too soon: the next refused stop latches it again.
        r.engine.handle(Inbound::AlertAck(AlertKind::PumpFault), r.now);
        step(&mut r);
        assert_eq!(r.engine.pump.fault(), Some(why));
        stuck.store(false, Ordering::Relaxed);
        let out = step(&mut r);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["fault"], why);
        // Stopped, but still latched for a person: no restart until acknowledged.
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        r.engine.handle(Inbound::AlertAck(AlertKind::PumpFault), r.now);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    fn water_rounds(a: &mut WaterAlert, rounds: &[Option<f64>]) -> Vec<bool> {
        rounds
            .iter()
            .map(|d| {
                a.observe(*d, 16.0);
                a.active
            })
            .collect()
    }

    #[test]
    fn a_low_reading_raises_the_water_alert_at_once_and_it_needs_a_clean_window_to_clear() {
        let mut a = WaterAlert::default();
        water_rounds(&mut a, &[Some(7.0)]);
        assert!(!a.active);
        water_rounds(&mut a, &[Some(150.0)]);
        assert!(a.active);
        assert_eq!(a.detail, "water distance 150.0 cm ≥ 16.0 cm");
        let held = water_rounds(&mut a, &[Some(7.0); WATER_WINDOW]);
        assert_eq!(held, [true, true, true, true, true, false]);
        assert_eq!(a.detail, "");
    }

    #[test]
    fn a_lost_reading_raises_the_water_alert_only_when_they_pile_up() {
        let mut a = WaterAlert::default();
        water_rounds(&mut a, &[Some(7.0); WATER_WINDOW]);
        // A dropout now and then on a full tank is not low water.
        let blips = [
            None,
            Some(7.0),
            Some(7.0),
            None,
            Some(7.0),
            Some(7.0),
            None,
            Some(7.0),
        ];
        assert!(!water_rounds(&mut a, &blips).contains(&true));
        // Two missed rounds on a wet tank (~20 s) are not enough; three (~30 s) are.
        water_rounds(&mut a, &[None, None]);
        assert!(!a.active);
        water_rounds(&mut a, &[None]);
        assert!(a.active);
        assert_eq!(a.detail, "water level sensor unavailable");
    }

    #[test]
    fn a_full_tank_stream_with_drops_a_gap_and_a_short_stray_does_not_raise() {
        let mut a = WaterAlert::default();
        // Trusted distances after the median fix; None is the 22 s gap or the
        // rejected 3.67 cm short stray. Cutoff 16 cm, surface ~8 cm.
        let rounds: &[Option<f64>] = &[
            Some(8.07),
            Some(8.09),
            Some(8.05),
            Some(8.11),
            Some(8.04),
            Some(8.10),
            Some(8.08),
            Some(8.07),
            Some(8.08), // 04:14:36 thin, now trusted
            Some(8.06), // 04:14:47
            None,       // 04:14:57 missing round
            Some(8.06), // 04:15:09
            Some(8.07),
            Some(8.09),
            Some(8.05),
            Some(8.10),
            Some(8.08), // 04:16:03
            None,       // 04:16:14 short stray rejected
            Some(8.07),
        ];
        let raised = water_rounds(&mut a, rounds);
        assert!(!raised.contains(&true), "raised {raised:?}");
        assert!(!a.active);
        assert_eq!(a.detail, "");
    }

    #[test]
    fn a_ranger_with_the_tank_out_holds_the_water_alert_instead_of_flapping() {
        let mut a = WaterAlert::default();
        let flapping = [
            None,
            Some(9.0),
            None,
            Some(150.0),
            None,
            Some(4.0),
            None,
            None,
            Some(9.0),
        ]
        .repeat(5);
        assert!(!water_rounds(&mut a, &flapping).contains(&false));
        // Held across a stray good reading, the detail stays the last bad one.
        assert_eq!(a.detail, "water level sensor unavailable");
    }

    /// A ranger on stray echoes: under the limit, but too few pings answered.
    struct StrayEchoes;

    impl hal_core::device::Sensor for StrayEchoes {
        fn id(&self) -> SensorId {
            SensorId::WaterDistance
        }
        fn probe(&mut self) -> Result<(), hal_core::device::DeviceError> {
            Ok(())
        }
        fn read(&mut self) -> Result<Reading, hal_core::device::DeviceError> {
            let mut r = Reading::new(9.0, "cm");
            r.quality = Quality::Suspect;
            Ok(r)
        }
    }

    #[test]
    fn suspect_readings_never_clear_the_water_alert_but_the_guard_still_sees_them() {
        let mut registry = Registry::default();
        registry.add_sensor(Box::new(StrayEchoes));
        let mut e = Engine::new(system(vec![]), cfg(false), registry, None, None, Arc::default());
        let mut now = Now {
            instant: Instant::now(),
            epoch_s: 1_793_419_043,
            frac: Duration::ZERO,
        };
        e.boot(now);
        for _ in 0..WATER_WINDOW * 3 {
            now.advance(Duration::from_secs(10));
            e.tick(now);
        }
        assert!(e.water.active);
        assert_eq!(e.water.detail, "water level sensor unavailable");
        assert_eq!(e.env.water_distance_cm, Some(9.0));
    }

    #[test]
    fn a_capture_only_excuses_the_first_missing_wet_round() {
        let mut a = WaterAlert::default();
        water_rounds(&mut a, &[Some(7.0); WATER_WINDOW]);
        a.observe_with_camera(None, 16.0, true);
        assert!(!a.active);
        assert_eq!(a.misses, 0);
        assert!(!a.all_good(), "a skipped round is not recovery evidence");
        for _ in 0..WATER_RAISE_AT {
            a.observe_with_camera(None, 16.0, true);
        }
        assert!(a.active, "a busy camera cannot hide sustained sensor loss");
        assert_eq!(a.detail, "water level sensor unavailable");
    }

    #[test]
    fn captures_do_not_hide_confirmed_low_water_or_a_boot_failure() {
        let mut a = WaterAlert::default();
        a.observe_with_camera(None, 16.0, true);
        assert!(a.active);
        water_rounds(&mut a, &[Some(7.0); WATER_WINDOW]);
        a.observe_with_camera(Some(17.0), 16.0, true);
        assert!(a.active);
        a.observe_with_camera(None, 16.0, true);
        assert!(a.detail.contains("17.0 cm"));
    }

    #[test]
    fn a_silent_ranger_at_boot_raises_the_water_alert_straight_away() {
        let mut a = WaterAlert::default();
        assert_eq!(water_rounds(&mut a, &[None]), [true]);
    }

    #[test]
    fn a_held_water_alert_refuses_a_start_on_a_stray_good_reading() {
        let mut r = rig(vec![ActuatorId::Pump], false, "held");
        r.engine.boot(r.now);
        r.world.lock().unwrap().water_distance_cm = 150.0;
        r.now.advance(Duration::from_secs(10));
        let out = r.engine.tick(r.now);
        assert_eq!(payload(&out, "thryve/u1/alert/water_low")["active"], true);
        r.world.lock().unwrap().water_distance_cm = 7.0;
        r.now.advance(Duration::from_secs(10));
        let out = r.engine.tick(r.now);
        assert!(!topics_of(&out).contains(&"thryve/u1/alert/water_low"));
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn a_unit_with_the_water_interlock_off_has_no_water_alert_to_hold() {
        let mut r = rig(vec![ActuatorId::Pump], false, "nolimit");
        r.engine.cfg.pump.water_low_cm = None;
        r.engine.pump = PumpGuard::new(r.engine.cfg.pump.clone());
        r.world.lock().unwrap().water_distance_cm = 150.0;
        let out = r.engine.boot(r.now);
        assert!(!topics_of(&out).contains(&"thryve/u1/alert/water_low"));
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, Some(5))), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], true);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    /// The fmt layer and policy filter as main.rs builds them, into a buffer.
    fn quiet_log(run: impl FnOnce()) -> String {
        use std::io::Write;
        use std::sync::Mutex;
        use tracing_subscriber::layer::{Layer, SubscriberExt};

        #[derive(Clone, Default)]
        struct Buf(Arc<Mutex<Vec<u8>>>);
        impl Write for Buf {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let buf = Buf::default();
        let sink = buf.clone();
        let policy = Some(crate::recording::RecordingPolicy::new(
            "/nonexistent/recording-policy.json",
        ));
        let layer = tracing_subscriber::fmt::layer()
            .with_writer(move || sink.clone())
            .with_filter(crate::recording::log_filter(policy));
        tracing::subscriber::with_default(tracing_subscriber::registry().with(layer), run);
        let out = buf.0.lock().unwrap();
        String::from_utf8_lossy(&out).into_owned()
    }

    /// tracing caches per log line, process-wide, whether anyone wants it, and tests running
    /// beside this one can leave a line switched off. So the scenario gets a process to itself.
    #[test]
    fn quiet_logging_keeps_pump_faults_refusals_and_alerts_and_drops_the_routine() {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "engine::tests::quiet_log_scenario", "--ignored"])
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success() && stdout.contains("1 passed"), "{stdout}");
    }

    #[test]
    #[ignore = "run in its own process by the test above"]
    fn quiet_log_scenario() {
        let mut r = rig(vec![ActuatorId::Pump], false, "quiet");
        r.engine.boot(r.now);
        let log = quiet_log(|| {
            r.engine
                .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
            r.world.lock().unwrap().water_distance_cm = 17.0;
            r.now.advance(Duration::from_secs(10));
            r.engine.tick(r.now);
            r.now.advance(hal_core::safety::DRY_CONFIRM);
            r.engine.tick(r.now);
            r.engine
                .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        });
        assert!(log.contains("pump stopped by guard"), "{log}");
        assert!(log.contains("alert raised"), "{log}");
        assert!(log.contains("pump command refused"), "{log}");
        assert!(!log.contains("pump run accepted"), "{log}");
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    /// A rig with fades on, stepped by hand: `frames` moves its clock 20 ms at a time.
    struct Fading {
        r: Rig,
        clock: Arc<std::sync::Mutex<Instant>>,
    }

    impl Fading {
        fn new(tag: &str) -> Self {
            let r = rig(vec![ActuatorId::Light, ActuatorId::Pump], false, tag);
            let clock = Arc::new(std::sync::Mutex::new(Instant::now()));
            let reads = clock.clone();
            r.engine
                .light
                .as_ref()
                .unwrap()
                .step_by_hand(move || *reads.lock().unwrap());
            Self { r, clock }
        }
        fn set(&mut self, level: f64) -> Vec<Outbound> {
            self.r.engine.handle(
                Inbound::ActuatorSet(ActuatorId::Light, on(Some(level), None)),
                self.r.now,
            )
        }
        fn level(&self) -> f64 {
            self.r.world.lock().unwrap().light_level
        }
        /// The level after each of `n` frames.
        fn frames(&mut self, n: usize) -> Vec<f64> {
            (0..n)
                .map(|_| {
                    *self.clock.lock().unwrap() += Duration::from_millis(20);
                    self.r.engine.light.as_ref().unwrap().step();
                    self.level()
                })
                .collect()
        }
    }

    impl Drop for Fading {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.r.dir);
        }
    }

    #[test]
    fn a_light_change_fades_while_state_reports_the_target_once() {
        let mut f = Fading::new("fade");
        f.r.engine.boot(f.r.now);
        let out = f.set(60.0);
        assert_eq!(payload(&out, "thryve/u1/actuator/light/state")["level"], 60.0);
        assert_eq!(f.level(), 0.0, "nothing lands before the first frame");
        assert_eq!(
            StateFile::new(&f.r.dir).load().light_level,
            60.0,
            "the target, once"
        );
        let saved = std::fs::metadata(f.r.dir.join("state.json"))
            .unwrap()
            .modified()
            .unwrap();
        let levels = f.frames(40);
        assert!(levels.windows(2).all(|w| w[1] >= w[0]), "{levels:?}");
        assert!(
            levels.iter().filter(|l| **l > 0.0 && **l < 60.0).count() > 10,
            "{levels:?}"
        );
        assert_eq!(f.level(), 60.0);
        assert_eq!(
            std::fs::metadata(f.r.dir.join("state.json"))
                .unwrap()
                .modified()
                .unwrap(),
            saved,
            "no write per step"
        );
    }

    #[test]
    fn a_new_command_mid_fade_goes_on_from_where_the_light_is() {
        let mut f = Fading::new("fade-retarget");
        f.r.engine.boot(f.r.now);
        f.set(100.0);
        let here = *f.frames(20).last().unwrap();
        f.set(10.0);
        let after = f.frames(1)[0];
        assert!((after - here).abs() < 2.0, "{here} then {after}");
        f.frames(40);
        assert_eq!(f.level(), 10.0);
    }

    #[test]
    fn off_mid_fade_reaches_exactly_zero() {
        let mut f = Fading::new("fade-off");
        f.r.engine.boot(f.r.now);
        f.set(100.0);
        f.frames(10);
        f.r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Light, off()), f.r.now);
        f.frames(40);
        assert_eq!(f.level(), 0.0);
    }

    #[test]
    fn frequent_small_changes_track_smoothly_and_repeats_dont_restart_the_fade() {
        let mut f = Fading::new("fade-small");
        f.r.engine.boot(f.r.now);
        f.set(50.0);
        f.frames(40);
        let mut levels = Vec::new();
        for step in 1..=10 {
            f.set(50.0 + f64::from(step));
            levels.extend(f.frames(5));
        }
        assert!(
            levels.windows(2).all(|w| w[1] >= w[0] && w[1] - w[0] < 1.0),
            "{levels:?}"
        );
        assert_eq!(f.level(), 60.0);
        // Asking again for where it's already headed mustn't push the end back.
        f.set(100.0);
        f.frames(20);
        f.set(100.0);
        f.frames(20);
        assert_eq!(f.level(), 100.0);
    }

    #[test]
    fn boot_restores_the_light_exactly_without_a_fade() {
        let mut f = Fading::new("fade-boot");
        StateFile::new(&f.r.dir)
            .save(&Persisted {
                light_level: 70.0,
                ..Default::default()
            })
            .unwrap();
        let persisted = StateFile::new(&f.r.dir).load();
        f.r.engine.persisted = persisted;
        f.r.engine.boot(f.r.now);
        assert_eq!(f.level(), 70.0);
        assert_eq!(f.r.engine.light.as_ref().unwrap().step(), None);
    }

    #[test]
    fn with_fading_off_a_change_lands_at_once() {
        let mut c = cfg(false);
        c.light_fade = Duration::ZERO;
        let world = hal_sim::world();
        let mut registry = Registry::default();
        registry.add_actuator(Box::new(hal_sim::SimActuator::new(
            ActuatorId::Light,
            world.clone(),
        )));
        let mut e = Engine::new(
            system(vec![ActuatorId::Light]),
            c,
            registry,
            None,
            None,
            Arc::default(),
        );
        e.start_light_fades();
        let now = Now::real();
        e.boot(now);
        e.handle(Inbound::ActuatorSet(ActuatorId::Light, on(Some(35.0), None)), now);
        assert_eq!(world.lock().unwrap().light_level, 35.0);
    }

    #[test]
    fn a_shutdown_mid_fade_lands_the_light_on_its_saved_target() {
        let mut f = Fading::new("fade-shutdown");
        f.r.engine.boot(f.r.now);
        f.set(80.0);
        f.frames(5);
        f.r.engine.handle(Inbound::Shutdown, f.r.now);
        assert_eq!(f.level(), 80.0);
        assert_eq!(StateFile::new(&f.r.dir).load().light_level, 80.0);
    }

    /// A light that refuses writes while `broken` is set.
    struct Flaky(Arc<std::sync::atomic::AtomicBool>);

    impl hal_core::device::Actuator for Flaky {
        fn id(&self) -> ActuatorId {
            ActuatorId::Light
        }
        fn probe(&mut self) -> Result<(), hal_core::device::DeviceError> {
            Ok(())
        }
        fn set_level(&mut self, _: f64) -> Result<(), hal_core::device::DeviceError> {
            if self.0.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(hal_core::device::DeviceError::Timeout);
            }
            Ok(())
        }
        fn level(&self) -> f64 {
            0.0
        }
    }

    #[test]
    fn a_light_that_wont_write_reports_a_fault_once_and_clears_it() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let broken = Arc::new(AtomicBool::new(false));
        let mut registry = Registry::default();
        registry.add_actuator(Box::new(Flaky(broken.clone())));
        let mut e = Engine::new(
            system(vec![ActuatorId::Light]),
            cfg(false),
            registry,
            None,
            None,
            Arc::default(),
        );
        let mut now = Now {
            instant: Instant::now(),
            epoch_s: 1_793_419_043,
            frac: Duration::ZERO,
        };
        e.boot(now);
        broken.store(true, Ordering::Relaxed);
        let out = e.handle(Inbound::ActuatorSet(ActuatorId::Light, on(Some(50.0), None)), now);
        assert_eq!(
            payload(&out, "thryve/u1/actuator/light/state")["fault"],
            "light driver write failed"
        );
        now.advance(Duration::from_secs(1));
        let out = e.tick(now);
        assert_eq!(
            payload(&out, "thryve/u1/actuator/light/state")["fault"],
            "light driver write failed"
        );
        now.advance(Duration::from_secs(1));
        assert!(!topics_of(&e.tick(now)).contains(&"thryve/u1/actuator/light/state"));
        broken.store(false, Ordering::Relaxed);
        e.handle(Inbound::ActuatorSet(ActuatorId::Light, on(Some(60.0), None)), now);
        now.advance(Duration::from_secs(1));
        let out = e.tick(now);
        assert!(payload(&out, "thryve/u1/actuator/light/state")["fault"].is_null());
    }

    #[test]
    fn a_fade_leaves_the_pump_guard_alone() {
        let mut f = Fading::new("fade-pump");
        f.r.engine.boot(f.r.now);
        f.set(100.0);
        f.r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), f.r.now);
        assert_eq!(f.r.world.lock().unwrap().pump_level, 100.0);
        f.r.world.lock().unwrap().water_distance_cm = 17.0;
        f.r.now.advance(Duration::from_secs(10));
        f.r.engine.tick(f.r.now);
        f.r.now.advance(hal_core::safety::DRY_CONFIRM);
        f.r.engine.tick(f.r.now);
        assert_eq!(f.r.world.lock().unwrap().pump_level, 0.0, "tripped mid-fade");
        assert_eq!(f.r.engine.pump.fault(), Some("dry-run"));
        f.frames(40);
        assert_eq!(f.level(), 100.0);
    }

    #[test]
    fn over_temperature_raises_the_alert_and_refuses_the_pump() {
        let mut r = rig(vec![ActuatorId::Pump], false, "hot");
        r.engine.boot(r.now);
        r.world.lock().unwrap().pcb_temp_c = 40.0;
        r.now.advance(Duration::from_secs(10));
        let out = r.engine.tick(r.now);
        let a = payload(&out, "thryve/u1/alert/over_temp");
        assert_eq!(a["active"], true);
        assert!(a["detail"].as_str().unwrap().contains("40.0"));
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        // Cooling clears it on the next telemetry round only (no spam in between).
        r.world.lock().unwrap().pcb_temp_c = 30.0;
        r.now.advance(Duration::from_secs(1));
        assert!(!topics_of(&r.engine.tick(r.now)).contains(&"thryve/u1/alert/over_temp"));
        r.now.advance(Duration::from_secs(10));
        let out = r.engine.tick(r.now);
        assert_eq!(payload(&out, "thryve/u1/alert/over_temp")["active"], false);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    struct Hot(bool);
    impl BinarySensor for Hot {
        fn name(&self) -> &str {
            "over_temp"
        }
        fn probe(&mut self) -> Result<(), hal_core::DeviceError> {
            Ok(())
        }
        fn is_active(&mut self) -> Result<bool, hal_core::DeviceError> {
            Ok(self.0)
        }
    }

    #[test]
    fn board_alert_line_counts_as_over_temperature() {
        let world = hal_sim::world();
        let mut registry = Registry::default();
        registry.add_sensor(Box::new(hal_sim::SimSensor::new(
            SensorId::WaterDistance,
            world.clone(),
        )));
        registry.add_sensor(Box::new(hal_sim::SimSensor::new(
            SensorId::PcbTemp,
            world.clone(),
        )));
        registry.add_actuator(Box::new(hal_sim::SimActuator::new(
            ActuatorId::Pump,
            world.clone(),
        )));
        let mut e = Engine::new(
            system(vec![ActuatorId::Pump]),
            cfg(false),
            registry,
            Some(Box::new(Hot(true))),
            None,
            Arc::default(),
        );
        let now = Now::real();
        let out = e.boot(now);
        let a = payload(&out, "thryve/u1/alert/over_temp");
        assert_eq!(a["active"], true);
        assert_eq!(a["detail"], "board alert line asserted");
        e.handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), now);
        assert_eq!(world.lock().unwrap().pump_level, 0.0);
    }

    #[test]
    fn telemetry_publishes_on_change_or_interval_and_on_boot() {
        let mut r = rig(vec![], false, "telemetry");
        r.engine.boot(r.now);
        // Nothing changed, interval not elapsed → quiet tick.
        r.now.advance(Duration::from_secs(1));
        assert!(topics_of(&r.engine.tick(r.now))
            .iter()
            .all(|t| !t.starts_with("thryve/u1/sensor/")));
        // Interval elapsed with identical values → republished anyway.
        r.now.advance(Duration::from_secs(10));
        let out = r.engine.tick(r.now);
        assert!(topics_of(&out).contains(&"thryve/u1/sensor/air_temp"));
        // Forced interval, but a changed value must publish even before the interval.
        r.now.advance(Duration::from_secs(10));
        r.world.lock().unwrap().air_temp_c = 30.0;
        let out = r.engine.tick(r.now);
        assert_eq!(payload(&out, "thryve/u1/sensor/air_temp")["value"], 30.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn button_toggles_light_runs_pump_and_acknowledges() {
        let mut r = rig(vec![ActuatorId::Light, ActuatorId::Pump], false, "button");
        r.engine.boot(r.now);
        let out = r.engine.handle(Inbound::Button(ButtonPress::Single), r.now);
        assert_eq!(payload(&out, "thryve/u1/event/button")["press"], "single");
        assert!(!out[0].retain);
        assert_eq!(r.world.lock().unwrap().light_level, 100.0);
        r.engine.handle(Inbound::Button(ButtonPress::Single), r.now);
        assert_eq!(r.world.lock().unwrap().light_level, 0.0);
        let out = r.engine.handle(Inbound::Button(ButtonPress::Double), r.now);
        let st = payload(&out, "thryve/u1/actuator/pump/state");
        assert_eq!(st["on"], true);
        assert_eq!(st["remainingS"], 300);
        // Second double press stops it.
        r.engine.handle(Inbound::Button(ButtonPress::Double), r.now);
        assert_eq!(r.world.lock().unwrap().pump_level, 0.0);
        // Long press acknowledges a latched fault.
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        r.world.lock().unwrap().water_distance_cm = 18.0;
        r.now.advance(Duration::from_secs(10));
        r.engine.tick(r.now);
        r.now.advance(hal_core::safety::DRY_CONFIRM);
        r.engine.tick(r.now);
        assert_eq!(r.engine.pump.fault(), Some("dry-run"));
        r.engine.handle(Inbound::Button(ButtonPress::Long), r.now);
        assert_eq!(r.engine.pump.fault(), None);
        // The setup hold is only reported; core opens the Wi-Fi hotspot.
        let out = r.engine.handle(Inbound::Button(ButtonPress::Setup), r.now);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].payload, r#"{"press":"setup"}"#);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn dosing_goes_through_the_dose_guard_and_persists_its_ledger() {
        let mut r = rig(vec![ActuatorId::Dose1], false, "dose");
        r.engine.boot(r.now);
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Dose1, on(None, Some(3))), r.now);
        let st = payload(&out, "thryve/u1/actuator/dose_1/state");
        assert_eq!(st["on"], true);
        assert_eq!(st["remainingS"], 3);
        assert_eq!(r.world.lock().unwrap().dose_level[0], 100.0);
        r.now.advance(Duration::from_secs(4));
        let out = r.engine.tick(r.now);
        assert_eq!(payload(&out, "thryve/u1/actuator/dose_1/state")["on"], false);
        assert_eq!(r.world.lock().unwrap().dose_level[0], 0.0);
        let saved = StateFile::new(&r.dir).load();
        assert_eq!(saved.doses["dose_1"].doses, 1);
        // Exhaust the lockout (default 4 doses) → dose_fault alert names the doser.
        for _ in 0..3 {
            r.engine
                .handle(Inbound::ActuatorSet(ActuatorId::Dose1, on(None, Some(1))), r.now);
            r.now.advance(Duration::from_secs(2));
            r.engine.tick(r.now);
        }
        let out = r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Dose1, on(None, Some(1))), r.now);
        let st = payload(&out, "thryve/u1/actuator/dose_1/state");
        assert_eq!(st["on"], false);
        assert_eq!(st["fault"], "lockout");
        let df = &r.engine.alerts[&AlertKind::DoseFault];
        assert!(df.active && df.detail.contains("dose_1: lockout"), "{df:?}");
        assert!(r.snapshot.read().unwrap().alerts["dose_fault"].active);
        assert!(!r.engine.alerts[&AlertKind::PumpFault].active);
        // Acknowledging the pump fault leaves the dosing lockout latched.
        let out = r.engine.handle(Inbound::AlertAck(AlertKind::PumpFault), r.now);
        assert!(!out.iter().any(|o| o.topic == "thryve/u1/actuator/dose_1/state"));
        assert!(r.engine.alerts[&AlertKind::DoseFault].active);
        let out = r.engine.handle(Inbound::AlertAck(AlertKind::DoseFault), r.now);
        assert!(payload(&out, "thryve/u1/actuator/dose_1/state")["fault"].is_null());
        assert_eq!(payload(&out, "thryve/u1/alert/dose_fault")["active"], false);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    fn devices_rig(tag: &str) -> Rig {
        let r = rig(vec![], true, tag);
        let world = r.world.clone();
        let stock = SensorEntry {
            kind: "ina219".into(),
            addr: Some(0x40),
            pin: None,
            trigger: None,
            echo: None,
            optional: false,
            active_low: None,
        };
        let Rig {
            engine,
            world: w,
            now,
            snapshot,
            dir,
            ..
        } = r;
        let engine = engine.with_devices(Devices {
            entries: Devices::from_boot(&[(stock, None)], &[]),
            user: Vec::new(),
            factory: Some(Box::new(crate::kinds::SimFactory(world))),
            overlay: Some(Overlay::new(&dir)),
        });
        Rig {
            engine,
            world: w,
            now,
            snapshot,
            dir,
            steps: 0,
        }
    }

    fn dev(op: DeviceOp, kind: &str, addr: u16) -> Inbound {
        Inbound::Devices(DeviceCommand {
            request_id: format!("{op:?}-{kind}-{addr}"),
            op,
            kind: kind.into(),
            addr,
        })
    }

    #[test]
    fn a_probe_added_from_the_app_goes_live_and_persists() {
        let mut r = devices_rig("dev-add");
        r.engine.boot(r.now);
        let out = r.engine.handle(dev(DeviceOp::Add, "ezo_ph", 0x63), r.now);
        let res = payload(&out, "thryve/u1/devices/result");
        assert_eq!(
            (res["ok"].as_bool(), res["requestId"].as_str()),
            (Some(true), Some("Add-ezo_ph-99"))
        );
        assert!(payload(&out, "thryve/u1/system")["caps"]["sensors"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("ph")));
        assert!(topics_of(&out).contains(&"homeassistant/sensor/u1_ph/config"));
        let inv = payload(&out, "thryve/u1/devices");
        let added = inv["sensors"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["kind"] == "ezo_ph")
            .unwrap();
        assert_eq!(
            (
                added["source"].as_str(),
                added["status"].as_str(),
                added["addr"].as_u64()
            ),
            (Some("user"), Some("ready"), Some(0x63))
        );
        assert_eq!(inv["addable"].as_array().unwrap().len(), 3);
        // Persisted for the next boot, and readings flow on the next tick.
        assert_eq!(Overlay::new(&r.dir).load().len(), 1);
        r.now.advance(Duration::from_secs(11));
        assert!(topics_of(&r.engine.tick(r.now)).contains(&"thryve/u1/sensor/ph"));
        assert!(r
            .snapshot
            .read()
            .unwrap()
            .system
            .as_ref()
            .is_some_and(|s| s.caps.sensors.contains(&SensorId::Ph)));
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn unsafe_or_conflicting_changes_are_refused_and_change_nothing() {
        let mut r = devices_rig("dev-refuse");
        r.engine.boot(r.now);
        r.engine.handle(dev(DeviceOp::Add, "ezo_ph", 0x63), r.now);
        for (cmd, why) in [
            (
                dev(DeviceOp::Add, "ezo_ph", 0x65),
                "a ph sensor is already installed",
            ),
            (
                dev(DeviceOp::Add, "ezo_ec", 0x63),
                "0x63 is already used by pH probe",
            ),
            (
                dev(DeviceOp::Add, "ezo_ec", 0x40),
                "already used by Pump power monitor",
            ),
            (dev(DeviceOp::Add, "ezo_ec", 0x05), "outside 0x08–0x77"),
            (dev(DeviceOp::Add, "pct2075", 0x48), "can't be added from the app"),
            (
                dev(DeviceOp::Remove, "ina219", 0x40),
                "built-in sensors come from hal.toml",
            ),
            (dev(DeviceOp::Remove, "ezo_ec", 0x64), "no ezo_ec sensor at 0x64"),
        ] {
            let out = r.engine.handle(cmd, r.now);
            let res = payload(&out, "thryve/u1/devices/result");
            assert_eq!(res["ok"], false);
            assert!(res["detail"].as_str().unwrap().contains(why), "{why}: {res}");
            assert!(!topics_of(&out).contains(&"thryve/u1/system"), "{why}");
        }
        assert_eq!(Overlay::new(&r.dir).load().len(), 1);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn removing_a_probe_retires_its_entity_and_calibration() {
        let mut r = devices_rig("dev-remove");
        r.engine.boot(r.now);
        r.engine.handle(dev(DeviceOp::Add, "ezo_ec", 0x64), r.now);
        let out = r.engine.handle(dev(DeviceOp::Remove, "ezo_ec", 0x64), r.now);
        assert_eq!(payload(&out, "thryve/u1/devices/result")["ok"], true);
        let ha = out
            .iter()
            .find(|o| o.topic == "homeassistant/sensor/u1_ec/config" && o.payload.is_empty())
            .expect("empty retained config deletes the HA entity");
        assert!(ha.retain);
        assert!(!payload(&out, "thryve/u1/system")["caps"]["sensors"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("ec")));
        assert!(Overlay::new(&r.dir).load().is_empty());
        let out = r.engine.handle(
            Inbound::Calibrate(
                SensorId::Ec,
                CalibrationCommand {
                    point: hal_core::CalibrationPoint::Dry,
                    value: None,
                },
            ),
            r.now,
        );
        assert_eq!(payload(&out, "thryve/u1/sensor/ec/calibration")["ok"], false);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn without_a_factory_runtime_changes_are_refused_and_nothing_is_addable() {
        let mut r = rig(vec![], false, "dev-nofactory");
        let boot = r.engine.boot(r.now);
        assert!(payload(&boot, "thryve/u1/devices")["addable"]
            .as_array()
            .unwrap()
            .is_empty());
        let out = r.engine.handle(dev(DeviceOp::Add, "ezo_ph", 0x63), r.now);
        assert!(payload(&out, "thryve/u1/devices/result")["detail"]
            .as_str()
            .unwrap()
            .contains("can't add sensors at runtime"));
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn calibration_reaches_the_probe_and_publishes_a_retained_result() {
        use hal_core::CalibrationPoint;
        let mut r = rig(vec![], false, "cal");
        r.engine
            .registry
            .add_sensor(Box::new(hal_sim::SimSensor::new(SensorId::Ph, r.world.clone())));
        r.engine.boot(r.now);
        let cmd = |point, value| CalibrationCommand { point, value };
        let out = r.engine.handle(
            Inbound::Calibrate(SensorId::Ph, cmd(CalibrationPoint::Mid, Some(7.0))),
            r.now,
        );
        let o = out
            .iter()
            .find(|o| o.topic == "thryve/u1/sensor/ph/calibration")
            .unwrap();
        assert!(o.retain);
        let v: serde_json::Value = serde_json::from_str(&o.payload).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["points"], 1);
        assert_eq!(v["point"], "mid");
        // Missing value → refused by the probe, reported, nothing stored.
        let out = r.engine.handle(
            Inbound::Calibrate(SensorId::Ph, cmd(CalibrationPoint::Low, None)),
            r.now,
        );
        let v = payload(&out, "thryve/u1/sensor/ph/calibration");
        assert_eq!(v["ok"], false);
        assert!(v["points"].is_null());
        assert!(v["detail"].as_str().unwrap().contains("reference value"));
        assert_eq!(r.world.lock().unwrap().cal_points[0], 1);
        // No such probe configured.
        let out = r.engine.handle(
            Inbound::Calibrate(SensorId::Ec, cmd(CalibrationPoint::Dry, None)),
            r.now,
        );
        let v = payload(&out, "thryve/u1/sensor/ec/calibration");
        assert_eq!(v["ok"], false);
        assert_eq!(v["detail"], "no ec sensor configured");
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn disabled_dosing_refuses_silently_in_state() {
        let world = hal_sim::world();
        let mut registry = Registry::default();
        registry.add_actuator(Box::new(hal_sim::SimActuator::new(
            ActuatorId::Dose2,
            world.clone(),
        )));
        let mut c = cfg(false);
        c.dosing.enabled = false;
        let mut e = Engine::new(
            system(vec![ActuatorId::Dose2]),
            c,
            registry,
            None,
            None,
            Arc::default(),
        );
        let now = Now::real();
        e.boot(now);
        let out = e.handle(Inbound::ActuatorSet(ActuatorId::Dose2, on(None, None)), now);
        assert_eq!(payload(&out, "thryve/u1/actuator/dose_2/state")["on"], false);
        assert_eq!(world.lock().unwrap().dose_level[1], 0.0);
    }

    #[test]
    fn unknown_actuator_commands_are_ignored() {
        let mut r = rig(vec![ActuatorId::Light], false, "unknown");
        r.engine.boot(r.now);
        assert!(r
            .engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now)
            .is_empty());
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn camera_results_drive_the_camera_missing_alert() {
        let mut r = rig(vec![], false, "camera");
        r.engine.boot(r.now);
        let out = r.engine.handle(
            Inbound::CameraResult {
                name: "upper".into(),
                ok: false,
                detail: "device not present".into(),
            },
            r.now,
        );
        let a = payload(&out, "thryve/u1/alert/camera_missing");
        assert_eq!(a["active"], true);
        assert_eq!(a["detail"], "upper: device not present");
        // Same failure again → no republish.
        assert!(r
            .engine
            .handle(
                Inbound::CameraResult {
                    name: "upper".into(),
                    ok: false,
                    detail: "device not present".into(),
                },
                r.now,
            )
            .is_empty());
        let out = r.engine.handle(
            Inbound::CameraResult {
                name: "upper".into(),
                ok: true,
                detail: String::new(),
            },
            r.now,
        );
        assert_eq!(payload(&out, "thryve/u1/alert/camera_missing")["active"], false);
        // Resync republishes it along with everything else.
        let out = r.engine.handle(Inbound::Resync, r.now);
        assert!(topics_of(&out).contains(&"thryve/u1/alert/camera_missing"));
        assert!(topics_of(&out).contains(&"thryve/u1/system"));
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn shutdown_stops_the_pump_keeps_the_light_and_goes_offline() {
        let mut r = rig(
            vec![ActuatorId::Light, ActuatorId::Pump, ActuatorId::Dose1],
            false,
            "shutdown",
        );
        r.engine.boot(r.now);
        r.engine.handle(
            Inbound::ActuatorSet(ActuatorId::Light, on(Some(50.0), None)),
            r.now,
        );
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Pump, on(None, None)), r.now);
        r.engine
            .handle(Inbound::ActuatorSet(ActuatorId::Dose1, on(None, Some(5))), r.now);
        r.now.advance(Duration::from_secs(3600));
        let out = r.engine.handle(Inbound::Shutdown, r.now);
        let w = r.world.lock().unwrap();
        assert_eq!(w.pump_level, 0.0);
        assert_eq!(w.dose_level[0], 0.0);
        assert_eq!(w.light_level, 50.0);
        drop(w);
        let last = out.last().unwrap();
        assert_eq!(
            (last.topic.as_str(), last.payload.as_str(), last.retain),
            ("thryve/u1/availability", "offline", true)
        );
        assert_eq!(payload(&out, "thryve/u1/actuator/pump/state")["on"], false);
        let saved = StateFile::new(&r.dir).load();
        assert!(
            (saved.light_hours_total - 1.0).abs() < 1e-6,
            "{}",
            saved.light_hours_total
        );
        assert_eq!(saved.light_level, 50.0);
        let _ = std::fs::remove_dir_all(&r.dir);
    }

    #[test]
    fn now_advances_both_clocks_and_formats_ts() {
        let mut n = Now {
            instant: Instant::now(),
            epoch_s: 0,
            frac: Duration::ZERO,
        };
        n.advance(Duration::from_secs(90));
        assert_eq!(n.epoch_s, 90);
        assert_eq!(n.ts(), "1970-01-01T00:01:30Z");
        assert!(Now::real().epoch_s > 1_700_000_000);
        let o = Outbound::json("t", &serde_json::json!({"a": 1}), false);
        assert_eq!(o.payload, r#"{"a":1}"#);
    }

    // ---- unit model --------------------------------------------------------

    /// A camera that answers with its name and how far its stills are turned.
    struct Turned(String, u16);
    impl hal_core::Camera for Turned {
        fn name(&self) -> &str {
            &self.0
        }
        fn capture(&mut self) -> Result<Vec<u8>, hal_core::DeviceError> {
            Ok(format!("{}:{}", self.0, self.1).into_bytes())
        }
    }

    /// Builds [`Turned`] cameras and counts them.
    struct TurnedCameras(Arc<std::sync::atomic::AtomicUsize>);
    impl CameraFactory for TurnedCameras {
        fn build(&self, entry: &CameraEntry) -> Box<dyn hal_core::Camera> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::new(Turned(entry.name.clone(), entry.rotate))
        }
    }

    struct UnitRig {
        rig: Rig,
        cameras: SharedCameras,
        health: CameraHealth,
        built: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl UnitRig {
        fn set(&mut self, model: UnitModel, cameras: Option<&[(&str, u16)]>) -> Vec<Outbound> {
            let cmd = UnitModelCommand {
                request_id: format!("{model:?}"),
                model,
                cameras: cameras.map(|named| {
                    named
                        .iter()
                        .map(|(name, rotate)| hal_core::CameraSetup {
                            name: (*name).into(),
                            rotate: *rotate,
                        })
                        .collect()
                }),
            };
            self.rig.engine.handle(Inbound::UnitModel(cmd), self.rig.now)
        }

        /// What each camera the HTTP server would serve answers with.
        fn stills(&self) -> Vec<String> {
            let live = self.cameras.read().unwrap();
            live.values()
                .map(|cam| String::from_utf8(cam.lock().unwrap().capture().unwrap()).unwrap())
                .collect()
        }

        fn saved(&self) -> Option<Choice> {
            ChoiceFile::new(&self.rig.dir).load()
        }

        fn built(&self) -> usize {
            self.built.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    /// A unit whose hal.toml lists `base`, with no model chosen yet.
    fn unit_rig(tag: &str, base: Vec<CameraEntry>) -> UnitRig {
        let Rig {
            mut engine,
            world,
            now,
            snapshot,
            dir,
            ..
        } = rig(vec![], false, tag);
        let built = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cameras: SharedCameras = Arc::new(RwLock::new(crate::devices::build_cameras(
            &TurnedCameras(Arc::default()),
            &base,
        )));
        let health = CameraHealth::default();
        engine.system.caps.cameras = cameras.read().unwrap().keys().cloned().collect();
        engine.system.unit_model = Some(UnitModelInfo {
            selected: None,
            suggested: Some(UnitModel::Studio2),
            suggested_why: "one camera on the Pi's own USB port, with no hub".into(),
            cameras: crate::unit::setup_of(&base),
        });
        let engine = engine.with_unit(UnitSetup {
            base: base.clone(),
            entries: base,
            file: Some(ChoiceFile::new(&dir)),
            cameras: cameras.clone(),
            factory: Some(Box::new(TurnedCameras(built.clone()))),
            health: health.clone(),
            given_up: Default::default(),
        });
        UnitRig {
            rig: Rig {
                engine,
                world,
                now,
                snapshot,
                dir,
                steps: 0,
            },
            cameras,
            health,
            built,
        }
    }

    fn stock_cameras() -> Vec<CameraEntry> {
        crate::config::Config::default().camera
    }

    #[test]
    fn a_unit_set_up_as_a_studio_has_one_camera_turned_on_its_side() {
        let mut r = unit_rig("unit-studio", stock_cameras());
        r.rig.engine.boot(r.rig.now);
        assert_eq!(r.stills(), ["lower:0", "upper:0"]);

        let out = r.set(UnitModel::Studio2, None);
        let res = payload(&out, "thryve/u1/unit/model/result");
        assert_eq!(
            (
                res["ok"].as_bool(),
                res["requestId"].as_str(),
                res["detail"].as_str()
            ),
            (Some(true), Some("Studio2"), Some(""))
        );
        let sys = payload(&out, "thryve/u1/system");
        assert_eq!(sys["caps"]["cameras"], serde_json::json!(["upper"]));
        assert_eq!(
            sys["unitModel"],
            serde_json::json!({
                "selected": "studio_2",
                "suggested": "studio_2",
                "suggestedWhy": "one camera on the Pi's own USB port, with no hub",
                "cameras": [{ "name": "upper", "rotate": 90 }],
            })
        );
        assert!(out.iter().all(|o| o.topic != "thryve/u1/system" || o.retain));
        // The stills the HTTP server serves follow at once, with no restart.
        assert_eq!(r.stills(), ["upper:90"]);
        let snap = r.rig.snapshot.read().unwrap().system.clone().unwrap();
        assert_eq!(snap.caps.cameras, ["upper"]);
        assert_eq!(snap.unit_model.unwrap().selected, Some(UnitModel::Studio2));
        // And it is kept for the next boot.
        assert_eq!(r.saved().map(|c| c.model), Some(UnitModel::Studio2));
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn going_back_to_a_home_brings_the_second_camera_back_unturned() {
        let mut r = unit_rig("unit-back", stock_cameras());
        r.set(UnitModel::Studio2, None);
        let out = r.set(UnitModel::Home3, None);
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        assert_eq!(r.stills(), ["lower:0", "upper:0"]);
        let sys = payload(&out, "thryve/u1/system");
        assert_eq!(sys["caps"]["cameras"], serde_json::json!(["lower", "upper"]));
        assert_eq!(
            sys["unitModel"]["cameras"],
            serde_json::json!([{ "name": "upper", "rotate": 0 }, { "name": "lower", "rotate": 0 }])
        );
        assert_eq!(sys["unitModel"]["selected"], "home_3");
        assert_eq!(r.saved().map(|c| c.model), Some(UnitModel::Home3));
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn other_sets_up_the_cameras_it_names() {
        let mut r = unit_rig("unit-other", stock_cameras());
        let out = r.set(UnitModel::Other, Some(&[("lower", 180)]));
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        assert_eq!(r.stills(), ["lower:180"]);
        let sys = payload(&out, "thryve/u1/system");
        assert_eq!(
            sys["unitModel"]["cameras"],
            serde_json::json!([{ "name": "lower", "rotate": 180 }])
        );
        assert_eq!(sys["unitModel"]["selected"], "other");

        // A unit with no cameras at all.
        let out = r.set(UnitModel::Other, Some(&[]));
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        assert!(r.stills().is_empty());
        assert_eq!(
            payload(&out, "thryve/u1/system")["caps"]["cameras"],
            serde_json::json!([])
        );
        let saved = r.saved().unwrap();
        assert_eq!((saved.model, saved.cameras), (UnitModel::Other, Some(vec![])));
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_model_that_cant_be_taken_changes_nothing() {
        let mut r = unit_rig("unit-refused", stock_cameras());
        for (model, cameras, why) in [
            (
                UnitModel::Other,
                Some(&[("upper", 45)][..]),
                "rotate must be 0, 90, 180 or 270",
            ),
            (UnitModel::Other, None, "needs its cameras named"),
            (UnitModel::Studio2, Some(&[("upper", 0)][..]), "only \"other\""),
        ] {
            let out = r.set(model, cameras);
            let res = payload(&out, "thryve/u1/unit/model/result");
            assert_eq!(res["ok"], false, "{model:?}");
            assert!(res["detail"].as_str().unwrap().contains(why), "{res}");
            assert_eq!(topics_of(&out), ["thryve/u1/unit/model/result"]);
        }
        assert_eq!(r.stills(), ["lower:0", "upper:0"]);
        assert_eq!(r.rig.engine.system.unit_model.as_ref().unwrap().selected, None);
        assert_eq!(r.rig.engine.system.caps.cameras, ["lower", "upper"]);
        assert_eq!(r.saved(), None);
        assert_eq!(r.built(), 0);
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_camera_in_the_middle_of_a_still_holds_the_model_back() {
        let mut r = unit_rig("unit-busy", stock_cameras());
        let upper = r.cameras.read().unwrap().get("upper").cloned().unwrap();
        let taking = upper.lock().unwrap();
        let out = r.set(UnitModel::Studio2, None);
        let res = payload(&out, "thryve/u1/unit/model/result");
        assert_eq!(res["ok"], false);
        assert_eq!(
            res["detail"],
            "the upper camera is taking a photo; try again in a moment"
        );
        // Nothing was saved or swapped: the lower camera is still there.
        assert_eq!(r.saved(), None);
        assert_eq!(r.cameras.read().unwrap().len(), 2);
        assert_eq!(r.rig.engine.system.caps.cameras, ["lower", "upper"]);
        drop(taking);

        let out = r.set(UnitModel::Studio2, None);
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        assert_eq!(r.stills(), ["upper:90"]);
        // The same camera slot, so a request already waiting on it gets the turned one.
        assert!(Arc::ptr_eq(
            &upper,
            r.cameras.read().unwrap().get("upper").unwrap()
        ));
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_model_with_the_cameras_already_in_place_rebuilds_none() {
        let mut r = unit_rig("unit-same", stock_cameras());
        let upper = r.cameras.read().unwrap().get("upper").cloned().unwrap();
        // Even mid-still: nothing of this camera changes.
        let taking = upper.lock().unwrap();
        let out = r.set(UnitModel::Home3, None);
        drop(taking);
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        assert_eq!(
            payload(&out, "thryve/u1/system")["unitModel"]["selected"],
            "home_3"
        );
        assert_eq!(r.built(), 0);
        assert_eq!(r.stills(), ["lower:0", "upper:0"]);

        // A Home 4.0 has the same two: the model changes, the cameras don't.
        r.set(UnitModel::Home4, None);
        assert_eq!(r.built(), 0);
        assert_eq!(r.saved().map(|c| c.model), Some(UnitModel::Home4));
        // A Studio rebuilds the one it turns and drops the other.
        r.set(UnitModel::Studio2, None);
        assert_eq!(r.built(), 1);
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_hand_written_studio_config_is_left_as_it_is_when_the_model_is_picked() {
        // The one-camera block a Studio owner added to hal.toml before there was a model to pick.
        let mut by_hand = stock_cameras();
        by_hand.truncate(1);
        by_hand[0].rotate = 90;
        let mut r = unit_rig("unit-by-hand", by_hand);
        assert_eq!(r.stills(), ["upper:90"]);
        let out = r.set(UnitModel::Studio2, None);
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        assert_eq!(r.built(), 0);
        assert_eq!(r.stills(), ["upper:90"]);
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_camera_the_unit_gives_up_stops_holding_camera_missing_up() {
        let mut r = unit_rig("unit-missing", stock_cameras());
        r.rig.engine.boot(r.rig.now);
        let (tx, rx) = std::sync::mpsc::channel();
        // A Studio set up as a Home: the lower camera it doesn't have keeps failing.
        r.health.report("lower", Some("no such device".into()), &tx);
        let out = r.rig.engine.handle(rx.recv().unwrap(), r.rig.now);
        assert_eq!(payload(&out, "thryve/u1/alert/camera_missing")["active"], true);

        let out = r.set(UnitModel::Studio2, None);
        assert_eq!(payload(&out, "thryve/u1/unit/model/result")["ok"], true);
        let alert = payload(&out, "thryve/u1/alert/camera_missing");
        assert_eq!(
            (alert["active"].as_bool(), alert["detail"].as_str()),
            (Some(false), Some(""))
        );

        // But a camera it keeps still counts: its failure stays up.
        r.set(UnitModel::Home3, None);
        r.health.report("lower", Some("no such device".into()), &tx);
        r.rig.engine.handle(rx.recv().unwrap(), r.rig.now);
        r.health.report("upper", Some("torn".into()), &tx);
        r.rig.engine.handle(rx.recv().unwrap(), r.rig.now);
        let out = r.set(UnitModel::Studio2, None);
        let alert = payload(&out, "thryve/u1/alert/camera_missing");
        assert_eq!(
            (alert["active"].as_bool(), alert["detail"].as_str()),
            (Some(true), Some("upper camera: torn"))
        );
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_failure_already_on_its_way_from_a_camera_given_up_raises_nothing() {
        let mut r = unit_rig("unit-stale", stock_cameras());
        r.rig.engine.boot(r.rig.now);
        let failed = |name: &str, detail: &str| Inbound::CameraResult {
            name: format!("{name} camera"),
            ok: false,
            detail: detail.into(),
        };
        // The lower camera's failure was queued behind the model that takes it away.
        r.set(UnitModel::Studio2, None);
        let out = r.rig.engine.handle(failed("lower", "no such device"), r.rig.now);
        assert!(out.is_empty(), "{:?}", topics_of(&out));
        let missing = |e: &Engine| e.alerts.get(&AlertKind::CameraMissing).is_some_and(|a| a.active);
        assert!(!missing(&r.rig.engine));
        // So was one that lists it beside a camera the unit keeps.
        let out = r
            .rig
            .engine
            .handle(failed("upper", "torn; lower camera: no such device"), r.rig.now);
        assert!(out.is_empty(), "{:?}", topics_of(&out));
        // A failure of the camera it keeps still counts.
        let out = r.rig.engine.handle(failed("upper", "torn"), r.rig.now);
        assert_eq!(payload(&out, "thryve/u1/alert/camera_missing")["active"], true);

        // Back as a Home, the lower camera is the unit's again, and its failures count again.
        r.set(UnitModel::Home3, None);
        let out = r
            .rig
            .engine
            .handle(failed("lower", "no such device; upper camera: torn"), r.rig.now);
        assert_eq!(
            payload(&out, "thryve/u1/alert/camera_missing")["detail"],
            "lower camera: no such device; upper camera: torn"
        );
        let _ = std::fs::remove_dir_all(&r.rig.dir);
    }

    #[test]
    fn a_daemon_that_cant_rebuild_cameras_refuses_a_model() {
        let mut r = rig(vec![], false, "unit-no-factory");
        let out = r.engine.handle(
            Inbound::UnitModel(UnitModelCommand {
                request_id: "r1".into(),
                model: UnitModel::Studio2,
                cameras: None,
            }),
            r.now,
        );
        let res = payload(&out, "thryve/u1/unit/model/result");
        assert_eq!(res["ok"], false);
        assert_eq!(
            res["detail"],
            "this daemon can't change its cameras while it runs"
        );
        assert_eq!(topics_of(&out), ["thryve/u1/unit/model/result"]);
        let _ = std::fs::remove_dir_all(&r.dir);
    }
}
