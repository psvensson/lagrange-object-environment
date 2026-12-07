//! Dedicated real-cluster lane. No service/bootstrap process is launched here;
//! the Node parent supplies a separately owned real deployment and oracle.
use gtk4::prelude::*;
use lagrange_host_linux::{
    image_read_transport::{read_credential, ImageReadTransport},
    native_viewer::window::{Locator, Viewer},
};
use serde_json::Value;
use std::{
    io::Write,
    path::Path,
    time::Duration,
};

#[path = "support/native_gtk_journey.rs"]
mod journey;
use journey::*;

#[test]
#[ignore = "requires the dedicated native-cluster process harness, never a mock fallback"]
fn real_cluster_native_navigation() {
    gtk4::init().unwrap();
    let oracle: Value = serde_json::from_slice(
        &std::fs::read(std::env::var("OE_CLUSTER_ORACLE").unwrap()).unwrap(),
    )
    .unwrap();
    // The source oracle is the independently read durable graph, never the
    // production resolver's output or a recomputation from the launch nonce.
    let records = oracle["records"].as_array().expect("complete public Images records");
    assert!(records.windows(2).all(|pair| pair[0]["id"].as_str().unwrap() < pair[1]["id"].as_str().unwrap()));
    let catalog = record(records, "environment/catalog");
    assert_eq!(catalog["slots"]["format"]["value"], "environment-catalog/v1");
    let selected_id = catalog["slots"]["defaultTheme"]["objectId"].as_str().unwrap();
    assert_eq!(selected_id, "development/themes/native/v1");
    let theme = record(records, selected_id);
    assert_eq!(theme["slots"]["format"]["value"], "environment-theme/derived/v1");
    assert_eq!(theme["slots"]["baseTheme"], catalog["indexed"][0]);
    let base = record(records, theme["slots"]["baseTheme"]["objectId"].as_str().unwrap());
    let overrides = theme["indexed"].as_array().unwrap();
    assert_eq!(overrides.len(), 1);
    let override_id = overrides[0]["objectId"].as_str().unwrap();
    let foreground = record(records, override_id);
    assert_eq!(foreground["slots"]["path"]["value"], "text.primary");
    assert_eq!(foreground["slots"]["type"]["value"], "color");
    let stored = foreground["slots"]["value"]["value"].as_str().unwrap();
    let expected_rgb = stored_rgb(stored);
    let stock_foreground = base["indexed"].as_array().unwrap().iter()
        .map(|reference| record(records, reference["objectId"].as_str().unwrap()))
        .find(|record| record["slots"]["path"]["value"] == "text.primary").unwrap();
    assert_ne!(foreground["slots"]["value"], stock_foreground["slots"]["value"], "baked stock styling must fail this source journey");
    let endpoint = std::env::var("OE_CLUSTER_ENDPOINT").unwrap();
    let token =
        read_credential(Path::new(&std::env::var("OE_CLUSTER_CREDENTIAL").unwrap())).unwrap();
    let control = std::env::var("OE_CLUSTER_REVOKED").unwrap();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let transport = ImageReadTransport::new(
        &endpoint,
        &token,
        None,
        Duration::from_secs(10),
        rt.handle().clone(),
    )
    .unwrap();
    let locator = Locator {
        live: false,
        edit_text: false,
        image_id: "native-cluster-demo".into(),
        project_id: "integration".into(),
        member_key: None,
    };
    let mut app = Viewer::new(locator.clone(), &endpoint, transport, rt.handle().clone()).unwrap();
    app.window().present();
    drive(&mut app, |v| v.ready() && v.window().is_mapped());
    assert_eq!(rgb(&tool(&app.project_pane())), expected_rgb, "production native appearance equals the actual image token");
    assert!(text(&app.project_pane()).contains(oracle["descriptor"]["name"].as_str().unwrap()));
    assert!(
        buttons(&app.inspector_pane()).is_empty(),
        "startup does not prefetch members"
    );
    assert_eq!(app.location_text(), "No object selected.");
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    let members = oracle["descriptor"]["members"].as_array().unwrap();
    let root = members.iter().position(|m| m["key"] == "root").unwrap();
    let denied = members.iter().position(|m| m["key"] == "denied").unwrap();
    let environment = members.iter().position(|m| m["key"] == "environment-catalog").unwrap();
    let root_location = location(&members[root]["target"]);
    let target_location = location(&oracle["root"]["slots"]["target"]);
    assert_eq!(members[environment]["role"], "environment");
    assert_eq!(members[environment]["target"]["objectId"], "environment/catalog");
    buttons(&app.project_pane())[environment].emit_clicked();
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains("environment-catalog/v1"));
    follow(&app, selected_id);
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains(theme["slots"]["name"]["value"].as_str().unwrap()));
    assert!(text(&app.inspector_pane()).contains("environment-theme/derived/v1"));
    follow(&app, override_id);
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains(stored));
    assert!(text(&app.inspector_pane()).contains("text.primary"));
    buttons(&app.project_pane())[root].emit_clicked();
    let root_title = oracle["root"]["slots"]["title"]["value"].as_str().unwrap();
    drive(&mut app, |v| {
        v.ready() && text(&v.inspector_pane()).contains(root_title)
    });
    assert_eq!(app.location_text(), root_location);
    buttons(&app.inspector_pane())[0].emit_clicked();
    let target_title = oracle["target"]["slots"]["title"]["value"]
        .as_str()
        .unwrap();
    drive(&mut app, |v| {
        v.ready() && text(&v.inspector_pane()).contains(target_title)
    });
    assert_eq!(app.location_text(), target_location);
    assert!(app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    app.back_button().emit_clicked();
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains(root_title));
    assert_eq!(app.location_text(), root_location);
    assert!(app.back_button().is_sensitive());
    assert!(app.forward_button().is_sensitive());
    app.forward_button().emit_clicked();
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains(target_title));
    assert_eq!(app.location_text(), target_location);
    assert!(!app.forward_button().is_sensitive());
    // A current ordinary Project activation after Back truncates the target
    // branch. GTK never chooses the historical object or owns the cursor.
    app.back_button().emit_clicked();
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains(root_title));
    assert!(app.forward_button().is_sensitive());
    buttons(&app.project_pane())[environment].emit_clicked();
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains("environment-catalog/v1"));
    assert_eq!(app.location_text(), location(&members[environment]["target"]));
    assert!(!app.forward_button().is_sensitive());
    buttons(&app.project_pane())[denied].emit_clicked();
    drive(&mut app, |v| {
        v.ready() && text(&v.inspector_pane()).contains("Not authorized")
    });
    assert!(!text(&app.inspector_pane()).contains("Restricted"));
    // An independently supplied invalid token cannot resolve the real catalog
    // or proceed to opening the Project.
    let invalid = ImageReadTransport::new(
        &endpoint,
        "invalid",
        None,
        Duration::from_secs(10),
        rt.handle().clone(),
    )
    .unwrap();
    let mut refused = Viewer::new(locator, &endpoint, invalid, rt.handle().clone()).unwrap();
    refused.window().present();
    drive(&mut refused, |v| !v.busy());
    assert!(!refused.ready());
    assert!(refused.status_text().contains("Theme cannot be read"));
    assert!(buttons(&refused.project_pane()).is_empty());
    close(&mut refused);
    // Leave an actually readable root/target pair. Each direction must issue a
    // fresh authorized read after revocation, replacing known successful data.
    buttons(&app.project_pane())[root].emit_clicked();
    drive(&mut app, |v| {
        v.ready() && text(&v.inspector_pane()).contains(root_title)
    });
    buttons(&app.inspector_pane())[0].emit_clicked();
    drive(&mut app, |v| v.ready() && text(&v.inspector_pane()).contains(target_title));
    assert_eq!(app.location_text(), target_location);
    assert!(app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    assert_eq!(rgb(&tool(&app.project_pane())), expected_rgb);
    let retained = tool(&app.project_pane());
    app.project_pane().set_sensitive(false);
    let plain_rgb = neutral_disabled_rgb(&retained);
    let themed_disabled = rgb(&retained);
    assert_ne!(themed_disabled, plain_rgb, "themed and unthemed controls differ in the same disabled state");
    app.project_pane().set_sensitive(true);
    println!("NATIVE_CLUSTER_REVOKE");
    std::io::stdout().flush().unwrap();
    drive(&mut app, |_| Path::new(&control).exists());
    app.back_button().emit_clicked();
    drive(&mut app, |v| {
        v.ready() && v.pending_commands() == 0
            && v.location_text() == root_location
            && text(&v.inspector_pane()).contains("Not authorized")
    });
    assert!(!text(&app.inspector_pane()).contains(root_title));
    assert!(!text(&app.inspector_pane()).contains(target_title));
    assert!(app.forward_button().is_sensitive());
    app.forward_button().emit_clicked();
    drive(&mut app, |v| {
        v.ready() && v.pending_commands() == 0
            && v.location_text() == target_location
            && text(&v.inspector_pane()).contains("Not authorized")
    });
    assert!(!text(&app.inspector_pane()).contains(target_title));
    assert!(!app.forward_button().is_sensitive());
    // Retain the direct member activation control too; the distinct completed
    // location prevents a dropped activation from reusing the preceding page.
    buttons(&app.project_pane())[root].emit_clicked();
    drive(&mut app, |v| {
        v.ready()
            && v.pending_commands() == 0
            && v.location_text() == root_location
            && text(&v.inspector_pane()).contains("Not authorized")
    });
    assert!(!text(&app.inspector_pane()).contains(root_title));
    assert_eq!(rgb(&tool(&app.project_pane())), expected_rgb, "ordinary navigation does not pretend to follow catalog revocation");
    app.enqueue_refresh();
    drive(&mut app, |v| !v.busy() && v.pending_commands() == 0);
    assert!(!app.ready());
    assert!(app.location_text().is_empty());
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    assert!(!app.project_pane().is_sensitive());
    assert!(app.status_text().contains("Theme cannot be read"));
    assert_eq!(tool(&app.project_pane()), retained);
    assert_eq!(rgb(&retained), plain_rgb, "denied catalog Refresh acknowledges actual provider withdrawal");
    assert_ne!(rgb(&retained), themed_disabled, "disabling a still-themed pane would fail");
    close(&mut app);
    println!("NATIVE_CLUSTER_ACTIONS_PASSED");
}
