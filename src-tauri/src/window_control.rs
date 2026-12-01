//! Native frameless-window behavior.
//!
//! The reader page has no local IPC capability, so drag/resize must be handled
//! by the native window rather than by injected JavaScript.  This module owns
//! the WM_NCHITTEST hit regions and the fixed-state guards.  It deliberately
//! only affects this window: global hotkeys and other applications are never
//! touched.

use std::sync::atomic::{AtomicBool, Ordering};

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::ScreenToClient;
use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetWindowRect, HTBOTTOM, HTBOTTOMLEFT, HTBOTTOMRIGHT, HTCAPTION, HTCLIENT,
    HTLEFT, HTRIGHT, HTTOP, HTTOPLEFT, HTTOPRIGHT, SC_MAXIMIZE, SC_MOVE, SC_SIZE, SWP_NOMOVE,
    SWP_NOSIZE, WM_NCHITTEST, WM_NCLBUTTONDBLCLK, WM_SYSCOMMAND, WM_WINDOWPOSCHANGING, WINDOWPOS,
};

const SUBCLASS_ID: usize = 0x5758_5231; // "WXR1"
const RESIZE_BORDER: i32 = 6;
const TOP_RESIZE_BORDER: i32 = 5;
const TOP_DRAG_HEIGHT: i32 = 34;

static FIXED: AtomicBool = AtomicBool::new(false);
static ALLOW_VISIBILITY_CHANGE: AtomicBool = AtomicBool::new(false);

pub fn set_fixed(fixed: bool) {
    FIXED.store(fixed, Ordering::SeqCst);
}

pub fn is_fixed() -> bool {
    FIXED.load(Ordering::SeqCst)
}

/// Screen changes (monitor removal, resolution/DPI change) are allowed to move
/// a fixed window just enough to keep it visible.  The normal OS/user guards
/// stay active before and after this narrow window.
pub fn begin_visibility_change() {
    ALLOW_VISIBILITY_CHANGE.store(true, Ordering::SeqCst);
}

pub fn end_visibility_change() {
    ALLOW_VISIBILITY_CHANGE.store(false, Ordering::SeqCst);
}

pub fn install(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    unsafe {
        SetWindowSubclass(
            hwnd as HWND,
            Some(subclass_proc),
            SUBCLASS_ID,
            0,
        ) != 0
    }
}

unsafe extern "system" fn subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _subclass_id: usize,
    _ref_data: usize,
) -> LRESULT {
    let fixed = FIXED.load(Ordering::SeqCst);
    match msg {
        WM_NCHITTEST if fixed => HTCLIENT as LRESULT,
        WM_NCHITTEST => hit_test(hwnd, lparam),
        WM_NCLBUTTONDBLCLK if fixed => 0,
        WM_NCLBUTTONDBLCLK => {
            // The top strip is a custom drag region, not a title bar.  Do not
            // let a double click maximize the frameless window.
            let hit = hit_test(hwnd, lparam);
            if hit == HTCAPTION as LRESULT {
                0
            } else {
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
        }
        WM_SYSCOMMAND if fixed => {
            let command = (wparam as u32) & 0xFFF0;
            if command == SC_SIZE || command == SC_MOVE || command == SC_MAXIMIZE {
                0
            } else {
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
        }
        WM_WINDOWPOSCHANGING if fixed && !ALLOW_VISIBILITY_CHANGE.load(Ordering::SeqCst) => {
            keep_locked_geometry(hwnd, lparam);
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

unsafe fn hit_test(hwnd: HWND, lparam: LPARAM) -> LRESULT {
    let screen_x = (lparam & 0xffff) as i16 as i32;
    let screen_y = ((lparam >> 16) & 0xffff) as i16 as i32;
    let mut point = POINT {
        x: screen_x,
        y: screen_y,
    };
    if ScreenToClient(hwnd, &mut point) == 0 {
        return HTCLIENT as LRESULT;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if GetClientRect(hwnd, &mut rect) == 0 {
        return HTCLIENT as LRESULT;
    }
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width <= 0 || height <= 0 {
        return HTCLIENT as LRESULT;
    }

    let left = point.x < RESIZE_BORDER;
    let right = point.x >= width - RESIZE_BORDER;
    let top = point.y < TOP_RESIZE_BORDER;
    let bottom = point.y >= height - RESIZE_BORDER;

    if left && top {
        return HTTOPLEFT as LRESULT;
    }
    if right && top {
        return HTTOPRIGHT as LRESULT;
    }
    if left && bottom {
        return HTBOTTOMLEFT as LRESULT;
    }
    if right && bottom {
        return HTBOTTOMRIGHT as LRESULT;
    }
    if left {
        return HTLEFT as LRESULT;
    }
    if right {
        return HTRIGHT as LRESULT;
    }
    if bottom {
        return HTBOTTOM as LRESULT;
    }
    if top {
        return HTTOP as LRESULT;
    }
    if point.y < TOP_DRAG_HEIGHT {
        return HTCAPTION as LRESULT;
    }
    HTCLIENT as LRESULT
}

unsafe fn keep_locked_geometry(hwnd: HWND, lparam: LPARAM) {
    let Some(window_pos) = (lparam as *mut WINDOWPOS).as_mut() else {
        return;
    };
    // Visibility-only changes (show/hide, z-order) do not carry position/size
    // updates and must continue to work.
    if window_pos.flags & (SWP_NOMOVE | SWP_NOSIZE) == (SWP_NOMOVE | SWP_NOSIZE) {
        return;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if GetWindowRect(hwnd, &mut rect) == 0 {
        return;
    }
    let current_width = rect.right - rect.left;
    let current_height = rect.bottom - rect.top;
    if window_pos.x == rect.left
        && window_pos.y == rect.top
        && window_pos.cx == current_width
        && window_pos.cy == current_height
    {
        return;
    }
    window_pos.x = rect.left;
    window_pos.y = rect.top;
    window_pos.cx = current_width;
    window_pos.cy = current_height;
    window_pos.flags |= SWP_NOMOVE | SWP_NOSIZE;
}
