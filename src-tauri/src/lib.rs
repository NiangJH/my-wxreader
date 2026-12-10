mod config;
mod fonts;
mod geometry;
mod hotkeys;
mod window_control;
mod window_units;

use config::{ReadingSettings, Settings, Store, CONFIG_VERSION, PRODUCT_VERSION};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;

pub struct HotkeyTracker {
    /// Set when a press is accepted; cleared by the polling thread once the
    /// physical key is up, so a held key (auto-repeat) toggles only once.
    pub latched: [AtomicBool; 3],
    pub vks: [AtomicU32; 3],
}

impl Default for HotkeyTracker {
    fn default() -> Self {
        Self {
            latched: [
                AtomicBool::new(false),
                AtomicBool::new(false),
                AtomicBool::new(false),
            ],
            vks: [AtomicU32::new(0), AtomicU32::new(0), AtomicU32::new(0)],
        }
    }
}

pub struct AppState {
    pub store: Store,
    pub settings: Mutex<Settings>,
    pub boss_hidden: Mutex<Option<Vec<String>>>,
    pub pressed: Mutex<HashSet<String>>,
    pub last_geometry_save: Mutex<Instant>,
    pub warnings: Mutex<Vec<String>>,
    pub tracker: Arc<HotkeyTracker>,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    settings: Settings,
    config_path: String,
    data_dir: String,
    product_version: String,
    warnings: Vec<String>,
    fonts_fallback: String,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SaveOutcome {
    ok: bool,
    errors: Vec<String>,
    settings: Settings,
    config_path: String,
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    if app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .is_err()
    {
        app.state::<AppState>()
            .store
            .log(&format!("notification failed: {title} - {body}"));
    }
}

fn hide_all(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut visible: Vec<String> = Vec::new();
    for (label, window) in app.webview_windows() {
        if window.is_visible().unwrap_or(false) {
            visible.push(label.clone());
            let _ = window.hide();
        }
    }
    if !visible.is_empty() {
        *state.boss_hidden.lock().unwrap() = Some(visible);
    }
    state.store.log("hide_all");
}

fn show_restore(app: &AppHandle) {
    let state = app.state::<AppState>();
    let labels = state
        .boss_hidden
        .lock()
        .unwrap()
        .take()
        .unwrap_or_else(|| vec!["main".to_string()]);
    let mut shown_main = false;
    for label in &labels {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.show();
            if label == "main" {
                shown_main = true;
            }
        }
    }
    if !shown_main {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
        }
    }
    let settings_visible = app
        .get_webview_window("settings")
        .map(|window| window.is_visible().unwrap_or(false))
        .unwrap_or(false);
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        // Hide/show must never silently drop the persisted topmost preference.
        // Re-assert it from the live in-memory settings; a failure is logged and
        // surfaced as a warning, never as a dialog that could reveal the page.
        let always_on_top = state.settings.lock().unwrap().window.always_on_top;
        if let Err(err) = apply_always_on_top(app, always_on_top) {
            let message = format!("恢复窗口后重申置顶失败：{err}；{}", describe_native_always_on_top(app));
            state.warnings.lock().unwrap().push(message.clone());
            state.store.log(&message);
        }
        geometry::ensure_visible(app);
        if settings_visible {
            // A boss-key restore brings back both windows; the settings window
            // is temporarily topmost while open, so keeping it above and
            // focusing it (instead of main) leaves it operable.
            if let Some(settings) = app.get_webview_window("settings") {
                let _ = settings.set_always_on_top(true);
                let _ = settings.show();
                let _ = settings.set_focus();
            }
        } else {
            let _ = main.set_focus();
        }
    }
    state.store.log("show_restore");
}

pub(crate) fn toggle_all(app: &AppHandle) {
    let any_visible = app
        .webview_windows()
        .values()
        .any(|w| w.is_visible().unwrap_or(false));
    if any_visible {
        hide_all(app);
    } else {
        show_restore(app);
    }
}

fn apply_reading(app: &AppHandle, reading: &ReadingSettings) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    if let Ok(payload) = serde_json::to_string(reading) {
        let js = format!("window.__WXREADER_APPLY__ && window.__WXREADER_APPLY__({payload});");
        let _ = main.eval(&js);
    }
}

