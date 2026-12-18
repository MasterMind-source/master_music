mod copy_project;
use crate::{
    dsp::midi_export,
    model::*,
    protocol::{self, project},
    sound::Catalog,
    state,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};
fn options(
    args: &[String],
    allowed: &[&str],
    flags: &[&str],
) -> Res<(Vec<String>, BTreeMap<String, String>)> {
    let mut positionals = vec![];
    let mut opts = BTreeMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg.starts_with('-') {
            if !allowed.contains(&arg.as_str()) || opts.contains_key(arg) {
                return err("invalid_cli_arguments");
            }
            let value = if flags.contains(&arg.as_str()) {
                String::new()
            } else {
                i += 1;
                args.get(i)
                    .filter(|s| !s.starts_with('-'))
                    .ok_or("invalid_cli_arguments")?
                    .clone()
            };
            opts.insert(arg.clone(), value);
        } else {
            positionals.push(arg.clone());
        }
        i += 1;
    }
    Ok((positionals, opts))
}
pub fn run(args: &[String]) -> Res<Value> {
    match args.first().map(String::as_str) {
        Some("library-import") if args.len() == 4 => {
            let meta: Value = serde_json::from_str(&args[3]).map_err(|_| "invalid_input")?;
            Catalog::new()?.import_managed(&args[1], &state::absolute(Path::new(&args[2]))?, &meta)
        }
        Some("copy-project") => {
            let (pos, opts) = options(&args[1..], &["--relative-media"], &["--relative-media"])?;
            if !(2..=3).contains(&pos.len()) {
                return err("invalid_cli_arguments");
            }
            copy_project::copy(
                Path::new(&pos[0]),
                Path::new(&pos[1]),
                pos.get(2).map(Path::new),
                opts.contains_key("--relative-media"),
            )
        }
        Some("validate") => {
            if args.len() != 2 {
                return err("invalid_cli_arguments");
            }
            let p = project::load(Path::new(&args[1]), &mut Catalog::new()?)?;
            Ok(json!({"valid":true,"track_count":p.tracks.len(),"project":project::dump(&p)}))
        }
        Some("render") => {
            let (pos, opts) = options(
                &args[1..],
                &["-o", "--stems", "--midi", "--json-report"],
                &["--midi", "--json-report"],
            )?;
            if pos.len() != 1 {
                return err("invalid_cli_arguments");
            }
            let out = opts.get("-o").ok_or("invalid_output_dir")?;
            let mut catalog = Catalog::new()?;
            let p = project::load(Path::new(&pos[0]), &mut catalog)?;
            let stems = match opts.get("--stems").map(String::as_str) {
                None => json!([]),
                Some("all") => json!("all"),
                Some(s) if !s.is_empty() => json!(s.split(',').collect::<Vec<_>>()),
                _ => return err("invalid_track_ids"),
            };
            // Validate MIDI completely before producing any requested bundle files.
            let midi = if opts.contains_key("--midi") {
                Some((
                    catalog.artifact(&Path::new(out).join("project.mid"), true)?,
                    midi_export::encode(&p, &catalog)?,
                ))
            } else {
                None
            };
            let mut report =
                protocol::bundle::render(&p, &catalog, &json!({"out_dir":out,"track_ids":stems}))?;
            if let Some((target, bytes)) = midi {
                target.write_bytes(&bytes)?;
                report["midi"] = json!({"artifact":"project.mid","format":1,"ppq":480});
            }
            Ok(report)
        }
        Some("pack") => {
            let (pos, opts) = options(&args[1..], &["--pack-id", "--registry"], &[])?;
            if let Some(path) = opts.get("--registry") {
                std::env::set_var("HME_SOUND_REGISTRY", path);
            }
            let mut c = Catalog::new()?;
            match pos.first().map(String::as_str) {
                Some("list") if pos.len() == 1 && !opts.contains_key("--pack-id") => {
                    c.pack_handle("sound_pack_list", &json!({}))
                }
                Some("import") if pos.len() == 2 => {
                    let mut q = json!({"path":pos[1]});
                    if let Some(id) = opts.get("--pack-id") {
                        q["pack_id"] = json!(id);
                    }
                    c.pack_handle("sound_pack_import", &q)
                }
                _ => err("invalid_cli_arguments"),
            }
        }
        _ => err("invalid_cli_arguments"),
    }
}
