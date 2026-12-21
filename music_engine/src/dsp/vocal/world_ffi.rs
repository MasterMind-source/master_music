//! Owned, contiguous WORLD matrices. The last row may be an endpoint,
//! unlike the half-open, integer-hop pYIN track.
use std::ffi::c_int;

mod raw {
    use super::c_int;

    unsafe extern "C" {
        pub fn world_get_fft_size(fs: c_int) -> c_int;
        pub fn world_get_f0_length(fs: c_int, n: c_int, period_ms: f64) -> c_int;
        pub fn world_analyze(
            fs: c_int,
            x: *const f64,
            n: c_int,
            fft: c_int,
            f0: *mut f64,
            frames: c_int,
            sp: *mut f64,
            sp_len: usize,
            ap: *mut f64,
            ap_len: usize,
        ) -> c_int;
        pub fn world_synthesize(
            fs: c_int,
            f0: *const f64,
            frames: c_int,
            fft: c_int,
            sp: *const f64,
            sp_len: usize,
            ap: *const f64,
            ap_len: usize,
            y: *mut f64,
            n: c_int,
        ) -> c_int;
    }
}

pub const HOP_MS: f64 = 5.0;

#[derive(Debug)]
pub struct WorldAnalysisData {
    pub sample_rate: u32,
    pub samples: usize,
    pub fft_size: usize,
    pub f0: Vec<f64>,
    pub spectrogram: Vec<f64>,
    pub aperiodicity: Vec<f64>,
}

pub(super) fn buffer<T: Copy>(length: usize, value: T) -> Result<Vec<T>, String> {
    let mut data = Vec::new();
    data.try_reserve_exact(length).map_err(|e| e.to_string())?;
    data.resize(length, value);
    Ok(data)
}

fn dimensions(rate: u32, samples: usize) -> Result<(usize, usize, usize), String> {
    if !(16000..=192000).contains(&rate)
        || !(rate.div_ceil(200) as usize..=12 * rate as usize).contains(&samples)
    {
        return Err("invalid WORLD rate or block length".into());
    }
    // SAFETY: bounded scalar arguments only. Use WORLD's own rounding.
    let (fft, frames) = unsafe {
        (
            raw::world_get_fft_size(rate as c_int),
            raw::world_get_f0_length(rate as c_int, samples as c_int, HOP_MS),
        )
    };
    if !(2..=2401).contains(&frames)
        || !(1024..=16384).contains(&fft)
        || !(fft as usize).is_power_of_two()
    {
        return Err("invalid WORLD dimensions".into());
    }
    let cells = frames as usize * (fft as usize / 2 + 1);
    Ok((fft as usize, frames as usize, cells))
}

fn status(code: c_int) -> Result<(), String> {
    Err(match code {
        0 => return Ok(()),
        -1 => "invalid WORLD arguments",
        -2 => "WORLD allocation failed",
        -3 => "WORLD length overflow",
        _ => "WORLD internal error",
    }
    .into())
}

pub fn world_analyze(x: &[f64], sample_rate: u32) -> Result<WorldAnalysisData, String> {
    let (fft_size, frames, cells) = dimensions(sample_rate, x.len())?;
    if x.iter().any(|v| !v.is_finite() || v.abs() > 16.0) {
        return Err("invalid WORLD PCM".into());
    }
    let mut data = WorldAnalysisData {
        sample_rate,
        samples: x.len(),
        fft_size,
        f0: buffer(frames, 0.)?,
        spectrogram: buffer(cells, 0.)?,
        aperiodicity: buffer(cells, 0.)?,
    };
    // SAFETY: separate live allocations, sized from the native queries above.
    // The shim writes only these arrays, synchronously, without retaining them.
    status(unsafe {
        raw::world_analyze(
            sample_rate as c_int,
            x.as_ptr(),
            x.len() as c_int,
            fft_size as c_int,
            data.f0.as_mut_ptr(),
            frames as c_int,
            data.spectrogram.as_mut_ptr(),
            cells,
            data.aperiodicity.as_mut_ptr(),
            cells,
        )
    })?;
    Ok(data)
}