fn apply_fixed(app: &AppHandle, fixed: bool) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.eval(format!(
            "window.__WXREADER_SET_FIXED__ && window.__WXREADER_SET_FIXED__({fixed});"
        ));
    }
}

/// Apply the persisted topmost preference to the reading window only.  The
/// settings window has its own temporary (non-persisted) topmost state.
fn apply_always_on_top(app: &AppHandle, always_on_top: bool) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "阅读窗口不可用，无法应用置顶设置".to_string())?;
    main.set_always_on_top(always_on_top)
        .map_err(|e| format!("窗口始终置顶设置失败：{e}"))
}

fn native_always_on_top(app: &AppHandle) -> Result<bool, String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "阅读窗口不可用".to_string())?;
    main.is_always_on_top()
        .map_err(|e| format!("无法读取窗口置顶状态：{e}"))
}

/// A failed `set_always_on_top` call is not proof that the native bit stayed
/// put.  Read it back so the user-facing error states what is actually active.
fn describe_native_always_on_top(app: &AppHandle) -> String {
    match native_always_on_top(app) {
        Ok(true) => "当前原生状态：已置顶".to_string(),
        Ok(false) => "当前原生状态：未置顶".to_string(),
        Err(err) => format!("当前原生状态不可得（{err}）"),
    }
}

/// Push the live reading settings into a freshly loaded document.
///
/// `initialization_script` is built once when the window is created and keeps
/// that startup snapshot; without this hook a refresh or document navigation
/// would rebuild the injected state from stale values (for example the old
/// background opacity) even though the config file already holds the new one.
fn sync_reading_to_new_document(
    window: &WebviewWindow,
    reading: &ReadingSettings,
) -> Result<(), String> {
    let payload =
        serde_json::to_string(reading).map_err(|e| format!("阅读设置序列化失败：{e}"))?;
    let js = format!(
        "window.__WXREADER_INITIAL__ = {payload};\n\
         (function () {{\n\
           var latest = {payload};\n\
           var tries = 0;\n\
           function applyLatest() {{\n\
             if (window.__WXREADER_APPLY__) {{\n\
               window.__WXREADER_APPLY__(latest);\n\
               return;\n\
             }}\n\
             if (tries < 40) {{ tries += 1; window.setTimeout(applyLatest, 25); return; }}\n\
             if (window.console) {{ window.console.warn('wxreader: reading settings sync hook unavailable'); }}\n\
           }}\n\
           applyLatest();\n\
         }})();"
    );
    window.eval(&js).map_err(|e| e.to_string())
}

fn browser_args() -> Option<String> {
    std::env::var("WXREADER_BROWSER_ARGS")
        .ok()
        .filter(|value| !value.trim().is_empty())
}

fn open_settings(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        // Reuse must also guarantee the window is visible and operable above
        // the (possibly topmost) reading window.
        let _ = window.set_always_on_top(true);
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let mut builder =
        WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
            .title("my-wxreader 设置")
            .inner_size(780.0, 900.0)
            .min_inner_size(620.0, 560.0)
            .resizable(true)
            .center()
            // Temporary, non-persisted: only while this window is open, so it
            // stays operable above a topmost reader.  The reader's own topmost
            // state is left untouched.
            .always_on_top(true)
            .visible(true);
    if let Some(args) = browser_args() {
        builder = builder.additional_browser_args(&args);
    }
    builder.build().map_err(|e| e.to_string())?;
    Ok(())
}

