use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

fn collect_files(base: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = entries.filter_map(Result::ok).collect();
    items.sort_by_key(|e| e.file_name());
    for entry in items {
        let path = entry.path();
        if path.is_dir() {
            collect_files(base, &path, out);
        } else if path.is_file() {
            let Ok(rel) = path.strip_prefix(base) else {
                continue;
            };
            let web_path = format!(
                "/{}",
                rel.components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/")
            );
            // Skip build metadata directories like /.vite/manifest.json from public serving.
            if web_path.starts_with("/.vite/") {
                continue;
            }
            out.push((web_path, path));
        }
    }
}

fn content_type(path: &str) -> &'static str {
    if path.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if path.ends_with(".js") || path.ends_with(".mjs") {
        "text/javascript; charset=utf-8"
    } else if path.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".woff2") {
        "font/woff2"
    } else {
        "application/octet-stream"
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist_dir = manifest_dir.join("web").join("dist");
    println!("cargo:rerun-if-changed={}", dist_dir.display());
    let mut files = Vec::new();
    if dist_dir.is_dir() {
        collect_files(&dist_dir, &dist_dir, &mut files);
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    if env::var("PROFILE").as_deref() == Ok("release")
        && !files.iter().any(|(p, _)| p == "/index.html")
    {
        panic!(
            "web/dist/index.html is missing; run pnpm run build (or packaging/build-web.sh) before building a release Console binary"
        );
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest = out_dir.join("embedded_assets.rs");
    let mut out = fs::File::create(&dest).expect("create embedded_assets.rs");
    writeln!(
        out,
        "pub struct EmbeddedAsset {{ pub path: &'static str, pub content_type: &'static str, pub bytes: &'static [u8] }}"
    )
    .unwrap();
    writeln!(out, "pub const EMBEDDED_ASSETS: &[EmbeddedAsset] = &[").unwrap();
    for (web_path, abs_path) in &files {
        println!("cargo:rerun-if-changed={}", abs_path.display());
        let ct = content_type(web_path);
        let escaped = abs_path.to_string_lossy().replace('\\', "\\\\");
        writeln!(
            out,
            "    EmbeddedAsset {{ path: {:?}, content_type: {:?}, bytes: include_bytes!(\"{}\") }},",
            web_path, ct, escaped
        )
        .unwrap();
    }
    writeln!(out, "];").unwrap();
}
