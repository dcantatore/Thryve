//! The Gardyn model this unit is set up as. The owner picks it in the app
//! (`unit/model/set`), and it is kept in `<state_dir>/unit.json`, beside the
//! sensor overlay and for the same reason: `hal.toml` is read-only to the
//! daemon under systemd.
//!
//! A model decides which cameras the unit has and how far each one's stills
//! are turned. Every other camera setting stays `hal.toml`'s, and so does
//! every pin, address and limit. Until a model is chosen the cameras are
//! `hal.toml`'s, as they always were.

use std::path::{Path, PathBuf};

use hal_core::{CameraSetup, UnitModel};
use serde::{Deserialize, Serialize};

use crate::cameras::Detected;
use crate::config::{unit_cameras, CameraEntry, CAMERA_NAMES, CAMERA_ROTATIONS, HUBLESS_CAMERA_PORT};

/// What the owner chose.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub model: UnitModel,
    /// Named with `other` and only with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cameras: Option<Vec<CameraSetup>>,
}

impl Choice {
    /// The cameras this choice stands for, upper first, or why it can't be taken.
    pub fn cameras(&self) -> Result<Vec<CameraSetup>, String> {
        match (unit_cameras(self.model), &self.cameras) {
            (Some(preset), None) => Ok(preset
                .iter()
                .map(|(name, rotate)| CameraSetup {
                    name: (*name).to_owned(),
                    rotate: *rotate,
                })
                .collect()),
            (Some(_), Some(_)) => {
                Err("only \"other\" names its cameras; every other model brings its own".into())
            }
            (None, None) => Err("\"other\" needs its cameras named".into()),
            (None, Some(named)) => named_cameras(named),
        }
    }
}

fn named_cameras(named: &[CameraSetup]) -> Result<Vec<CameraSetup>, String> {
    for (i, c) in named.iter().enumerate() {
        if !CAMERA_NAMES.iter().any(|(name, _)| *name == c.name) {
            return Err(format!("camera {:?}: a camera is \"upper\" or \"lower\"", c.name));
        }
        if named[..i].iter().any(|before| before.name == c.name) {
            return Err(format!("camera {:?} named twice", c.name));
        }
        if !CAMERA_ROTATIONS.contains(&c.rotate) {
            return Err(format!("camera {:?}: rotate must be 0, 90, 180 or 270", c.name));
        }
    }
    Ok(CAMERA_NAMES
        .iter()
        .filter_map(|(name, _)| named.iter().find(|c| c.name == *name).cloned())
        .collect())
}

/// `hal.toml`'s cameras with a choice applied: the cameras it names, each
/// turned as it says. A camera `hal.toml` also lists keeps its other settings
/// (device, resolution, timeouts); one it doesn't gets the defaults.
pub fn apply(base: &[CameraEntry], cameras: &[CameraSetup]) -> Vec<CameraEntry> {
    cameras
        .iter()
        .map(|c| {
            let mut entry = base
                .iter()
                .find(|b| b.name == c.name)
                .cloned()
                .unwrap_or_else(|| {
                    let fallback = CAMERA_NAMES
                        .iter()
                        .find(|(name, _)| *name == c.name)
                        .map_or(CAMERA_NAMES[0].1, |(_, node)| node);
                    CameraEntry::stock(&c.name, fallback)
                });
            entry.rotate = c.rotate;
            entry
        })
        .collect()
}

/// The cameras in effect, as `system.unitModel` reports them.
pub fn setup_of(entries: &[CameraEntry]) -> Vec<CameraSetup> {
    entries
        .iter()
        .map(|e| CameraSetup {
            name: e.name.clone(),
            rotate: e.rotate,
        })
        .collect()
}

/// Which air sensor answered at boot. A Home 1.0 or 2.0 has an AM2320; every
/// later unit a DHT20.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Air {
    Dht20,
    Am2320,
}

/// The model the hardware looks like, and what that goes by. Only a
/// suggestion: nothing is set up from it until the owner agrees.
///
/// The air sensor tells a Home 1.0 or 2.0 from everything later. A single
/// camera on the Pi's own USB port, with no hub, is a Studio; cameras behind
/// the hub are a Home. Nothing here tells a Home 3.0 from a 4.0, or a Studio
/// 1.0 from a 2.0, so the one this project has run on is offered. With no
/// camera on the bus there is nothing to go by.
pub fn suggest(air: Option<Air>, found: &[Detected]) -> Option<(UnitModel, &'static str)> {
    if air == Some(Air::Am2320) {
        return Some((UnitModel::Home12, "an AM2320 air sensor"));
    }
    let own = HUBLESS_CAMERA_PORT.1;
    let (device, _) = own.split_once(':').unwrap_or((own, ""));
    let behind_hub = format!("{device}.");
    if found.len() == 1 && found[0].port == own {
        return Some((
            UnitModel::Studio2,
            "one camera on the Pi's own USB port, with no hub",
        ));
    }
    if air == Some(Air::Dht20) && found.iter().any(|d| d.port.starts_with(&behind_hub)) {
        return Some((
            UnitModel::Home3,
            "a DHT20 air sensor and cameras behind the USB hub",
        ));
    }
    None
}

