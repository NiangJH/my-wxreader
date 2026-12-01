//! Global shortcut parsing, registration and dispatch.
//!
//! Kept separate from window/tray lifecycles so a shortcut change can be
//! reasoned about (and rolled back) without walking the full app bootstrap.

use std::str::FromStr;
use std::sync::atomic::Ordering;

use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{
    GlobalShortcutExt, Shortcut, ShortcutEvent, ShortcutState,
};

use crate::{config, toggle_all, AppState};

fn parse_shortcut(value: &str) -> Result<Shortcut, String> {
    config::validate_shortcut_shape(value)?;
    Shortcut::from_str(value.trim()).map_err(|e| format!("快捷键“{value}”无法解析：{e}"))
}

fn hotkey_index(shortcuts: &config::ShortcutSettings, shortcut: &Shortcut) -> Option<usize> {
    for (idx, value) in [
        &shortcuts.boss,
        &shortcuts.next_page,
        &shortcuts.prev_page,
    ]
    .iter()
    .enumerate()
    {
        if let Ok(parsed) = parse_shortcut(value) {
            if &parsed == shortcut {
                return Some(idx);
            }
        }
    }
    None
}

fn vk_from_accelerator(value: &str) -> u32 {
    let key = value
        .split('+')
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .last()
        .unwrap_or("")
        .to_ascii_lowercase();
    if key.len() == 1 {
        let c = key.chars().next().unwrap();
        if c.is_ascii_alphabetic() {
            return c.to_ascii_uppercase() as u32;
        }
        if c.is_ascii_digit() {
            return c as u32;
        }
    }
    if let Some(rest) = key.strip_prefix('f') {
        if let Ok(n) = rest.parse::<u32>() {
            if (1..=24).contains(&n) {
                return 0x70 + n - 1;
            }
        }
    }
    match key.as_str() {
        "space" => 0x20,
        "enter" | "return" => 0x0D,
        "escape" | "esc" => 0x1B,
        "tab" => 0x09,
        "left" => 0x25,
        "up" => 0x26,
        "right" => 0x27,
        "down" => 0x28,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        _ => 0,
    }
}

fn update_tracker(app: &AppHandle, shortcuts: &config::ShortcutSettings) {
    let state = app.state::<AppState>();
    let values = [&shortcuts.boss, &shortcuts.next_page, &shortcuts.prev_page];
    for (idx, value) in values.iter().enumerate() {
        state
            .tracker
            .vks[idx]
            .store(vk_from_accelerator(value), Ordering::Relaxed);
        state.tracker.latched[idx].store(false, Ordering::Relaxed);
    }
}

pub(crate) fn register_hotkeys(
    app: &AppHandle,
    next: &config::ShortcutSettings,
    previous: Option<&config::ShortcutSettings>,
) -> Result<(), String> {
    let gs = app.global_shortcut();
    let next_shortcuts = [
        parse_shortcut(&next.boss)?,
        parse_shortcut(&next.next_page)?,
        parse_shortcut(&next.prev_page)?,
    ];

    let _ = gs.unregister_all();
    let mut registered: Vec<Shortcut> = Vec::new();
    for shortcut in &next_shortcuts {
        if let Err(_err) = gs.register(shortcut.clone()) {
            for done in &registered {
                let _ = gs.unregister(done.clone());
            }
            if let Some(prev) = previous {
                if let Ok(prev_shortcuts) = [
                    parse_shortcut(&prev.boss),
                    parse_shortcut(&prev.next_page),
                    parse_shortcut(&prev.prev_page),
                ]
                .into_iter()
                .collect::<Result<Vec<_>, _>>()
                {
                    for shortcut in &prev_shortcuts {
                        let _ = gs.register(shortcut.clone());
                    }
                }
            }
            return Err(format!(
                "快捷键“{}”注册失败（可能已被其他程序或系统占用），已回滚原设置",
                shortcut
            ));
        }
        registered.push(shortcut.clone());
    }
    update_tracker(app, next);
    Ok(())
}

pub(crate) fn on_shortcut(app: &AppHandle, shortcut: &Shortcut, event: ShortcutEvent) {
    if event.state != ShortcutState::Pressed {
        return;
    }
    let state = app.state::<AppState>();
    let settings = state.settings.lock().unwrap().clone();
    let Some(idx) = hotkey_index(&settings.shortcuts, shortcut) else {
        return;
    };
    if state.tracker.latched[idx].swap(true, Ordering::SeqCst) {
        return; // auto-repeat from a held key
    }
    match idx {
        0 => toggle_all(app),
        1 => turn_page(app, true),
        2 => turn_page(app, false),
        _ => {}
    }
}

pub(crate) fn turn_page(app: &AppHandle, forward: bool) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    if !main.is_visible().unwrap_or(false) {
        return;
    }
    // The user-visible promise is "window has focus": do not page a background
    // window while another application is in front.
    if !main.is_focused().unwrap_or(false) {
        return;
    }
    let js = format!(
        "window.__WXREADER_PAGE__ && window.__WXREADER_PAGE__({});",
        if forward { 1 } else { -1 }
    );
    let _ = main.eval(&js);
}