fn create_main_window(app: &AppHandle, settings: &Settings) -> Result<WebviewWindow, String> {
    let url = match std::env::var("WXREADER_START_URL") {
        Ok(value) if value == "fixture" => WebviewUrl::App("fixture.html".into()),
        Ok(value) if value.starts_with("http") => WebviewUrl::External(
            value
                .parse()
                .map_err(|e| format!("WXREADER_START_URL 不合法：{e}"))?,
        ),
        _ => WebviewUrl::External(
            "https://weread.qq.com/"
                .parse()
                .map_err(|e| format!("阅读页地址不合法：{e}"))?,
        ),
    };

    let mut builder = WebviewWindowBuilder::new(app, "main", url.clone())
        .title("微信读书")
        .inner_size(settings.window.width, settings.window.height)
        .min_inner_size(config::MIN_WINDOW_WIDTH, config::MIN_WINDOW_HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(settings.window.always_on_top)
        .skip_taskbar(false)
        .visible(false);

    // The page can be a failed navigation (WebView2's chrome-error page). Keep
    // the configured target so the injected retry button can reload it without
    // guessing from the error page URL.
    let retry_target = match &url {
        WebviewUrl::External(u) => u.to_string(),
        WebviewUrl::App(path) => format!("http://tauri.localhost/{}", path.to_string_lossy()),
        _ => "https://weread.qq.com/".to_string(),
    };
    let reading_json =
        serde_json::to_string(&settings.reading).map_err(|e| format!("阅读设置序列化失败：{e}"))?;
    let target_json =
        serde_json::to_string(&retry_target).map_err(|e| format!("阅读页地址序列化失败：{e}"))?;
    let init_script = format!(
        "window.__WXREADER_INITIAL__ = {reading_json};\n\
         window.__WXREADER_FIXED__ = {};\n\
         window.__WXREADER_TARGET_URL__ = {target_json};\n{}",
        if settings.window.fixed { "true" } else { "false" },
        concat!(
            include_str!("inject_core.js"),
            "\n",
            include_str!("inject_canvas.js"),
            "\n",
            include_str!("inject_tail.js")
        )
    );
    builder = builder.initialization_script(&init_script);

    // Every *new document* (refresh, navigation) re-runs the initialization
    // script above, which still carries the startup snapshot.  Re-apply the
    // live AppState reading settings once the document has finished loading so
    // the injected state (background alpha included) matches the saved config.
    let load_handle = app.clone();
    builder = builder.on_page_load(move |window, payload| {
        if payload.event() != PageLoadEvent::Finished {
            return;
        }
        let state = load_handle.state::<AppState>();
        let reading = state.settings.lock().unwrap().reading.clone();
        if let Err(err) = sync_reading_to_new_document(&window, &reading) {
            state
                .store
                .log(&format!("reading settings sync failed: {err}"));
        }
    });

    if let (Some(x), Some(y)) = (settings.window.x, settings.window.y) {
        builder = builder.position(x as f64, y as f64);
    }
    if let Some(args) = browser_args() {
        builder = builder.additional_browser_args(&args);
    }

    let window = builder.build().map_err(|e| e.to_string())?;
    window_control::set_fixed(settings.window.fixed);
    match window.hwnd() {
        Ok(hwnd) => {
            if !window_control::install(hwnd.0 as isize) {
                app.state::<AppState>()
                    .store
                    .log("native window subclass install failed");
            }
        }
        Err(err) => app
            .state::<AppState>()
            .store
            .log(&format!("native window handle unavailable: {err}")),
    }
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            hide_all(&handle);
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let fixed = handle
                .state::<AppState>()
                .settings
                .lock()
                .unwrap()
                .window
                .fixed;
            if !fixed {
                geometry::capture_geometry(&handle, false, false);
            }
        }
        _ => {}
    });
    Ok(window)
}