/// `<state_dir>/unit.json`.
pub struct ChoiceFile {
    path: PathBuf,
}

impl ChoiceFile {
    pub fn new(dir: &Path) -> Self {
        Self {
            path: dir.join("unit.json"),
        }
    }

    /// No file: no choice. A file that can't be read, or holds a choice that
    /// no longer stands, is ignored with a warning; it must never keep hald
    /// from starting.
    pub fn load(&self) -> Option<Choice> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(e) => {
                tracing::warn!(path = %self.path.display(), %e, "unit model unreadable; using hal.toml's cameras");
                return None;
            }
        };
        let choice: Choice = match serde_json::from_str(&text) {
            Ok(choice) => choice,
            Err(e) => {
                tracing::warn!(path = %self.path.display(), %e, "unit model unreadable; using hal.toml's cameras");
                return None;
            }
        };
        match choice.cameras() {
            Ok(_) => Some(choice),
            Err(e) => {
                tracing::warn!(path = %self.path.display(), %e, "ignoring the saved unit model; using hal.toml's cameras");
                None
            }
        }
    }

    /// Atomic write (tmp + rename), like the state file, and synced to the
    /// card before it returns. Unlike the state file this is written once and
    /// not again, so a power cut straight after the owner picks must not lose it.
    pub fn save(&self, choice: &Choice) -> std::io::Result<()> {
        use std::io::Write;
        let dir = self.path.parent().unwrap_or(Path::new("."));
        std::fs::create_dir_all(dir)?;
        let tmp = self.path.with_extension("json.tmp");
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(&serde_json::to_vec_pretty(choice)?)?;
        file.sync_all()?;
        std::fs::rename(&tmp, &self.path)?;
        std::fs::File::open(dir)?.sync_all()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    fn cam(name: &str, rotate: u16) -> CameraSetup {
        CameraSetup {
            name: name.into(),
            rotate,
        }
    }

    fn preset(model: UnitModel) -> Vec<CameraSetup> {
        Choice { model, cameras: None }.cameras().unwrap()
    }

    fn other(cameras: &[CameraSetup]) -> Result<Vec<CameraSetup>, String> {
        Choice {
            model: UnitModel::Other,
            cameras: Some(cameras.to_vec()),
        }
        .cameras()
    }

    fn at(port: &str) -> Detected {
        Detected {
            device: "/dev/video0".into(),
            name: "USB 2.0 Camera".into(),
            port: port.into(),
        }
    }

    #[test]
    fn a_home_has_two_cameras_and_a_studio_one_on_its_side() {
        for home in [UnitModel::Home12, UnitModel::Home3, UnitModel::Home4] {
            assert_eq!(preset(home), [cam("upper", 0), cam("lower", 0)], "{home:?}");
        }
        for studio in [UnitModel::Studio1, UnitModel::Studio2] {
            assert_eq!(preset(studio), [cam("upper", 90)], "{studio:?}");
        }
    }

    #[test]
    fn a_preset_brings_its_own_cameras_and_other_must_name_them() {
        let named = Choice {
            model: UnitModel::Studio2,
            cameras: Some(vec![cam("upper", 0)]),
        };
        assert!(named.cameras().unwrap_err().contains("only \"other\""));
        let bare = Choice {
            model: UnitModel::Other,
            cameras: None,
        };
        assert!(bare.cameras().unwrap_err().contains("needs its cameras"));
    }

    #[test]
    fn other_takes_none_one_or_two_cameras_upper_first() {
        assert_eq!(other(&[]).unwrap(), []);
        assert_eq!(other(&[cam("upper", 270)]).unwrap(), [cam("upper", 270)]);
        assert_eq!(other(&[cam("lower", 180)]).unwrap(), [cam("lower", 180)]);
        assert_eq!(
            other(&[cam("lower", 0), cam("upper", 90)]).unwrap(),
            [cam("upper", 90), cam("lower", 0)]
        );
    }

    #[test]
    fn other_refuses_a_camera_it_cant_set_up() {
        assert!(other(&[cam("side", 0)])
            .unwrap_err()
            .contains("\"upper\" or \"lower\""));
        assert!(other(&[cam("upper", 0), cam("upper", 90)])
            .unwrap_err()
            .contains("named twice"));
        assert!(other(&[cam("upper", 45)])
            .unwrap_err()
            .contains("rotate must be 0, 90, 180 or 270"));
        // Two names, so a third camera can only repeat one.
        assert!(other(&[cam("upper", 0), cam("lower", 0), cam("lower", 0)]).is_err());
    }

    #[test]
    fn a_choice_keeps_the_settings_hal_toml_gives_a_camera() {
        let cfg: Config = toml::from_str(
            r#"
[[camera]]
name = "upper"
device = "/dev/video7"
resolution = "640x480"
capture_timeout_s = 9
[[camera]]
name = "lower"
device = "/dev/video9"
"#,
        )
        .unwrap();
        let studio = apply(&cfg.camera, &preset(UnitModel::Studio2));
        assert_eq!(studio.len(), 1);
        let upper = &studio[0];
        assert_eq!(
            (
                upper.name.as_str(),
                upper.device.to_str(),
                upper.resolution.as_str(),
                upper.capture_timeout_s,
                upper.rotate
            ),
            ("upper", Some("/dev/video7"), "640x480", 9, 90)
        );
        // Back to a Home: the lower camera is hal.toml's again, and nothing stays turned.
        let home = apply(&cfg.camera, &preset(UnitModel::Home3));
        assert_eq!(home, cfg.camera);
    }

    #[test]
    fn a_camera_hal_toml_doesnt_list_gets_the_defaults() {
        let one: Config = toml::from_str("[[camera]]\nname = \"upper\"\ndevice = \"/dev/video0\"\n").unwrap();
        let home = apply(&one.camera, &preset(UnitModel::Home3));
        assert_eq!(home[0], one.camera[0]);
        assert_eq!(home[1], Config::default().camera[1]);
        assert_eq!(home[1].device.to_str(), Some("/dev/seedypod/camera-lower"));
        // The setup hald reports is the one it runs.
        assert_eq!(setup_of(&home), preset(UnitModel::Home3));
        assert!(apply(&one.camera, &[]).is_empty());
    }

    #[test]
    fn a_stock_config_set_up_as_a_studio_passes_the_config_check() {
        let mut cfg = Config::default();
        cfg.camera = apply(&cfg.camera, &preset(UnitModel::Studio2));
        assert!(cfg.validate().is_empty(), "{:?}", cfg.validate());
        assert_eq!(setup_of(&cfg.camera), [cam("upper", 90)]);
    }

    #[test]
    fn the_air_sensor_tells_an_early_home_from_the_rest() {
        let hub = [at("1-1.3:1.0"), at("1-1.4:1.0")];
        assert_eq!(
            suggest(Some(Air::Am2320), &hub).map(|s| s.0),
            Some(UnitModel::Home12)
        );
        assert_eq!(
            suggest(Some(Air::Am2320), &[]).map(|s| s.0),
            Some(UnitModel::Home12)
        );
        assert_eq!(
            suggest(Some(Air::Dht20), &hub),
            Some((
                UnitModel::Home3,
                "a DHT20 air sensor and cameras behind the USB hub"
            ))
        );
        // One of a Home's two cameras unplugged is still a Home.
        assert_eq!(
            suggest(Some(Air::Dht20), &hub[..1]).map(|s| s.0),
            Some(UnitModel::Home3)
        );
    }

    #[test]
    fn a_lone_camera_with_no_hub_is_a_studio() {
        let own = [at(HUBLESS_CAMERA_PORT.1)];
        assert_eq!(
            suggest(Some(Air::Dht20), &own),
            Some((
                UnitModel::Studio2,
                "one camera on the Pi's own USB port, with no hub"
            ))
        );
        // The air sensor not answering doesn't hide what the camera shows.
        assert_eq!(suggest(None, &own).map(|s| s.0), Some(UnitModel::Studio2));
    }

    #[test]
    fn with_nothing_to_go_by_no_model_is_suggested() {
        // No camera on the bus: a Home whose hub is down and a Studio look alike.
        assert_eq!(suggest(Some(Air::Dht20), &[]), None);
        assert_eq!(suggest(None, &[]), None);
        // Cameras behind a hub, but no air sensor to date the unit by.
        assert_eq!(suggest(None, &[at("1-1.3:1.0")]), None);
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hald-unit-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn a_choice_survives_a_restart() {
        let dir = tmpdir("rt");
        let file = ChoiceFile::new(&dir.join("nested"));
        assert_eq!(file.load(), None);
        let studio = Choice {
            model: UnitModel::Studio2,
            cameras: None,
        };
        file.save(&studio).unwrap();
        assert_eq!(ChoiceFile::new(&dir.join("nested")).load(), Some(studio));
        let custom = Choice {
            model: UnitModel::Other,
            cameras: Some(vec![cam("upper", 180)]),
        };
        file.save(&custom).unwrap();
        assert_eq!(file.load(), Some(custom));
        assert!(!dir.join("nested/unit.json.tmp").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_file_that_cant_be_used_is_ignored() {
        let dir = tmpdir("bad");
        std::fs::create_dir_all(&dir).unwrap();
        let file = ChoiceFile::new(&dir);
        for text in [
            "{not json",
            r#"{"model":"home_9"}"#,
            r#"{"model":"other"}"#,
            r#"{"model":"other","cameras":[{"name":"upper","rotate":45}]}"#,
            r#"{"model":"studio_2","cameras":[{"name":"upper","rotate":0}]}"#,
        ] {
            std::fs::write(dir.join("unit.json"), text).unwrap();
            assert_eq!(file.load(), None, "{text}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
