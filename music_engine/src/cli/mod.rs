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
        Some("publish-vocal-bundle") if args.len() == 3 => {
            state::publish_vocal_bundle(Path::new(&args[1]), Path::new(&args[2]))?;
            Ok(json!({"published":true}))
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn publish_vocal_bundle_validates_parents_and_manifest() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path();
        let staging = parent.join(".master-vocal-export-staging");
        let manifest = staging.join("manifest.json");
        let output = parent.join("delivery");
        let child = parent.join("child");
        fs::create_dir(&child).unwrap();
        fs::create_dir(&staging).unwrap();
        fs::write(&manifest, b"{}").unwrap();
        let publish = |from: &Path, to: &Path| {
            run(&[
                "publish-vocal-bundle".into(),
                from.to_str().unwrap().into(),
                to.to_str().unwrap().into(),
            ])
        };
        let parent_with_traversal = child.join("..");
        for (from, to) in [
            (
                parent_with_traversal.join(staging.file_name().unwrap()),
                output.clone(),
            ),
            (staging.clone(), parent_with_traversal.join("delivery")),
            (staging.clone(), child.join("delivery")),
        ] {
            assert_eq!(publish(&from, &to).unwrap_err(), "invalid_output_dir");
        }
        fs::remove_file(&manifest).unwrap();
        fs::create_dir(&manifest).unwrap();
        assert_eq!(
            publish(&staging, &output).unwrap_err(),
            "invalid_output_dir"
        );
        fs::remove_dir(&manifest).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let other_file = parent.join("regular.json");
            fs::write(&other_file, b"{}").unwrap();
            symlink(&other_file, &manifest).unwrap();
            assert_eq!(
                publish(&staging, &output).unwrap_err(),
                "invalid_output_dir"
            );
            fs::remove_file(&manifest).unwrap();

            let staging_link = parent.join(".master-vocal-export-link");
            symlink(&staging, &staging_link).unwrap();
            fs::write(&manifest, b"{}").unwrap();
            assert_eq!(
                publish(&staging_link, &output).unwrap_err(),
                "invalid_output_dir"
            );

            let media = parent.join("media");
            fs::create_dir(&media).unwrap();
            let media_staging = media.join(staging.file_name().unwrap());
            fs::create_dir(&media_staging).unwrap();
            fs::write(media_staging.join("manifest.json"), b"{}").unwrap();
            let media_alias = parent.join("alias");
            symlink(&media, &media_alias).unwrap();
            assert_eq!(
                publish(
                    &media_alias.join(staging.file_name().unwrap()),
                    &media_alias.join("delivery")
                )
                .unwrap_err(),
                "invalid_protected_output"
            );
        }

        fs::write(&manifest, b"{}").unwrap();
        assert_eq!(
            publish(&staging, &output).unwrap(),
            json!({"published":true})
        );
        assert_eq!(fs::read(output.join("manifest.json")).unwrap(), b"{}");
    }
}
