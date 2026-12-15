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

fn parse_all(settings: &config::ShortcutSettings) -> Result<Vec<Shortcut>, String> {
    let mut shortcuts = Vec::with_capacity(3);
    shortcuts.push(parse_shortcut(&settings.boss)?);
    shortcuts.push(parse_shortcut(&settings.next_page)?);
    shortcuts.push(parse_shortcut(&settings.prev_page)?);
    Ok(shortcuts)
}

/// Build the user-facing failure text from the *actual* outcome of the
/// rollback attempt.  "已回滚原设置" is only allowed when the old shortcuts
/// were re-registered successfully and the partial new registrations were
/// cleaned up; a swallowed restore error must never be reported as success.
fn describe_registration_failure(
    failed: &Shortcut,
    cause: &str,
    cleanup_errors: &[String],
    restore_errors: Option<&[String]>,
) -> String {
    let mut message = format!(
        "快捷键“{failed}”注册失败（可能已被其他程序或系统占用）：{cause}"
    );
    match restore_errors {
        Some(errors) if errors.is_empty() => {
            if cleanup_errors.is_empty() {
                message.push_str("；已回滚原设置");
            } else {
                message.push_str(&format!(
                    "；旧快捷键已恢复，但清理本次已注册快捷键失败：{}",
                    cleanup_errors.join("；")
                ));
            }
        }
        Some(errors) => {
            message.push_str(&format!(
                "；原快捷键恢复失败：{}；当前快捷键可能不完整，请手动重新设置",
                errors.join("；")
            ));
            if !cleanup_errors.is_empty() {
                message.push_str(&format!(
                    "；清理本次已注册快捷键失败：{}",
                    cleanup_errors.join("；")
                ));
            }
        }
        None => {
            message.push_str("；没有可回滚的旧快捷键配置");
            if !cleanup_errors.is_empty() {
                message.push_str(&format!(
                    "；清理本次已注册快捷键失败：{}",
                    cleanup_errors.join("；")
                ));
            }
        }
    }
    message
}

/// Switch from one shortcut set to another and report rollback truthfully.
///
/// Kept independent from the Tauri `AppHandle` so the failure paths can be
/// exercised with a controllable registrar in unit tests.
fn apply_shortcut_switch<FAll, FReg, FUnreg>(
    unregister_all: FAll,
    mut register: FReg,
    unregister: FUnreg,
    next: &[Shortcut],
    previous: Option<&[Shortcut]>,
) -> Result<(), String>
where
    FAll: FnOnce() -> Result<(), String>,
    FReg: FnMut(&Shortcut) -> Result<(), String>,
    FUnreg: Fn(&Shortcut) -> Result<(), String>,
{
    if let Err(err) = unregister_all() {
        return Err(format!(
            "快捷键切换失败：清理现有快捷键失败：{err}；未应用新快捷键，原有快捷键可能已不完整，请手动核对"
        ));
    }

    let mut registered: Vec<Shortcut> = Vec::new();
    for shortcut in next {
        if let Err(cause) = register(shortcut) {
            let mut cleanup_errors = Vec::new();
            for done in &registered {
                if let Err(err) = unregister(done) {
                    cleanup_errors.push(format!("{done}：{err}"));
                }
            }
            let restore_errors = previous.map(|old_shortcuts| {
                let mut errors = Vec::new();
                for old in old_shortcuts {
                    if let Err(err) = register(old) {
                        errors.push(format!("{old}：{err}"));
                    }
                }
                errors
            });
            return Err(describe_registration_failure(
                shortcut,
                &cause,
                &cleanup_errors,
                restore_errors.as_deref(),
            ));
        }
        registered.push(shortcut.clone());
    }
    Ok(())
}

