//! A mapped production viewer remains idle while a different Images principal
//! writes. The parent supplies an independent baseline and private phase marker.
use gtk4::prelude::*;
use lagrange_host_linux::{
    image_read_transport::{read_credential, ImageReadTransport},
    native_viewer::window::{Locator, Viewer},
};
use serde_json::Value;
use std::{env, fs, io::Write, path::Path, time::Duration};
#[path = "support/native_gtk_journey.rs"]
mod journey;
use journey::*;

fn marked(phase: &str) {
    println!("NATIVE_LIVE_{phase}");
    std::io::stdout().flush().unwrap();
}

#[test]
#[ignore = "requires the real Images service and independent live writer"]
fn mapped_native_live_observation() {
    gtk4::init().unwrap();
    let oracle: Value = serde_json::from_slice(&fs::read(env::var("OE_LIVE_ORACLE").unwrap()).unwrap()).unwrap();
    let records = oracle["records"].as_array().unwrap();
    let catalog = record(records, "environment/catalog");
    let theme = record(records, catalog["slots"]["defaultTheme"]["objectId"].as_str().unwrap());
    assert_eq!(theme["indexed"].as_array().unwrap().len(), 1);
    let foreground = record(records, theme["indexed"][0]["objectId"].as_str().unwrap());
    assert_eq!(foreground["slots"]["path"]["value"], "text.primary");
    let initial_rgb = stored_rgb(foreground["slots"]["value"]["value"].as_str().unwrap());
    let changed = stored_rgb("#84352a");
    let recovered = stored_rgb("#29704c");
    assert_ne!(initial_rgb, changed);
    assert_ne!(initial_rgb, recovered);
    let root_title = oracle["root"]["slots"]["title"]["value"].as_str().unwrap();
    let target_title = oracle["target"]["slots"]["title"]["value"].as_str().unwrap();
    let initial_name = oracle["descriptor"]["name"].as_str().unwrap();
    let nonce = initial_name.strip_prefix("Native cluster integration ").unwrap();
    let new_name = format!("Live project {nonce}");
    let new_title = format!("Live selection {nonce}");
    let members = oracle["descriptor"]["members"].as_array().unwrap();
    let root = members.iter().find(|m| m["key"] == "root").unwrap();
    let target = &oracle["root"]["slots"]["target"];
    let root_location = location(&root["target"]);
    let target_location = location(target);
    let endpoint = env::var("OE_CLUSTER_ENDPOINT").unwrap();
    let token = read_credential(Path::new(&env::var("OE_CLUSTER_CREDENTIAL").unwrap())).unwrap();
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
    let transport = ImageReadTransport::new(&endpoint, &token, None, Duration::from_secs(10), rt.handle().clone()).unwrap();
    let mut app = Viewer::new(Locator {
        live: true, edit_text: false, image_id: "native-cluster-demo".into(), project_id: "integration".into(),
        member_key: Some("root".into()),
    }, &endpoint, transport, rt.handle().clone()).unwrap();
    app.window().present();
    drive(&mut app, |v| v.ready() && v.window().is_mapped() && v.location_text() == root_location);
    assert!(text(&app.inspector_pane()).contains(root_title));
    assert!(text(&app.project_pane()).contains(initial_name));
    assert_eq!(rgb(&tool(&app.project_pane())), initial_rgb);
    assert!(!app.back_button().is_sensitive() && !app.forward_button().is_sensitive());
    follow(&app, target["objectId"].as_str().unwrap());
    drive(&mut app, |v| v.ready() && v.location_text() == target_location);
    assert!(text(&app.inspector_pane()).contains(target_title));
    let handles = app.surface_handles().unwrap();
    let project = app.project_pane();
    let inspector = app.inspector_pane();
    let stable = |v: &Viewer| {
        assert!(v.window().is_mapped());
        assert_eq!(v.surface_handles().as_ref(), Some(&handles));
        assert_eq!(v.project_pane(), project);
        assert_eq!(v.inspector_pane(), inspector);
    };
    let current = |v: &Viewer| {
        stable(v);
        assert_eq!(v.location_text(), target_location);
        assert!(v.back_button().is_sensitive());
        assert!(!v.forward_button().is_sensitive());
    };
    current(&app);
    marked("MAPPED");
    drive(&mut app, |v| v.ready() && text(&project).contains(&new_name)
        && text(&inspector).contains(&new_title) && rgb(&tool(&project)) == changed);
    current(&app);
    assert_eq!(rgb(&tool(&inspector)), changed);
    project.set_sensitive(false);
    let disabled = tool(&project);
    let neutral = neutral_disabled_rgb(&disabled);
    assert_ne!(rgb(&disabled), neutral);
    project.set_sensitive(true);
    marked("CHANGED");
    drive(&mut app, |v| !v.busy() && !v.ready() && v.status_text().contains("Theme cannot be read"));
    stable(&app);
    assert!(!project.is_sensitive() && !inspector.is_sensitive());
    assert_eq!(rgb(&tool(&project)), neutral);
    assert_eq!(rgb(&tool(&inspector)), neutral_disabled_rgb(&tool(&inspector)));
    marked("WITHDRAWN");
    let restored = env::var("OE_LIVE_RESTORED").unwrap();
    drive(&mut app, |_| Path::new(&restored).exists());
    assert!(!app.ready());
    assert_eq!(app.pending_commands(), 0);
    app.refresh_button().emit_clicked();
    assert_eq!(app.pending_commands(), 1, "one actual toolbar action must request one Refresh");
    drive(&mut app, |v| v.ready() && v.location_text() == target_location
        && rgb(&tool(&project)) == recovered && text(&inspector).contains(&new_title));
    current(&app);
    assert!(text(&project).contains(&new_name));
    assert_eq!(rgb(&tool(&inspector)), recovered);
    app.back_button().emit_clicked();
    drive(&mut app, |v| v.ready() && v.location_text() == root_location);
    assert!(text(&inspector).contains(root_title));
    assert!(!app.back_button().is_sensitive() && app.forward_button().is_sensitive());
    app.forward_button().emit_clicked();
    drive(&mut app, |v| v.ready() && v.location_text() == target_location);
    current(&app);
    assert!(text(&inspector).contains(&new_title));
    let denied = &oracle["target"]["slots"]["target"];
    follow(&app, denied["objectId"].as_str().unwrap());
    drive(&mut app, |v| v.ready() && v.location_text() == location(denied)
        && text(&inspector).contains("Not authorized"));
    assert!(!text(&inspector).contains("Restricted"));
    stable(&app);
    close(&mut app);
    marked("PASSED");
}