fn create_tray(app: &AppHandle) -> Result<(), String> {
    let show_i = MenuItem::with_id(app, "show", "显示阅读窗口 / 扫码登录", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let hide_i =
        MenuItem::with_id(app, "hide", "隐藏", true, None::<&str>).map_err(|e| e.to_string())?;
    let config_i = MenuItem::with_id(app, "config", "设置…", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit_i =
        MenuItem::with_id(app, "quit", "退出", true, None::<&str>).map_err(|e| e.to_string())?;
    let menu = Menu::with_items(
        app,
        &[
            &show_i,
            &hide_i,
            &PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?,
            &config_i,
            &quit_i,
        ],
    )
    .map_err(|e| e.to_string())?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("my-wxreader");
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_restore(app),
            "hide" => hide_all(app),
            "config" => {
                if let Err(err) = open_settings(app) {
                    notify(app, "无法打开设置", &err);
                }
            }
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_restore(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn quit_app(app: &AppHandle) {
    geometry::capture_geometry(app, true, true);
    app.state::<AppState>().store.log("quit");
    app.exit(0);
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> SettingsView {
    let settings = state.settings.lock().unwrap().clone();
    let warnings = state.warnings.lock().unwrap().clone();
    SettingsView {
        settings,
        config_path: state.store.config_path().to_string_lossy().to_string(),
        data_dir: state.store.dir().to_string_lossy().to_string(),
        product_version: PRODUCT_VERSION.to_string(),
        warnings,
        fonts_fallback: fonts::fallback_family().to_string(),
    }
}

#[tauri::command]
fn save_settings(
    app: AppHandle,
    state: State<AppState>,
    mut settings: Settings,
) -> Result<SaveOutcome, String> {
    settings.version = CONFIG_VERSION;
    settings.reading.font_family = settings.reading.font_family.trim().to_string();
    let previous = state.settings.lock().unwrap().clone();
    let mut errors = config::validate(&settings);
    if previous.window.fixed && settings.window.fixed {
        let geometry_changed = previous.window.x != settings.window.x
            || previous.window.y != settings.window.y
            || (previous.window.width - settings.window.width).abs() > 0.01
            || (previous.window.height - settings.window.height).abs() > 0.01;
        if geometry_changed {
            errors.push(
                "窗口已固定：位置和尺寸不可修改；请先解除固定，或使用恢复默认（固定时保留几何）"
                    .to_string(),
            );
        }
    }
    if settings.window.fixed {
        geometry::snapshot_geometry(&app, &mut settings.window);
    }

    if settings.reading.font_family != previous.reading.font_family
        && !settings.reading.font_family.is_empty()
        && !fonts::is_installed(&settings.reading.font_family)
    {
        errors.push(format!(
            "本机未安装字体“{}”。已保留原字体“{}”（可用回退：{}）",
            settings.reading.font_family,
            previous.reading.font_family,
            fonts::fallback_family()
        ));
    }

    if !errors.is_empty() {
        return Ok(SaveOutcome {
            ok: false,
            errors,
            settings: previous,
            config_path: state.store.config_path().to_string_lossy().to_string(),
        });
    }

    let always_on_top_changed = settings.window.always_on_top != previous.window.always_on_top;
    // Native topmost is applied before the config is written: a rejected native
    // call must not leave the file claiming a state the window does not have.
    if always_on_top_changed {
        if let Err(err) = apply_always_on_top(&app, settings.window.always_on_top) {
            errors.push(format!("{err}；{}", describe_native_always_on_top(&app)));
            return Ok(SaveOutcome {
                ok: false,
                errors,
                settings: previous,
                config_path: state.store.config_path().to_string_lossy().to_string(),
            });
        }
    }

    let shortcuts_changed = settings.shortcuts != previous.shortcuts;
    if shortcuts_changed {
        // `register_hotkeys` reports whether the previous shortcuts were really
        // restored; do not append an unconditional "rolled back" claim here.
        if let Err(err) =
            hotkeys::register_hotkeys(&app, &settings.shortcuts, Some(&previous.shortcuts))
        {
            state.store.log(&format!("快捷键保存失败：{err}"));
            errors.push(err);
            if always_on_top_changed {
                if let Err(rollback) = apply_always_on_top(&app, previous.window.always_on_top) {
                    let note = format!("置顶回滚失败：{rollback}；{}", describe_native_always_on_top(&app));
                    state.store.log(&note);
                    errors.push(note);
                }
            }
            return Ok(SaveOutcome {
                ok: false,
                errors,
                settings: previous,
                config_path: state.store.config_path().to_string_lossy().to_string(),
            });
        }
    }

    if let Err(err) = state.store.save(&settings) {
        errors.push(format!("保存失败：{err}"));
        if shortcuts_changed {
            if let Err(rollback) = hotkeys::register_hotkeys(&app, &previous.shortcuts, None) {
                let note = format!("快捷键回滚失败：{rollback}");
                state.store.log(&note);
                errors.push(note);
            }
        }
        if always_on_top_changed {
            if let Err(rollback) = apply_always_on_top(&app, previous.window.always_on_top) {
                let note = format!("置顶回滚失败：{rollback}；{}", describe_native_always_on_top(&app));
                state.store.log(&note);
                errors.push(note);
            }
        }
        // Disk and in-memory settings still hold the previous values; the UI
        // must render those, not the attempted ones.
        return Ok(SaveOutcome {
            ok: false,
            errors,
            settings: previous,
            config_path: state.store.config_path().to_string_lossy().to_string(),
        });
    }

    *state.settings.lock().unwrap() = settings.clone();
    window_control::set_fixed(settings.window.fixed);
    apply_reading(&app, &settings.reading);
    apply_fixed(&app, settings.window.fixed);
    geometry::apply_window_size(&app, &settings.window);
    state.store.log("settings saved");
    Ok(SaveOutcome {
        ok: true,
        errors: Vec::new(),
        settings,
        config_path: state.store.config_path().to_string_lossy().to_string(),
    })
}

/// Test-only: substitute the shortcut values a reset would apply so the
/// reset success path can be exercised on a machine where another instance
/// already owns the real defaults.  Compiled out of release builds; the rest
/// of the reset logic (topmost default, geometry/fixed preservation, disk
/// write) stays exactly the same.
#[cfg(debug_assertions)]
fn apply_test_reset_shortcuts(shortcuts: &mut config::ShortcutSettings) {
    let Ok(raw) = std::env::var("WXREADER_TEST_RESET_SHORTCUTS") else {
        return;
    };
    let parts: Vec<&str> = raw
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() != 3 {
        return;
    }
    shortcuts.boss = parts[0].to_string();
    shortcuts.next_page = parts[1].to_string();
    shortcuts.prev_page = parts[2].to_string();
}

/// Settings a reset would apply, before any native/window work.  Kept pure so
/// the fixed/unfixed and topmost branches can be unit tested without an app
/// handle; the caller still refreshes live geometry for the fixed branch.
fn reset_target_settings(previous: &Settings) -> Settings {
    let mut settings = Settings::default();
    #[cfg(debug_assertions)]
    apply_test_reset_shortcuts(&mut settings.shortcuts);
    if previous.window.fixed {
        // D-V2-01: a fixed window keeps position/size/fixed; only the other
        // settings return to defaults.  The reset path must not unlock or
        // resize the window as a side effect.
        settings.window = previous.window.clone();
        settings.window.fixed = true;
        // Fixed keeps only position/size/fixed; topmost returns to the
        // documented default instead of inheriting the previous preference.
        settings.window.always_on_top = true;
    } else {
        // Preserve the on-screen origin for the unfixed legacy R5-04 behavior;
        // width/height return to defaults.
        settings.window.x = previous.window.x;
        settings.window.y = previous.window.y;
    }
    settings
}

#[tauri::command]
fn reset_defaults(app: AppHandle, state: State<AppState>) -> Result<SaveOutcome, String> {
    let previous = state.settings.lock().unwrap().clone();
    let mut settings = reset_target_settings(&previous);
    if previous.window.fixed {
        geometry::snapshot_geometry(&app, &mut settings.window);
    }

    let config_path = state.store.config_path().to_string_lossy().to_string();
    let mut errors: Vec<String> = Vec::new();
    let always_on_top_changed = settings.window.always_on_top != previous.window.always_on_top;
    if always_on_top_changed {
        if let Err(err) = apply_always_on_top(&app, settings.window.always_on_top) {
            errors.push(format!(
                "恢复默认失败：{err}；{}",
                describe_native_always_on_top(&app)
            ));
            return Ok(SaveOutcome {
                ok: false,
                errors,
                settings: previous,
                config_path,
            });
        }
    }

    if let Err(err) =
        hotkeys::register_hotkeys(&app, &settings.shortcuts, Some(&previous.shortcuts))
    {
        state.store.log(&format!("恢复默认快捷键失败：{err}"));
        errors.push(format!("恢复默认失败：{err}"));
        if always_on_top_changed {
            if let Err(rollback) = apply_always_on_top(&app, previous.window.always_on_top) {
                let note = format!(
                    "置顶回滚失败：{rollback}；{}",
                    describe_native_always_on_top(&app)
                );
                state.store.log(&note);
                errors.push(note);
            }
        }
        return Ok(SaveOutcome {
            ok: false,
            errors,
            settings: previous,
            config_path,
        });
    }

    if let Err(err) = state.store.save(&settings) {
        errors.push(format!("恢复默认失败：{err}"));
        if let Err(rollback) = hotkeys::register_hotkeys(&app, &previous.shortcuts, None) {
            let note = format!("快捷键回滚失败：{rollback}");
            state.store.log(&note);
            errors.push(note);
        }
        if always_on_top_changed {
            if let Err(rollback) = apply_always_on_top(&app, previous.window.always_on_top) {
                let note = format!(
                    "置顶回滚失败：{rollback}；{}",
                    describe_native_always_on_top(&app)
                );
                state.store.log(&note);
                errors.push(note);
            }
        }
        return Ok(SaveOutcome {
            ok: false,
            errors,
            settings: previous,
            config_path,
        });
    }

    *state.settings.lock().unwrap() = settings.clone();
    window_control::set_fixed(settings.window.fixed);
    apply_reading(&app, &settings.reading);
    apply_fixed(&app, settings.window.fixed);
    geometry::apply_window_size(&app, &settings.window);
    geometry::ensure_visible(&app);
    state.store.log("settings reset to defaults");
    Ok(SaveOutcome {
        ok: true,
        errors: Vec::new(),
        settings,
        config_path,
    })
}

#[tauri::command]
fn close_settings(app: AppHandle) {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.close();
    }
}

#[tauri::command]
fn quit_from_settings(app: AppHandle) {
    quit_app(&app);
}

#[tauri::command]
fn open_settings_command(app: AppHandle) -> Result<(), String> {
    open_settings(&app)
}

#[tauri::command]
fn installed_fonts() -> Vec<String> {
    fonts::installed_font_list()
}

#[tauri::command]
fn window_state(app: AppHandle) -> Result<serde_json::Value, String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let (x, y, width, height) =
        geometry::current_window_rect(&main).ok_or_else(|| "window rect unavailable".to_string())?;
    let app_state = app.state::<AppState>();
    let (fixed, always_on_top) = {
        let guard = app_state.settings.lock().unwrap();
        (guard.window.fixed, guard.window.always_on_top)
    };
    // Diagnostic only: report the real native bit instead of echoing the
    // preference.  A failed query is exposed as null + error, never as false.
    let (native_always_on_top, native_always_on_top_error) = match main.is_always_on_top() {
        Ok(value) => (serde_json::Value::Bool(value), serde_json::Value::Null),
        Err(err) => (
            serde_json::Value::Null,
            serde_json::Value::String(format!("无法读取窗口置顶状态：{err}")),
        ),
    };
    let monitor = main
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| {
            serde_json::json!({
                "name": m.name(),
                "x": m.position().x,
                "y": m.position().y,
                "width": m.size().width,
                "height": m.size().height,
                "workX": m.work_area().position.x,
                "workY": m.work_area().position.y,
                "workWidth": m.work_area().size.width,
                "workHeight": m.work_area().size.height,
                "scaleFactor": m.scale_factor(),
            })
        });
    Ok(serde_json::json!({
        "x": x,
        "y": y,
        "width": width,
        "height": height,
        "fixed": fixed,
        "nativeFixed": window_control::is_fixed(),
        "alwaysOnTop": always_on_top,
        "nativeAlwaysOnTop": native_always_on_top,
        "nativeAlwaysOnTopError": native_always_on_top_error,
        "monitor": monitor,
    }))
}

fn run_selftest(app: AppHandle, out_path: PathBuf) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        let main = app.get_webview_window("main");
        let settings = app.get_webview_window("settings");
        let main_initial = main
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let settings_initial = settings
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let url = main
            .as_ref()
            .and_then(|w| w.url().ok())
            .map(|u| u.to_string())
            .unwrap_or_default();
        let rect_before = main.as_ref().and_then(|w| {
            let pos = w.outer_position().ok()?;
            let size = w.outer_size().ok()?;
            Some((pos.x, pos.y, size.width, size.height))
        });
        let native_top_before = main.as_ref().and_then(|w| w.is_always_on_top().ok());

        hide_all(&app);
        std::thread::sleep(Duration::from_millis(500));
        let main_hidden = !main
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(true);
        let settings_hidden = !settings
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(true);
        let native_top_hidden = main.as_ref().and_then(|w| w.is_always_on_top().ok());

        show_restore(&app);
        std::thread::sleep(Duration::from_millis(500));
        let main_shown = main
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let settings_shown = settings
            .as_ref()
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let rect_after = main.as_ref().and_then(|w| {
            let pos = w.outer_position().ok()?;
            let size = w.outer_size().ok()?;
            Some((pos.x, pos.y, size.width, size.height))
        });
        let native_top_restored = main.as_ref().and_then(|w| w.is_always_on_top().ok());

        let state = app.state::<AppState>();
        let config_path = state.store.config_path().to_string_lossy().to_string();
        let config_exists = state.store.config_path().exists();
        let warnings = state.warnings.lock().unwrap().clone();
        let settings_snapshot = state.settings.lock().unwrap().clone();
        // Read the native topmost bit at each step so the self-test proves the
        // window state, not the stored preference.
        let settings_native_top = settings.as_ref().and_then(|w| w.is_always_on_top().ok());

        let report = serde_json::json!({
            "version": PRODUCT_VERSION,
            "url": url,
            "mainInitialVisible": main_initial,
            "settingsInitialVisible": settings_initial,
            "mainHiddenAfterHideAll": main_hidden,
            "settingsHiddenAfterHideAll": settings_hidden,
            "mainShownAfterRestore": main_shown,
            "settingsShownAfterRestore": settings_shown,
            "rectBefore": rect_before,
            "rectAfter": rect_after,
            "rectPreserved": rect_before == rect_after,
            "alwaysOnTopPreference": settings_snapshot.window.always_on_top,
            "nativeAlwaysOnTopBefore": native_top_before,
            "nativeAlwaysOnTopHidden": native_top_hidden,
            "nativeAlwaysOnTopRestored": native_top_restored,
            "settingsNativeAlwaysOnTop": settings_native_top,
            "configPath": config_path,
            "configExists": config_exists,
            "warnings": warnings,
            "settings": settings_snapshot,
            "hotkeysRegistered": !warnings.iter().any(|w| w.contains("快捷键")),
        });
        if let Ok(body) = serde_json::to_string_pretty(&report) {
            let _ = std::fs::write(&out_path, body);
        }
        // Test-only hold: keeps the window around long enough for a CDP probe
        // to inspect a failed-navigation banner or a live fixture.
        if std::env::var("WXREADER_SELFTEST_HOLD").ok().as_deref() == Some("1") {
            std::thread::sleep(Duration::from_secs(30));
        }
        app.exit(0);
    });
}

