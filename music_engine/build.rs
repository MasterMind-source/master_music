use std::{env, fs, path::PathBuf};

fn cpp() -> cc::Build {
    let mut build = cc::Build::new();
    build.cpp(true).std("c++17").include("vendor/world");
    // Upstream functions have C linkage but may throw inside the shim.
    if build.get_compiler().is_like_msvc() {
        build.flag("/EHs").flag("/EHc-");
    }
    build
}

// mmorise/World c794856b537758a3d300757db2e5e31685a822c2 uses paired raw
// new[]/delete[] throughout. Instrument only the build copies so a failed
// intermediate allocation unwinds all outstanding arrays in the current call.
fn guarded_source(source: &str) -> String {
    let mut out = String::from("#include \"world_c_api.h\"\n");
    for line in source.lines() {
        if let Some((prefix, expr)) = line.split_once("new ") {
            let array = expr.trim_end().strip_suffix("];").expect("WORLD new[]");
            out.push_str(&format!(
                "{prefix}world_scratch::track(new (std::nothrow) {array}]);"
            ));
        } else if let Some((prefix, expr)) = line.split_once("delete[] ") {
            let ptr = expr.trim_end().strip_suffix(';').expect("WORLD delete[]");
            out.push_str(&format!("{prefix}world_scratch::release({ptr});"));
        } else if line.trim() == "average /= noise_size;" {
            // The last synthesis pulse has no successor and zero noise samples.
            out.push_str("  if (noise_size > 0) average /= noise_size;");
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

fn main() {
    println!("cargo:rerun-if-changed=vendor/world");
    cpp()
        .file("vendor/world/world_c_api.cpp")
        .compile("world_c_api");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mut world = cpp();
    for unit in [
        "cheaptrick",
        "common",
        "d4c",
        "dio",
        "fft",
        "harvest",
        "matlabfunctions",
        "stonemask",
        "synthesis",
    ] {
        let src = fs::read_to_string(format!("vendor/world/{unit}.cpp")).unwrap();
        let path = out.join(format!("{unit}.cpp"));
        fs::write(&path, guarded_source(&src)).unwrap();
        world.file(path);
    }
    world.warnings(false).compile("world");
}