pub(crate) fn register_hotkeys(
    app: &AppHandle,
    next: &config::ShortcutSettings,
    previous: Option<&config::ShortcutSettings>,
) -> Result<(), String> {
    let gs = app.global_shortcut();
    let next_shortcuts = parse_all(next)?;
    let previous_shortcuts = previous.map(parse_all).transpose()?;

    apply_shortcut_switch(
        || gs.unregister_all().map_err(|e| e.to_string()),
        |shortcut| gs.register(shortcut.clone()).map_err(|e| e.to_string()),
        |shortcut| gs.unregister(shortcut.clone()).map_err(|e| e.to_string()),
        &next_shortcuts,
        previous_shortcuts.as_deref(),
    )?;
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
    // Page-turn keys are global: while the reader is on screen the user may be
    // typing in another application, so focus must not gate paging.  A window
    // the user cannot see (hidden by the boss key, or minimized) stays silent.
    // Paging only evaluates page JavaScript and never calls set_focus, so it
    // does not steal the active application's focus.
    if main.is_minimized().unwrap_or(false) {
        return;
    }
    let js = format!(
        "window.__WXREADER_PAGE__ && window.__WXREADER_PAGE__({});",
        if forward { 1 } else { -1 }
    );
    let _ = main.eval(&js);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashSet;

    /// Controllable registrar: the same failure paths as the real adapter, but
    /// without touching the user's global hotkeys or running instance.
    #[derive(Default)]
    struct FakeRegistrar {
        registered: RefCell<Vec<String>>,
        fail_register: HashSet<String>,
        fail_unregister: HashSet<String>,
    }

    impl FakeRegistrar {
        fn new(fail_register: &[&str], fail_unregister: &[&str]) -> Self {
            let canonical = |values: &[&str]| {
                values
                    .iter()
                    .map(|value| {
                        Shortcut::from_str(value)
                            .expect("test shortcut should parse")
                            .to_string()
                    })
                    .collect()
            };
            Self {
                registered: RefCell::new(Vec::new()),
                fail_register: canonical(fail_register),
                fail_unregister: canonical(fail_unregister),
            }
        }

        fn register(&self, shortcut: &Shortcut) -> Result<(), String> {
            let key = shortcut.to_string();
            if self.fail_register.contains(&key) {
                return Err(format!("模拟占用：{key}"));
            }
            self.registered.borrow_mut().push(key);
            Ok(())
        }

        fn unregister(&self, shortcut: &Shortcut) -> Result<(), String> {
            let key = shortcut.to_string();
            if self.fail_unregister.contains(&key) {
                return Err(format!("模拟清理失败：{key}"));
            }
            self.registered.borrow_mut().retain(|item| item != &key);
            Ok(())
        }
    }

    fn shortcuts(values: &[&str]) -> Vec<Shortcut> {
        values
            .iter()
            .map(|value| Shortcut::from_str(value).expect("test shortcut should parse"))
            .collect()
    }

    #[test]
    fn new_registration_failure_that_restores_old_keys_says_rolled_back() {
        let fake = FakeRegistrar::new(&["Alt+X"], &[]);
        let next = shortcuts(&["Alt+C", "Alt+X", "Alt+Z"]);
        let previous = shortcuts(&["Alt+V", "Alt+C", "Alt+Z"]);

        let result = apply_shortcut_switch(
            || Ok(()),
            |shortcut| fake.register(shortcut),
            |shortcut| fake.unregister(shortcut),
            &next,
            Some(&previous),
        );

        let error = result.expect_err("the new shortcut set must fail");
        assert!(error.contains("已回滚原设置"), "unexpected message: {error}");
        assert!(!error.contains("恢复失败"), "unexpected message: {error}");
        assert_eq!(fake.registered.borrow().len(), 3);
    }

    #[test]
    fn failed_restore_is_reported_and_never_claimed_as_rolled_back() {
        // Alt+C is both the first new key and part of the old set: the new
        // registration fails at Alt+X, then restoring the old Alt+C fails too.
        let fake = FakeRegistrar::new(&["Alt+X", "Alt+C"], &[]);
        let next = shortcuts(&["Alt+C", "Alt+X", "Alt+Z"]);
        let previous = shortcuts(&["Alt+V", "Alt+C", "Alt+Z"]);

        let result = apply_shortcut_switch(
            || Ok(()),
            |shortcut| fake.register(shortcut),
            |shortcut| fake.unregister(shortcut),
            &next,
            Some(&previous),
        );

        let error = result.expect_err("the new shortcut set must fail");
        assert!(
            error.contains("原快捷键恢复失败"),
            "unexpected message: {error}"
        );
        assert!(
            error.contains("当前快捷键可能不完整"),
            "unexpected message: {error}"
        );
        assert!(!error.contains("已回滚原设置"), "unexpected message: {error}");
        // Only the two old keys that could be registered are active.
        assert_eq!(fake.registered.borrow().len(), 2);
    }

    #[test]
    fn cleanup_failure_is_reported_even_when_old_keys_come_back() {
        let fake = FakeRegistrar::new(&["Alt+X"], &["Alt+C"]);
        let next = shortcuts(&["Alt+C", "Alt+X", "Alt+Z"]);
        let previous = shortcuts(&["Alt+V", "Alt+C", "Alt+Z"]);

        let result = apply_shortcut_switch(
            || Ok(()),
            |shortcut| fake.register(shortcut),
            |shortcut| fake.unregister(shortcut),
            &next,
            Some(&previous),
        );

        let error = result.expect_err("the new shortcut set must fail");
        assert!(
            error.contains("清理本次已注册快捷键失败"),
            "unexpected message: {error}"
        );
        assert!(error.contains("旧快捷键已恢复"), "unexpected message: {error}");
        assert!(!error.contains("已回滚原设置"), "unexpected message: {error}");
    }

    #[test]
    fn failure_without_previous_config_does_not_claim_rollback() {
        let fake = FakeRegistrar::new(&["Alt+C"], &[]);
        let next = shortcuts(&["Alt+C", "Alt+X", "Alt+Z"]);

        let result = apply_shortcut_switch(
            || Ok(()),
            |shortcut| fake.register(shortcut),
            |shortcut| fake.unregister(shortcut),
            &next,
            None,
        );

        let error = result.expect_err("the new shortcut set must fail");
        assert!(
            error.contains("没有可回滚的旧快捷键配置"),
            "unexpected message: {error}"
        );
        assert!(!error.contains("已回滚原设置"), "unexpected message: {error}");
    }

    #[test]
    fn cleanup_before_switch_fails_without_claiming_new_keys_were_applied() {
        let fake = FakeRegistrar::default();
        let next = shortcuts(&["Alt+C", "Alt+X", "Alt+Z"]);

        let result = apply_shortcut_switch(
            || Err("模拟卸载失败".to_string()),
            |shortcut| fake.register(shortcut),
            |shortcut| fake.unregister(shortcut),
            &next,
            None,
        );

        let error = result.expect_err("the switch must fail");
        assert!(
            error.contains("清理现有快捷键失败"),
            "unexpected message: {error}"
        );
        assert!(error.contains("未应用新快捷键"), "unexpected message: {error}");
        assert!(
            error.contains("原有快捷键可能已不完整"),
            "unexpected message: {error}"
        );
        assert!(fake.registered.borrow().is_empty());
    }
}
