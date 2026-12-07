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
    thread,
    time::{Duration, Instant},
};

fn widgets(root: &gtk4::Widget, out: &mut Vec<gtk4::Widget>) {
    out.push(root.clone());
    let mut child = root.first_child();
    while let Some(widget) = child {
        widgets(&widget, out);
        child = widget.next_sibling();
    }
}
fn text(root: &gtk4::Box) -> String {
    let mut all = vec![];
    widgets(root.upcast_ref(), &mut all);
    all.into_iter()
        .filter_map(|w| {
            w.downcast::<gtk4::Label>()
                .ok()
                .map(|l| l.text().to_string())
        })
        .collect::<Vec<_>>()
        .join(" ")
}
fn buttons(root: &gtk4::Box) -> Vec<gtk4::Button> {
    let mut all = vec![];
    widgets(root.upcast_ref(), &mut all);
    all.into_iter().filter_map(|w| w.downcast().ok()).collect()
}
fn tool(pane: &gtk4::Box) -> gtk4::Widget {
    let mut all = vec![];
    widgets(pane.upcast_ref(), &mut all);
    all.into_iter().find(|widget| widget.widget_name() == "lagrange-tool").unwrap()
}
fn rgb(widget: &gtk4::Widget) -> (u8, u8, u8) {
    let color = widget.style_context().color();
    let byte = |value: f32| (value * 255.0).round() as u8;
    (byte(color.red()), byte(color.green()), byte(color.blue()))
}
fn neutral_disabled_rgb(reference: &gtk4::Widget) -> (u8, u8, u8) {
    assert!(reference.root().is_some(), "the comparison tool must be rooted");
    assert!(!reference.is_sensitive(), "compare equivalent effective disabled states");
    let parent = reference.parent().unwrap().downcast::<gtk4::Box>().unwrap();
    let plain = gtk4::Box::new(gtk4::Orientation::Vertical, 4);
    plain.set_widget_name("lagrange-tool");
    plain.set_sensitive(false);
    // Share the actual rooted ancestry, but not the realized tool's private CSS.
    parent.append(&plain);
    assert!(plain.root().is_some());
    assert_eq!(plain.is_sensitive(), reference.is_sensitive());
    let color = rgb(plain.upcast_ref());
    parent.remove(&plain);
    assert!(plain.parent().is_none());
    color
}
fn stored_rgb(text: &str) -> (u8, u8, u8) {
    assert_eq!(text.len(), 7);
    assert!(text.starts_with('#') && text[1..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    let byte = |start| u8::from_str_radix(&text[start..start + 2], 16).unwrap();
    (byte(1), byte(3), byte(5))
}
fn record<'a>(records: &'a [Value], id: &str) -> &'a Value {
    let matches: Vec<_> = records.iter().filter(|record| record["id"] == id).collect();
    assert_eq!(matches.len(), 1, "independent complete record set contains {id} exactly once");
    matches[0]
}
fn follow(app: &Viewer, object_id: &str) {
    buttons(&app.inspector_pane()).into_iter()
        .find(|button| button.label().as_deref() == Some(object_id))
        .expect("ordinary current reference action").emit_clicked();
}
fn location(reference: &Value) -> String {
    assert_eq!(reference["kind"], "ref");
    format!("Image: {} · Object: {}", reference["imageId"].as_str().unwrap(),
        reference["objectId"].as_str().unwrap())
}
fn drive(app: &mut Viewer, mut until: impl FnMut(&Viewer) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        app.tick();
        while gtk4::glib::MainContext::default().iteration(false) {}
        if until(app) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "native cluster UI deadline: {}",
            app.status_text()
        );
        thread::sleep(Duration::from_millis(2));
    }
}
fn close(app: &mut Viewer) {
    app.request_close();
    drive(app, |v| v.stopped().is_some());
    app.join_stopped().unwrap();
    app.window().destroy();
}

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
