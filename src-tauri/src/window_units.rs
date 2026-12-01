//! Pure logical/physical window-unit conversion.
//!
//! Contract: `config.json` stores **logical** (CSS/DIP) pixels, matching the
//! settings panel.  Tauri/Win32 report physical pixels.  Every boundary that
//! crosses into the OS converts here, so a 125%/150% display cannot apply a
//! logical value as a physical size.

pub fn clamp_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale >= 0.5 {
        scale
    } else {
        1.0
    }
}

pub fn physical_to_logical_position(value: i32, scale: f64) -> i32 {
    (value as f64 / clamp_scale(scale)).round() as i32
}

#[allow(dead_code)] // exercised by the standalone selftest; geometry only reads physical→logical
pub fn logical_to_physical_position(value: i32, scale: f64) -> i32 {
    (value as f64 * clamp_scale(scale)).round() as i32
}

pub fn physical_to_logical_size(value: u32, scale: f64) -> f64 {
    (value as f64 / clamp_scale(scale)).round()
}

pub fn logical_to_physical_size(value: f64, scale: f64) -> u32 {
    (value * clamp_scale(scale)).round().max(1.0) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_roundtrip_at_common_scales() {
        for scale in [1.0, 1.25, 1.5, 1.75, 2.0] {
            for logical in [320.0, 480.0, 520.0, 800.0, 1600.0] {
                let physical = logical_to_physical_size(logical, scale);
                let back = physical_to_logical_size(physical, scale);
                assert!((back - logical).abs() <= 1.0, "scale={scale} logical={logical} back={back}");
            }
        }
    }

    #[test]
    fn negative_positions_roundtrip() {
        for scale in [1.0, 1.25, 1.5] {
            for logical in [-1920, -1200, -1, 0, 80, 1600] {
                let physical = logical_to_physical_position(logical, scale);
                let back = physical_to_logical_position(physical, scale);
                assert!((back - logical).abs() <= 1, "scale={scale} logical={logical} back={back}");
            }
        }
    }

    #[test]
    fn invalid_scale_falls_back() {
        assert_eq!(clamp_scale(0.0), 1.0);
        assert_eq!(clamp_scale(f64::NAN), 1.0);
        assert_eq!(clamp_scale(0.49), 1.0);
    }
}
