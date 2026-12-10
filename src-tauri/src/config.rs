use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CONFIG_VERSION: u32 = 2;

pub const PRODUCT_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const MIN_WINDOW_WIDTH: f64 = 320.0;
pub const MIN_WINDOW_HEIGHT: f64 = 240.0;

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    pub window: WindowSettings,
    pub shortcuts: ShortcutSettings,
    pub reading: ReadingSettings,
    pub ui: UiSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            window: WindowSettings::default(),
            shortcuts: ShortcutSettings::default(),
            reading: ReadingSettings::default(),
            ui: UiSettings::default(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct WindowSettings {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: f64,
    pub height: f64,
    pub fixed: bool,
    /// Keep the reading window above ordinary application windows.  Older
    /// configs have no such key and must read as the documented default
    /// (enabled); an explicit `false` stays the user's saved preference.
    /// Fixed only restricts moving/resizing and never changes this value.
    #[serde(default = "default_true")]
    pub always_on_top: bool,
}

impl Default for WindowSettings {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            width: 480.0,
            height: 800.0,
            fixed: false,
            always_on_top: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct ShortcutSettings {
    pub boss: String,
    pub next_page: String,
    pub prev_page: String,
}

impl Default for ShortcutSettings {
    fn default() -> Self {
        Self {
            boss: "Alt+V".to_string(),
            next_page: "Alt+C".to_string(),
            prev_page: "Alt+Z".to_string(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct ReadingSettings {
    pub font_family: String,
    pub font_size: f64,
    pub text_color: String,
    pub background_color: String,
    /// Stored as the background layer's alpha (1 = opaque), kept for backwards
    /// compatibility. The settings control is labelled transparency and writes
    /// 1 - transparency, so 100% transparency stores 0.0 here.
    pub background_opacity: f64,
    pub line_height: f64,
    pub letter_spacing: f64,
    pub content_width: f64,
    pub padding: f64,
    #[serde(default = "default_true")]
    pub hide_toolbar: bool,
}

impl Default for ReadingSettings {
    fn default() -> Self {
        Self {
            font_family: "Microsoft YaHei".to_string(),
            font_size: 20.0,
            text_color: "#2B2B2B".to_string(),
            background_color: "#F7F1E3".to_string(),
            background_opacity: 0.92,
            line_height: 1.7,
            letter_spacing: 0.0,
            content_width: 720.0,
            padding: 24.0,
            hide_toolbar: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct UiSettings {
    pub last_warning: Option<String>,
}

impl Default for UiSettings {
    fn default() -> Self {
        Self {
            last_warning: None,
        }
    }
}

fn is_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 7 && bytes.len() != 9 {
        return false;
    }
    if bytes[0] != b'#' {
        return false;
    }
    bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

/// Business validation. Returns human-readable errors in Chinese.
/// Invalid settings are rejected as a whole: the previously saved values stay active.
pub fn validate(settings: &Settings) -> Vec<String> {
    let mut errors = Vec::new();
    let r = &settings.reading;

    let font = r.font_family.trim();
    if font.is_empty() {
        errors.push("字体不能为空".to_string());
    } else if font.chars().count() > 128 {
        errors.push("字体名称过长（最多 128 个字符）".to_string());
    } else if font.chars().any(|c| c.is_control()) {
        errors.push("字体名称包含非法字符".to_string());
    }

    if !(10.0..=48.0).contains(&r.font_size) {
        errors.push("字号需在 10-48 px 之间".to_string());
    }
    if !(1.0..=3.0).contains(&r.line_height) {
        errors.push("行高需在 1.0-3.0 之间".to_string());
    }
    if !(0.0..=8.0).contains(&r.letter_spacing) {
        errors.push("字间距需在 0-8 px 之间".to_string());
    }
    if !(320.0..=1600.0).contains(&r.content_width) {
        errors.push("阅读区宽度需在 320-1600 px 之间".to_string());
    }
    if !(0.0..=160.0).contains(&r.padding) {
        errors.push("内边距需在 0-160 px 之间".to_string());
    }
    if !(0.0..=1.0).contains(&r.background_opacity) {
        errors.push("背景透明度需在 0-100% 之间".to_string());
    }
    if !is_hex_color(&r.text_color) {
        errors.push("文字颜色必须是 #RRGGBB 或 #RRGGBBAA".to_string());
    }
    if !is_hex_color(&r.background_color) {
        errors.push("背景颜色必须是 #RRGGBB 或 #RRGGBBAA".to_string());
    }

    let w = &settings.window;
    if !(320.0..=2560.0).contains(&w.width) {
        errors.push("窗口宽度需在 320-2560 px 之间".to_string());
    }
    if !(240.0..=1600.0).contains(&w.height) {
        errors.push("窗口高度需在 240-1600 px 之间".to_string());
    }

    let s = &settings.shortcuts;
    for (label, value) in [
        ("老板键", &s.boss),
        ("下一页", &s.next_page),
        ("上一页", &s.prev_page),
    ] {
        if let Err(e) = validate_shortcut_shape(value) {
            errors.push(format!("{label}：{e}"));
        }
    }
    let mut seen: Vec<(String, &str)> = Vec::new();
    for (label, value) in [
        ("老板键", &s.boss),
        ("下一页", &s.next_page),
        ("上一页", &s.prev_page),
    ] {
        let normalized = value.trim().to_ascii_lowercase();
        if let Some((other, _)) = seen.iter().find(|(n, _)| *n == normalized) {
            errors.push(format!("{label}与{other}不能使用同一组合"));
        } else {
            seen.push((normalized, label));
        }
    }

    errors
}

pub fn validate_shortcut_shape(value: &str) -> Result<(), String> {
    let v = value.trim();
    if v.is_empty() {
        return Err("不能为空".to_string());
    }
    let parts: Vec<&str> = v.split('+').map(|p| p.trim()).collect();
    if parts.iter().any(|p| p.is_empty()) {
        return Err("快捷键格式不合法".to_string());
    }
    if parts.len() < 2 {
        return Err("至少需要一个修饰键和一个主键".to_string());
    }
    let lower = v.to_ascii_lowercase();
    if lower.contains("super") || lower.contains("win") || lower.contains("meta") {
        return Err("不支持 Win/Meta 组合（系统保留，无法注册）".to_string());
    }
    const MODS: [&str; 5] = ["ctrl", "control", "alt", "shift", "cmdorcontrol"];
    let (mods, keys): (Vec<&&str>, Vec<&&str>) =
        parts.iter().partition(|p| MODS.contains(&p.to_ascii_lowercase().as_str()));
    if mods.is_empty() || keys.len() != 1 {
        return Err("格式应为 修饰键+主键，例如 Alt+V".to_string());
    }
    Ok(())
}

/// Settings store with atomic replacement and a last-good backup.
pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&dir);
        Self { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn config_path(&self) -> PathBuf {
        self.dir.join("config.json")
    }

    pub fn backup_path(&self) -> PathBuf {
        self.dir.join("config.backup.json")
    }

    pub fn log_path(&self) -> PathBuf {
        self.dir.join("app.log")
    }

    pub fn load(&self) -> (Settings, Vec<String>) {
        let mut warnings = Vec::new();
        let path = self.config_path();
        match fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<Settings>(&raw) {
                Ok(settings) => {
                    let errors = validate(&settings);
                    if errors.is_empty() {
                        let mut settings = settings;
                        if settings.version != CONFIG_VERSION {
                            // v1 lacked `fixed`; Serde default made it false.
                            // Normalize and persist so a later save cannot
                            // silently keep writing the stale schema version.
                            settings.version = CONFIG_VERSION;
                            let _ = self.save(&settings);
                        }
                        return (settings, warnings);
                    }
                    warnings.push(format!(
                        "配置文件校验失败，已保留损坏副本并尝试恢复：{}",
                        errors.join("；")
                    ));
                    self.quarantine(&raw);
                }
                Err(err) => {
                    warnings.push(format!("配置文件无法解析，已保留损坏副本并尝试恢复：{err}"));
                    self.quarantine(&raw);
                }
            },
            Err(_) => {
                // Missing config is normal on first start; a backup may still be usable.
            }
        }

        if let Ok(raw) = fs::read_to_string(self.backup_path()) {
            if let Ok(mut settings) = serde_json::from_str::<Settings>(&raw) {
                if validate(&settings).is_empty() {
                    warnings.push("已从有效备份恢复配置".to_string());
                    settings.version = CONFIG_VERSION;
                    let _ = self.save(&settings);
                    return (settings, warnings);
                }
            }
        }

        let settings = Settings::default();
        let _ = self.save(&settings);
        (settings, warnings)
    }

    fn quarantine(&self, raw: &str) {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let path = self.dir.join(format!("config.corrupt-{stamp}.json"));
        if let Ok(mut f) = fs::File::create(path) {
            let _ = f.write_all(raw.as_bytes());
        }
    }

    pub fn save(&self, settings: &Settings) -> Result<(), String> {
        let errors = validate(settings);
        if !errors.is_empty() {
            return Err(errors.join("；"));
        }
        fs::create_dir_all(&self.dir).map_err(|e| format!("无法创建配置目录：{e}"))?;
        let path = self.config_path();
        let tmp = self.dir.join("config.json.tmp");
        let body = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
        {
            let mut f = fs::File::create(&tmp).map_err(|e| format!("无法写入临时配置：{e}"))?;
            f.write_all(body.as_bytes())
                .map_err(|e| format!("无法写入临时配置：{e}"))?;
            f.write_all(b"\n").ok();
            f.sync_all().map_err(|e| format!("无法落盘配置：{e}"))?;
        }
        if path.exists() {
            // Keep the last good configuration as a recovery point.
            fs::copy(&path, self.backup_path())
                .map_err(|e| format!("无法备份旧配置：{e}"))?;
        }
        fs::rename(&tmp, &path).map_err(|e| format!("无法替换配置：{e}"))?;
        Ok(())
    }

    pub fn log(&self, message: &str) {
        let _ = fs::create_dir_all(&self.dir);
        if let Ok(mut f) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_path())
        {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = writeln!(f, "[{stamp}] {message}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_always_on_top_defaults_to_enabled() {
        let json = r#"{"width":480.0,"height":800.0,"fixed":false}"#;
        let window: WindowSettings = serde_json::from_str(json).unwrap();
        assert!(window.always_on_top);
    }

    #[test]
    fn explicit_always_on_top_false_is_kept() {
        let json = r#"{"width":480.0,"height":800.0,"fixed":false,"alwaysOnTop":false}"#;
        let window: WindowSettings = serde_json::from_str(json).unwrap();
        assert!(!window.always_on_top);
    }

    #[test]
    fn window_settings_default_enables_always_on_top() {
        assert!(WindowSettings::default().always_on_top);
        assert!(Settings::default().window.always_on_top);
    }

    #[test]
    fn always_on_top_uses_camel_case_key_and_round_trips() {
        let settings = Settings::default();
        let body = serde_json::to_string(&settings).unwrap();
        assert!(body.contains("\"alwaysOnTop\":true"), "{body}");
        let parsed: Settings = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed, settings);
    }

    #[test]
    fn old_v2_config_without_the_field_reads_as_enabled() {
        let json = r##"{
            "version": 2,
            "window": {"x": 10, "y": 20, "width": 480.0, "height": 800.0, "fixed": false},
            "shortcuts": {"boss": "Alt+V", "nextPage": "Alt+C", "prevPage": "Alt+Z"},
            "reading": {
                "fontFamily": "Microsoft YaHei", "fontSize": 20.0,
                "textColor": "#2B2B2B", "backgroundColor": "#F7F1E3",
                "backgroundOpacity": 0.92, "lineHeight": 1.7,
                "letterSpacing": 0.0, "contentWidth": 720.0,
                "padding": 24.0, "hideToolbar": true
            },
            "ui": {"lastWarning": null}
        }"##;
        let settings: Settings = serde_json::from_str(json).unwrap();
        assert!(settings.window.always_on_top);
        assert_eq!(settings.version, 2);
        assert!(validate(&settings).is_empty());
    }

    #[test]
    fn config_version_stays_two_for_the_defaulted_field() {
        assert_eq!(CONFIG_VERSION, 2);
    }
}
