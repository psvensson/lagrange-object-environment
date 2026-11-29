//! Native process bootstrap, viewer, and manual offscreen Component driver.
//! `view` opens the native Project viewer; `check-locale` reports effective
//! locale categories across GTK initialization and the embedded JSON parser.
//! The default driver runs one Component instance on box.glb offscreen:
//!
//!   cargo run --release --locked [-- --asset box|box-big --frames N --width W --height H --dump-ppm PATH]
//!
//! (`rust-toolchain.toml` selects the pinned compiler; do not bypass it with
//! `rustup run stable`, and keep `--locked` so Cargo.lock is never rewritten.)

use std::{collections::HashMap, ffi::CStr};

use lagrange_host_linux::{
    box_big_glb_bytes, box_glb_bytes, component_hash,
    js_env::{
        actor::{JsEnvActor, ShutdownOutcome},
        EmbeddedLoader,
    },
    mesh_pixels, GlbHost,
};
use serde_json::{json, Value};

fn main() -> anyhow::Result<()> {
    // SAFETY: this is the first application action in synchronous main, before
    // logging, GTK, executor construction, or any application worker exists.
    unsafe {
        initialize_process_locale()?;
    }
    env_logger::init();
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run())
}

/// Sole production owner of the process locale. No caller may change it later.
///
/// # Safety
/// Call exactly once at process startup, before GTK or any worker is started:
/// libc locale mutation is process-global and is not thread-safe.
unsafe fn initialize_process_locale() -> anyhow::Result<()> {
    anyhow::ensure!(
        !unsafe { libc::setlocale(libc::LC_ALL, c"".as_ptr()) }.is_null(),
        "Cannot initialize the native process locale from the environment."
    );
    anyhow::ensure!(
        !unsafe { libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr()) }.is_null(),
        "Cannot establish the native C numeric locale."
    );
    // GTK otherwise calls setlocale(LC_ALL, "") and undoes the numeric override.
    // Its pre-init API preserves the other categories selected above.
    gtk4::disable_setlocale();
    Ok(())
}

// These are read-only observations of the frozen process locale. Copy each C
// string immediately, before another libc query can reuse its backing storage.
unsafe fn locale_text(value: *const libc::c_char) -> anyhow::Result<String> {
    anyhow::ensure!(!value.is_null(), "Cannot inspect the native process locale.");
    unsafe { CStr::from_ptr(value) }
        .to_str()
        .map(str::to_owned)
        .map_err(|_| anyhow::anyhow!("Native locale diagnostic text is not UTF-8."))
}

fn locale_snapshot() -> anyhow::Result<Value> {
    let category =
        |category| unsafe { locale_text(libc::setlocale(category, std::ptr::null())) };
    let numeric = category(libc::LC_NUMERIC)?;
    let ctype = category(libc::LC_CTYPE)?;
    let messages = category(libc::LC_MESSAGES)?;
    let time = category(libc::LC_TIME)?;
    let decimal_point = unsafe {
        let conventions = libc::localeconv();
        anyhow::ensure!(!conventions.is_null(), "Cannot inspect numeric conventions.");
        locale_text((*conventions).decimal_point)?
    };
    let monday = unsafe { locale_text(libc::nl_langinfo(libc::DAY_2))? };
    Ok(json!({"numeric": numeric, "ctype": ctype, "messages": messages,
        "time": time, "decimalPoint": decimal_point, "monday": monday}))
}

async fn check_locale() -> anyhow::Result<()> {
    let before = locale_snapshot()?;
    gtk4::init().map_err(|_| anyhow::anyhow!("Cannot open the native display."))?;
    let after = locale_snapshot()?;
    let actor = JsEnvActor::spawn(EmbeddedLoader::new()).map_err(anyhow::Error::msg)?;
    let parsed = actor
        .eval_async("({array: JSON.parse('[0,1]'), fractions: JSON.parse('[1.5,-2.75,6.25e-2]')})")
        .await
        .map_err(|_| anyhow::anyhow!("Native locale JSON evaluation failed."))
        .and_then(|text| serde_json::from_str::<Value>(&text).map_err(anyhow::Error::from));
    // Even evaluation or result-decoding failure must drain and join the actor.
    let shutdown = actor.shutdown().await;
    anyhow::ensure!(
        shutdown == ShutdownOutcome::Clean,
        "Native locale diagnostic actor shutdown was incomplete."
    );
    let report = json!({"protocol": "native-locale-check/v1",
        "beforeGtk": before, "afterGtk": after, "json": parsed?});
    println!("{}", serde_json::to_string(&report)?);
    Ok(())
}

async fn run() -> anyhow::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("check-locale") {
        anyhow::ensure!(
            std::env::args().count() == 2,
            "check-locale accepts no arguments."
        );
        return check_locale().await;
    }
    if std::env::args().nth(1).as_deref() == Some("view") {
        return lagrange_host_linux::native_viewer::cli::run(
            std::env::args().skip(2).collect(), tokio::runtime::Handle::current());
    }

    let mut asset = "box".to_string();
    let mut frames = 5usize;
    let mut width = 320u32;
    let mut height = 200u32;
    let mut dump_ppm: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--asset" => asset = args.next().expect("--asset value"),
            "--frames" => frames = args.next().expect("--frames value").parse()?,
            "--width" => width = args.next().expect("--width value").parse()?,
            "--height" => height = args.next().expect("--height value").parse()?,
            "--dump-ppm" => dump_ppm = Some(args.next().expect("--dump-ppm value")),
            other => anyhow::bail!("unknown arg {other}"),
        }
    }

    let glb = match asset.as_str() {
        "box" => box_glb_bytes(),
        "box-big" => box_big_glb_bytes(),
        other => anyhow::bail!("unknown asset {other} (box|box-big)"),
    };

    let hash = component_hash();
    println!("component sha256: {hash}");
    assert_eq!(
        hash, "c64b061cf1fcccb5a0adb80495acf2269ab572aed7758ecaa5b97e4eefea0811",
        "the native host must run the EXACT browser-tested Component binary"
    );

    let host = GlbHost::new();
    let mut allowlist = HashMap::new();
    allowlist.insert("main-model".to_string(), glb);
    let run = host
        .run_instance(allowlist, width, height, frames)
        .await?;

    println!(
        "captured {} frame(s) at {}x{} (bytes_per_row {})",
        run.captured_frames.len(),
        run.width,
        run.height,
        run.bytes_per_row
    );
    let frame = run
        .captured_frames
        .last()
        .expect("the Component should present at least one frame");
    let mesh = mesh_pixels(frame, run.width, run.height, run.bytes_per_row);
    let total = (run.width * run.height) as usize;
    println!("mesh pixels: {mesh}/{total} ({:.3})", mesh as f64 / total as f64);

    if let Some(path) = dump_ppm {
        // PPM is RGB; the frame is BGRA — swap and drop alpha + row padding.
        let mut ppm = format!("P6\n{} {}\n255\n", run.width, run.height).into_bytes();
        for y in 0..run.height as usize {
            for x in 0..run.width as usize {
                let i = y * run.bytes_per_row as usize + x * 4;
                ppm.extend_from_slice(&[frame[i + 2], frame[i + 1], frame[i]]);
            }
        }
        std::fs::write(&path, ppm)?;
        println!("wrote {path}");
    }

    anyhow::ensure!(
        mesh > total / 50,
        "blank/clear-only frame: the GLB box did not render (mesh {mesh}/{total})"
    );
    println!("OK: non-blank shaded mesh rendered by the unchanged Component");
    Ok(())
}
