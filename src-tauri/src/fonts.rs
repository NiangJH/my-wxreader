//! Installed-font probing via GDI.
//!
//! We intentionally do not ship a font package or download fonts. A font that is
//! not installed must not be saved as "successfully applied" (D3); the caller
//! keeps the previous valid font and warns the user.

use std::cell::RefCell;
use std::sync::OnceLock;
use windows_sys::Win32::Graphics::Gdi::{
    EnumFontFamiliesExW, GetDC, ReleaseDC, DEFAULT_CHARSET, ENUMLOGFONTEXW, LOGFONTW,
    TEXTMETRICW,
};

thread_local! {
    static COLLECTED: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

static FONT_CACHE: OnceLock<Vec<String>> = OnceLock::new();

unsafe extern "system" fn enum_cb(
    logfont: *const LOGFONTW,
    _text_metric: *const TEXTMETRICW,
    _font_type: u32,
    _lparam: isize,
) -> i32 {
    if logfont.is_null() {
        return 1;
    }
    // The callback receives an ENUMLOGFONTEXW; only the LOGFONTW prefix is used.
    let ex = logfont as *const ENUMLOGFONTEXW;
    let face = &(*ex).elfLogFont.lfFaceName;
    let end = face.iter().position(|c| *c == 0).unwrap_or(face.len());
    let name = String::from_utf16_lossy(&face[..end]);
    if !name.is_empty() {
        COLLECTED.with(|list| list.borrow_mut().push(name));
    }
    1
}

fn installed_fonts() -> &'static Vec<String> {
    FONT_CACHE.get_or_init(|| {
        COLLECTED.with(|list| list.borrow_mut().clear());
        let mut logfont: LOGFONTW = unsafe { std::mem::zeroed() };
        logfont.lfCharSet = DEFAULT_CHARSET as u8;
        unsafe {
            let hdc = GetDC(std::ptr::null_mut());
            if !hdc.is_null() {
                let _ = EnumFontFamiliesExW(
                    hdc,
                    &logfont,
                    Some(enum_cb),
                    0,
                    0,
                );
                let _ = ReleaseDC(std::ptr::null_mut(), hdc);
            }
        }
        let mut names = COLLECTED.with(|list| list.borrow_mut().clone());
        names.sort();
        names.dedup();
        names
    })
}

fn normalize(name: &str) -> String {
    name.trim().trim_start_matches('@').to_ascii_lowercase()
}

fn aliases(target: &str) -> Vec<String> {
    let mut list = vec![target.to_string()];
    let pairs = [
        ("microsoft yahei", "微软雅黑"),
        ("microsoft yahei ui", "微软雅黑"),
        ("simsun", "宋体"),
        ("nsimsun", "新宋体"),
        ("simhei", "黑体"),
        ("kaiti", "楷体"),
        ("fangsong", "仿宋"),
        ("microsoft jhenghei", "微软正黑体"),
        ("dengxian", "等线"),
    ];
    for (english, chinese) in pairs {
        if target == english {
            list.push(chinese.to_string());
        } else if target == chinese {
            list.push(english.to_string());
        }
    }
    list
}

/// True when `name` matches an installed family (including "A & B" alias rows
/// and common localized family names).
pub fn is_installed(name: &str) -> bool {
    let target = normalize(name);
    if target.is_empty() {
        return false;
    }
    let wanted = aliases(&target);
    installed_fonts().iter().any(|row| {
        let row = normalize(row);
        wanted.iter().any(|candidate| {
            row == *candidate
                || row.starts_with(&format!("{candidate} "))
                || row.starts_with(&format!("{candidate}&"))
                || row
                    .split('&')
                    .any(|part| normalize(part).trim_matches('"') == *candidate)
        })
    })
}

/// A safe fallback that is present on supported Windows versions.
pub fn fallback_family() -> &'static str {
    for candidate in ["Microsoft YaHei", "SimSun", "Segoe UI", "Arial"] {
        if is_installed(candidate) {
            return candidate;
        }
    }
    "Segoe UI"
}

pub fn installed_font_list() -> Vec<String> {
    installed_fonts().clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn common_fonts_are_detected() {
        assert!(is_installed("Microsoft YaHei"));
        assert!(is_installed("Arial"));
        assert!(is_installed("Segoe UI"));
    }

    #[test]
    fn missing_font_is_rejected() {
        assert!(!is_installed("DFIS187-Missing-Font"));
    }
}