pub fn run() {
    let builder = tauri::Builder::default();
    // The regression runner must coexist with a user's running trial instance.
    // This is test-only and never enabled by the shipped shortcut.
    let builder = if std::env::var("WXREADER_SKIP_SINGLE_INSTANCE").ok().as_deref() == Some("1") {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {
            // E1: a second launch keeps the current state. It must not create a
            // window or reveal the reader.
        }))
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(hotkeys::on_shortcut)
                .build(),
        )
        .setup(|app| {
            let data_dir = match std::env::var_os("WXREADER_DATA_DIR") {
                Some(value) => PathBuf::from(value),
                None => app
                    .path()
                    .app_config_dir()
                    .unwrap_or_else(|_| PathBuf::from(".")),
            };
            let store = Store::new(data_dir);
            let (mut settings, mut warnings) = store.load();
            if !settings.reading.font_family.trim().is_empty()
                && !fonts::is_installed(&settings.reading.font_family)
            {
                let fallback = fonts::fallback_family();
                warnings.push(format!(
                    "配置字体“{}”本机未安装，已回退为“{}”",
                    settings.reading.font_family, fallback
                ));
                settings.reading.font_family = fallback.to_string();
                if let Err(err) = store.save(&settings) {
                    warnings.push(format!("回退字体后保存配置失败：{err}"));
                }
            }
            let tracker = Arc::new(HotkeyTracker::default());
            let state = AppState {
                store,
                settings: Mutex::new(settings.clone()),
                boss_hidden: Mutex::new(None),
                pressed: Mutex::new(HashSet::new()),
                last_geometry_save: Mutex::new(Instant::now() - Duration::from_secs(5)),
                warnings: Mutex::new(warnings.clone()),
                tracker: tracker.clone(),
            };
            app.manage(state);

            create_main_window(app.handle(), &settings)?;
            geometry::ensure_visible(app.handle());
            create_tray(app.handle())?;
            if std::env::var("WXREADER_SHOW_ON_START").ok().as_deref() == Some("1") {
                // Test-only opt-in; production startup stays tray-first/hidden.
                show_restore(app.handle());
            }

            if let Err(err) = hotkeys::register_hotkeys(app.handle(), &settings.shortcuts, None) {
                let defaults = config::ShortcutSettings::default();
                let fallback = hotkeys::register_hotkeys(app.handle(), &defaults, None);
                let body = match fallback {
                    Ok(()) => format!("{err}；已临时使用默认快捷键"),
                    Err(err2) => format!("{err}；默认快捷键也不可用：{err2}"),
                };
                app.state::<AppState>()
                    .warnings
                    .lock()
                    .unwrap()
                    .push(body.clone());
                app.state::<AppState>().store.log(&body);
                notify(app.handle(), "my-wxreader 快捷键不可用", &body);
            }

            let poll_tracker = tracker;
            std::thread::spawn(move || loop {
                for idx in 0..3 {
                    let vk = poll_tracker.vks[idx].load(Ordering::Relaxed);
                    if vk != 0 {
                        let down = unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 };
                        if !down {
                            poll_tracker.latched[idx].store(false, Ordering::Relaxed);
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(8));
            });

            for warning in &warnings {
                app.state::<AppState>().store.log(warning);
            }
            if !warnings.is_empty() {
                notify(
                    app.handle(),
                    "my-wxreader 配置已安全恢复",
                    &warnings.join("；"),
                );
            }

            if std::env::var("WXREADER_OPEN_SETTINGS").ok().as_deref() == Some("1") {
                let _ = open_settings(app.handle());
            }

            if std::env::var("WXREADER_SELFTEST").ok().as_deref() == Some("1") {
                let _ = open_settings(app.handle());
                let out = std::env::var("WXREADER_SELFTEST_OUT")
                    .map(PathBuf::from)
                    .unwrap_or_else(|_| std::env::temp_dir().join("wxreader-selftest.json"));
                run_selftest(app.handle().clone(), out);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            reset_defaults,
            close_settings,
            quit_from_settings,
            open_settings_command,
            installed_fonts,
            window_state
        ])
        .run(tauri::generate_context!())
        .expect("error while running my-wxreader");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_from_explicit_false_enables_topmost_and_keeps_unfixed_origin() {
        let mut previous = Settings::default();
        previous.window.always_on_top = false;
        previous.window.fixed = false;
        previous.window.x = Some(321);
        previous.window.y = Some(123);
        previous.window.width = 640.0;
        previous.window.height = 900.0;
        let defaults = Settings::default().window;

        let target = reset_target_settings(&previous);

        assert!(target.window.always_on_top);
        assert!(!target.window.fixed);
        assert_eq!(target.window.x, Some(321));
        assert_eq!(target.window.y, Some(123));
        assert_eq!(target.window.width, defaults.width);
        assert_eq!(target.window.height, defaults.height);
    }

    #[test]
    fn reset_in_fixed_branch_keeps_geometry_and_fixed_but_restores_topmost() {
        let mut previous = Settings::default();
        previous.window.always_on_top = false;
        previous.window.fixed = true;
        previous.window.x = Some(-20);
        previous.window.y = Some(40);
        previous.window.width = 700.0;
        previous.window.height = 820.0;

        let target = reset_target_settings(&previous);

        assert!(target.window.always_on_top);
        assert!(target.window.fixed);
        assert_eq!(target.window.x, previous.window.x);
        assert_eq!(target.window.y, previous.window.y);
        assert_eq!(target.window.width, previous.window.width);
        assert_eq!(target.window.height, previous.window.height);
    }
}
