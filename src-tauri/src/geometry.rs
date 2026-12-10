//! Window geometry persistence and monitor visibility correction.
//!
//! Geometry is stored in logical pixels (the same unit used by the settings
//! panel), while Win32 and Tauri report physical pixels.  Monitor changes are
//! corrected narrowly: the window is moved (and only enlarged/shrunk when it
//! cannot fit) into a work area.  A fixed window keeps its fixed state.

use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

use crate::config::{WindowSettings, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH};
use crate::window_units::{
    logical_to_physical_size, physical_to_logical_position, physical_to_logical_size,
};
use crate::{window_control, AppState};

fn monitor_intersection_area(
    window: (i32, i32, u32, u32),
    area: &tauri::PhysicalRect<i32, u32>,
) -> u64 {
    let left = window.0.max(area.position.x);
    let top = window.1.max(area.position.y);
    let right = (window.0 as i64 + window.2 as i64)
        .min(area.position.x as i64 + area.size.width as i64) as i32;
    let bottom = (window.1 as i64 + window.3 as i64)
        .min(area.position.y as i64 + area.size.height as i64) as i32;
    if right <= left || bottom <= top {
        0
    } else {
        (right - left) as u64 * (bottom - top) as u64
    }
}

fn write_geometry(
    app: &AppHandle,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    allow_when_fixed: bool,
) {
    let state = app.state::<AppState>();
    let mut guard = state.settings.lock().unwrap();
    if guard.window.fixed && !allow_when_fixed {
        return;
    }
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let scale = main.scale_factor().unwrap_or(1.0);
    let logical_width = physical_to_logical_size(width, scale).clamp(MIN_WINDOW_WIDTH, 2560.0);
    let logical_height = physical_to_logical_size(height, scale).clamp(MIN_WINDOW_HEIGHT, 1600.0);
    let logical_x = physical_to_logical_position(x, scale);
    let logical_y = physical_to_logical_position(y, scale);
    let candidate = WindowSettings {
        x: Some(logical_x),
        y: Some(logical_y),
        width: logical_width,
        height: logical_height,
        fixed: guard.window.fixed,
        // Geometry capture must never rewrite the topmost preference; it is
        // owned by the settings form and its native apply/rollback path.
        always_on_top: guard.window.always_on_top,
    };
    if guard.window == candidate {
        return;
    }
    let mut next = guard.clone();
    next.window = candidate;
    match state.store.save(&next) {
        Ok(()) => {
            *guard = next;
        }
        Err(err) => state.store.log(&format!("geometry save failed: {err}")),
    }
}

pub fn capture_geometry(app: &AppHandle, force: bool, allow_when_fixed: bool) {
    let state = app.state::<AppState>();
    if !force {
        let mut last = state.last_geometry_save.lock().unwrap();
        if last.elapsed() < std::time::Duration::from_millis(400) {
            return;
        }
        *last = std::time::Instant::now();
    }
    if state.settings.lock().unwrap().window.fixed && !allow_when_fixed {
        return;
    }
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) else {
        return;
    };
    write_geometry(app, pos.x, pos.y, size.width, size.height, allow_when_fixed);
}

/// Read the real outer rect and put it into a settings snapshot.  Used when a
/// window becomes fixed (or is reset while fixed), so a quick drag followed by
/// a toggle cannot persist a stale geometry from the throttled move event.
pub fn snapshot_geometry(app: &AppHandle, target: &mut WindowSettings) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let (Ok(pos), Ok(size), Ok(scale)) =
        (main.outer_position(), main.outer_size(), main.scale_factor())
    else {
        return;
    };
    let scale = scale.max(0.5);
    target.x = Some(physical_to_logical_position(pos.x, scale));
    target.y = Some(physical_to_logical_position(pos.y, scale));
    target.width = physical_to_logical_size(size.width, scale).clamp(MIN_WINDOW_WIDTH, 2560.0);
    target.height = physical_to_logical_size(size.height, scale).clamp(MIN_WINDOW_HEIGHT, 1600.0);
}

pub fn apply_window_size(app: &AppHandle, window: &WindowSettings) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    if window.fixed {
        return;
    }
    // The settings schema is logical pixels.  Convert exactly once at the OS
    // boundary; never pass the stored value straight into PhysicalSize.
    let Ok(scale) = main.scale_factor() else {
        return;
    };
    let width = logical_to_physical_size(window.width.max(MIN_WINDOW_WIDTH), scale);
    let height = logical_to_physical_size(window.height.max(MIN_WINDOW_HEIGHT), scale);
    let _ = main.set_size(PhysicalSize::new(width, height));
}

/// Keep the window inside a monitor work area.  Returns true when it moved or
/// resized.  The correction is permitted even in fixed mode (D-V2-02), but the
/// fixed flag itself is preserved.
pub fn ensure_visible(app: &AppHandle) -> bool {
    let Some(main) = app.get_webview_window("main") else {
        return false;
    };
    let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) else {
        return false;
    };
    let Ok(monitors) = main.available_monitors() else {
        return false;
    };
    if monitors.is_empty() {
        window_control::begin_visibility_change();
        let _ = main.center();
        window_control::end_visibility_change();
        capture_geometry(app, true, true);
        return true;
    }

    let window = (pos.x, pos.y, size.width, size.height);
    let best = monitors
        .iter()
        .max_by_key(|monitor| monitor_intersection_area(window, monitor.work_area()))
        .or_else(|| monitors.first());
    let Some(monitor) = best else {
        return false;
    };
    let area = monitor.work_area();
    let area_left = area.position.x;
    let area_top = area.position.y;
    let area_right = area_left as i64 + area.size.width as i64;
    let area_bottom = area_top as i64 + area.size.height as i64;

    let mut width = size.width.min(area.size.width.max(1));
    let mut height = size.height.min(area.size.height.max(1));
    let min_width = (MIN_WINDOW_WIDTH * monitor.scale_factor()).round() as u32;
    let min_height = (MIN_WINDOW_HEIGHT * monitor.scale_factor()).round() as u32;
    width = width.max(min_width.min(area.size.width.max(1)));
    height = height.max(min_height.min(area.size.height.max(1)));

    let max_x = (area_right - width as i64).max(area_left as i64) as i32;
    let max_y = (area_bottom - height as i64).max(area_top as i64) as i32;
    let x = pos.x.clamp(area_left, max_x);
    let y = pos.y.clamp(area_top, max_y);
    let changed = x != pos.x || y != pos.y || width != size.width || height != size.height;
    if !changed {
        return false;
    }

    window_control::begin_visibility_change();
    if width != size.width || height != size.height {
        let _ = main.set_size(PhysicalSize::new(width, height));
    }
    let _ = main.set_position(PhysicalPosition::new(x, y));
    window_control::end_visibility_change();
    capture_geometry(app, true, true);
    true
}

pub fn current_window_rect(window: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    let pos = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some((pos.x, pos.y, size.width, size.height))
}
