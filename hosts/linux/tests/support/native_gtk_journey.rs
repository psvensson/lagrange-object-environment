use gtk4::prelude::*;
use lagrange_host_linux::native_viewer::window::Viewer;
use serde_json::Value;
use std::{thread, time::{Duration, Instant}};

fn widgets(root: &gtk4::Widget, out: &mut Vec<gtk4::Widget>) {
    out.push(root.clone());
    let mut child = root.first_child();
    while let Some(widget) = child {
        widgets(&widget, out);
        child = widget.next_sibling();
    }
}
pub fn text(root: &gtk4::Box) -> String {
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
pub fn buttons(root: &gtk4::Box) -> Vec<gtk4::Button> {
    let mut all = vec![];
    widgets(root.upcast_ref(), &mut all);
    all.into_iter().filter_map(|w| w.downcast().ok()).collect()
}
pub fn tool(pane: &gtk4::Box) -> gtk4::Widget {
    let mut all = vec![];
    widgets(pane.upcast_ref(), &mut all);
    all.into_iter().find(|widget| widget.widget_name() == "lagrange-tool").unwrap()
}
pub fn rgb(widget: &gtk4::Widget) -> (u8, u8, u8) {
    let color = widget.style_context().color();
    let byte = |value: f32| (value * 255.0).round() as u8;
    (byte(color.red()), byte(color.green()), byte(color.blue()))
}
pub fn neutral_disabled_rgb(reference: &gtk4::Widget) -> (u8, u8, u8) {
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
pub fn stored_rgb(text: &str) -> (u8, u8, u8) {
    assert_eq!(text.len(), 7);
    assert!(text.starts_with('#') && text[1..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    let byte = |start| u8::from_str_radix(&text[start..start + 2], 16).unwrap();
    (byte(1), byte(3), byte(5))
}
pub fn record<'a>(records: &'a [Value], id: &str) -> &'a Value {
    let matches: Vec<_> = records.iter().filter(|record| record["id"] == id).collect();
    assert_eq!(matches.len(), 1, "independent complete record set contains {id} exactly once");
    matches[0]
}
pub fn follow(app: &Viewer, object_id: &str) {
    buttons(&app.inspector_pane()).into_iter()
        .find(|button| button.label().as_deref() == Some(object_id))
        .expect("ordinary current reference action").emit_clicked();
}
pub fn location(reference: &Value) -> String {
    assert_eq!(reference["kind"], "ref");
    format!("Image: {} · Object: {}", reference["imageId"].as_str().unwrap(),
        reference["objectId"].as_str().unwrap())
}
pub fn drive(app: &mut Viewer, mut until: impl FnMut(&Viewer) -> bool) {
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
pub fn close(app: &mut Viewer) {
    app.request_close();
    drive(app, |v| v.stopped().is_some());
    app.join_stopped().unwrap();
    app.window().destroy();
}