pub fn world_synthesize(data: &WorldAnalysisData) -> Result<Vec<f64>, String> {
    let (fft, frames, cells) = dimensions(data.sample_rate, data.samples)?;
    if data.fft_size != fft
        || data.f0.len() != frames
        || data.spectrogram.len() != cells
        || data.aperiodicity.len() != cells
        || data
            .f0
            .iter()
            .any(|&v| v != 0. && !(65.0..=1100.).contains(&v))
        || data.spectrogram.iter().any(|&v| !(v > 0. && v <= 1e12))
        || data.aperiodicity.iter().any(|v| !(0.0..=1.).contains(v))
    {
        return Err("invalid WORLD synthesis data".into());
    }
    let mut output = buffer(data.samples, 0.)?;
    // SAFETY: all three validated slices outlive the synchronous call.
    // Output is uniquely owned and its length fits in c_int.
    status(unsafe {
        raw::world_synthesize(
            data.sample_rate as c_int,
            data.f0.as_ptr(),
            frames as c_int,
            fft as c_int,
            data.spectrogram.as_ptr(),
            cells,
            data.aperiodicity.as_ptr(),
            cells,
            output.as_mut_ptr(),
            output.len() as c_int,
        )
    })?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_pcm_and_dimensions() {
        for rate in [0, 15999, 192001, u32::MAX] {
            assert!(world_analyze(&[0.; 960], rate).is_err());
        }
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, f64::MAX] {
            assert!(world_analyze(&[value; 240], 48000).is_err());
        }
        assert!(world_analyze(&[], 48000).is_err());
        assert!(world_analyze(&[0.; 239], 48000).is_err());
        let mut data = world_analyze(&[0.; 240], 48000).unwrap();
        assert!(world_synthesize(&data)
            .unwrap()
            .iter()
            .all(|v| v.is_finite()));
        data.f0[0] = f64::NAN;
        assert!(world_synthesize(&data).is_err());
        data.f0[0] = 0.;
        data.aperiodicity[0] = f64::INFINITY;
        assert!(world_synthesize(&data).is_err());
        data.aperiodicity[0] = 1.;
        data.spectrogram.pop();
        assert!(world_synthesize(&data).is_err());
        data.samples = usize::MAX;
        assert!(world_synthesize(&data).is_err());
    }

    #[test]
    fn native_rejects_bad_buffers_before_writing() {
        let x = [0.; 240];
        let mut f0 = [0.; 2];
        let mut sp = vec![0.; 2050];
        let mut ap = vec![0.; 2050];
        let mut y = [1.; 240];
        // SAFETY: all buffers except the deliberate null have full capacity.
        // Null and inconsistent declared sizes are specified error cases.
        unsafe {
            assert_eq!(raw::world_get_f0_length(48000, i32::MAX, HOP_MS), -3);
            assert_eq!(raw::world_get_f0_length(48000, 240, f64::NAN), -1);
            assert_eq!(raw::world_get_fft_size(15999), -1);
            for (input, fft, frames, cells) in [
                (std::ptr::null(), 2048, 2, sp.len()),
                (x.as_ptr(), 1024, 2, sp.len()),
                (x.as_ptr(), 2048, 1, sp.len()),
                (x.as_ptr(), 2048, 2, sp.len() - 1),
            ] {
                assert_eq!(
                    raw::world_analyze(
                        48000,
                        input,
                        240,
                        fft,
                        f0.as_mut_ptr(),
                        frames,
                        sp.as_mut_ptr(),
                        cells,
                        ap.as_mut_ptr(),
                        ap.len()
                    ),
                    -1
                );
            }
            f0[1] = f64::NAN;
            assert_eq!(
                raw::world_synthesize(
                    48000,
                    f0.as_ptr(),
                    2,
                    2048,
                    sp.as_ptr(),
                    sp.len(),
                    ap.as_ptr(),
                    ap.len(),
                    y.as_mut_ptr(),
                    240
                ),
                -1
            );
        }
        assert_eq!(y, [1.; 240]);
    }

    #[test]
    fn deterministic_parallel_synthesis() {
        for rate in [16000, 44100, 192000] {
            let x: Vec<_> = (0..rate / 8)
                .map(|i| (i as f64 * std::f64::consts::TAU * 220. / rate as f64).sin() * 0.2)
                .collect();
            let data = world_analyze(&x, rate).unwrap();
            assert!(data.f0.iter().any(|v| (v - 220.).abs() < 5.));
            std::thread::scope(|s| {
                let other = s.spawn(|| world_synthesize(&data).unwrap());
                let y = world_synthesize(&data).unwrap();
                assert_eq!(y, other.join().unwrap());
                assert!(y.iter().any(|v| v.abs() > 0.01));
            });
        }
    }
}
