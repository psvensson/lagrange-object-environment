//! Two mapped native Sessions with independent actors, credentials and connections.
use gtk4::prelude::*;
use lagrange_host_linux::{
    image_read_transport::{read_credential, ImageReadTransport},
    native_viewer::window::{Locator, Viewer},
};
use serde_json::Value;
use std::{
    env, fs,
    io::Write,
    path::Path,
    thread,
    time::{Duration, Instant},
};

#[allow(dead_code)]
#[path = "support/native_gtk_journey.rs"]
mod gtk_journey;
use gtk_journey::{buttons, close, location};

fn entry(view: &Viewer) -> Option<gtk4::Entry> {
    fn find(widget: gtk4::Widget) -> Option<gtk4::Entry> {
        if let Ok(entry) = widget.clone().downcast::<gtk4::Entry>() {
            return Some(entry);
        }
        let mut next = widget.first_child();
        while let Some(child) = next {
            next = child.next_sibling();
            if let Some(found) = find(child) {
                return Some(found);
            }
        }
        None
    }
    find(view.inspector_pane().upcast())
}

fn shows(view: &Viewer, value: &str) -> bool {
    entry(view).is_some_and(|field| field.text().as_str() == value)
}

fn submit(view: &Viewer, value: &str) {
    let field = entry(view).expect("an editable GTK field from this inspector");
    field.set_text(value);
    field.emit_activate();
}

fn pane_state(view: &Viewer, [root, node]: [&str; 2]) -> String {
    let location = match view.location_text().as_str() {
        "" => "absent",
        current if current == root => "root",
        current if current == node => "text",
        _ => "other",
    };
    let field = match entry(view).as_ref().map(|field| field.text()).as_deref() {
        None => "absent",
        Some("Tove") => "initial",
        Some("Forbidden") => "denied draft",
        Some("Ada") => "accepted",
        Some("Stale") => "stale draft",
        Some("Winner") => "winner",
        Some("Uncertain") => "ambiguous",
        Some("After timeout") => "concurrent",
        Some("Final") => "final",
        Some(_) => "other",
    };
    format!(
        "mapped={} ready={} busy={} location={location} field={field} discarded={} status={}",
        view.window().is_mapped(),
        view.ready(),
        view.busy(),
        view.discarded_intents(),
        view.status_text()
    )
}

fn drive(
    stage: &str,
    locations: [&str; 2],
    writer: &mut Viewer,
    reader: &mut Viewer,
    mut until: impl FnMut(&Viewer, &Viewer) -> bool,
) {
    eprintln!("GTK action: {stage}");
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        writer.tick();
        reader.tick();
        while gtk4::glib::MainContext::default().iteration(false) {}
        if until(writer, reader) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "GTK deadline at {stage}: writer [{}], reader [{}]",
            pane_state(writer, locations),
            pane_state(reader, locations)
        );
        thread::sleep(Duration::from_millis(2));
    }
}

fn marker(name: &str) {
    println!("YAXO_GTK_{name}");
    std::io::stdout().flush().unwrap();
}

#[test]
#[ignore = "requires two credentials, private fault relay and a real YAXO deployment"]
fn mapped_native_yaxo_edit() {
    gtk4::init().unwrap();
    let oracle: Value =
        serde_json::from_slice(&fs::read(env::var("OE_YAXO_ORACLE").unwrap()).unwrap()).unwrap();
    let members = oracle["descriptor"]["members"].as_array().unwrap();
    let index = members
        .iter()
        .position(|m| m["key"] == "application/text")
        .unwrap();
    let text_location = location(&members[index]["target"]);
    let root_location = location(
        &members
            .iter()
            .find(|m| m["key"] == "application/root")
            .unwrap()["target"],
    );
    let locations = [root_location.as_str(), text_location.as_str()];
    assert_eq!(oracle["value"]["value"], "Tove");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let open = |credential: &str, member: &str| {
        let endpoint = env::var(if credential == "OE_YAXO_READER" {
            "OE_YAXO_SERVICE"
        } else {
            "OE_YAXO_ENDPOINT"
        })
        .unwrap();
        let token = read_credential(Path::new(&env::var(credential).unwrap())).unwrap();
        let transport = ImageReadTransport::new(
            &endpoint,
            &token,
            None,
            Duration::from_secs(10),
            runtime.handle().clone(),
        )
        .unwrap();
        let view = Viewer::new(
            Locator {
                live: true,
                edit_text: true,
                image_id: "native-cluster-demo".into(),
                project_id: "integration".into(),
                member_key: Some(member.into()),
            },
            &endpoint,
            transport,
            runtime.handle().clone(),
        )
        .unwrap();
        view.window().present();
        view
    };
    let mut writer = open("OE_YAXO_WRITER", "application/root");
    let mut reader = open("OE_YAXO_READER", "application/text");
    drive(
        "initial authorized reads",
        locations,
        &mut writer,
        &mut reader,
        |w, r| {
            w.ready()
                && r.ready()
                && w.window().is_mapped()
                && r.window().is_mapped()
                && w.location_text() == root_location
                && r.location_text() == text_location
                && shows(r, "Tove")
        },
    );
    let writer_handles = writer.surface_handles().unwrap();
    let reader_handles = reader.surface_handles().unwrap();
    buttons(&writer.project_pane())[index].emit_clicked();
    drive(
        "select writable text",
        locations,
        &mut writer,
        &mut reader,
        |w, _| w.ready() && w.location_text() == text_location && shows(w, "Tove"),
    );
    submit(&reader, "Forbidden");
    drive(
        "reader edit denied",
        locations,
        &mut writer,
        &mut reader,
        |_, r| r.ready() && r.status_text() == "Edit denied",
    );
    submit(&writer, "Ada");
    let mut acknowledged = false;
    drive(
        "writer acknowledgement and observed edit",
        locations,
        &mut writer,
        &mut reader,
        |w, r| {
            acknowledged |=
                w.status_text() == "Edit accepted · Current value reread" && shows(w, "Ada");
            acknowledged && w.ready() && shows(w, "Ada") && r.ready() && shows(r, "Ada")
        },
    );
    writer.back_button().emit_clicked();
    drive(
        "leave acknowledged text",
        locations,
        &mut writer,
        &mut reader,
        |w, _| {
            w.ready()
                && w.location_text() == root_location
                && w.status_text() == "Connected · Text editing"
        },
    );
    writer.forward_button().emit_clicked();
    drive(
        "return without resurrecting acknowledgement",
        locations,
        &mut writer,
        &mut reader,
        |w, _| {
            w.ready()
                && w.location_text() == text_location
                && shows(w, "Ada")
                && w.status_text() == "Connected · Text editing"
        },
    );
    let pre_conflict = entry(&writer).unwrap();
    submit(&writer, "Stale");
    let mut conflicted = false;
    drive(
        "CAS conflict and observed winner",
        locations,
        &mut writer,
        &mut reader,
        |w, r| {
            conflicted |=
                w.status_text() == "Edit conflicted · Current value reread" && shows(w, "Winner");
            conflicted && w.ready() && shows(w, "Winner") && r.ready() && shows(r, "Winner")
        },
    );
    assert_ne!(entry(&writer).unwrap(), pre_conflict);
    pre_conflict.set_text("Detached");
    pre_conflict.emit_activate();
    submit(&writer, "Uncertain");
    drive(
        "committed response lost",
        locations,
        &mut writer,
        &mut reader,
        |w, r| {
            w.ready()
                && w.status_text().starts_with("Edit outcome unknown")
                && r.ready()
                && shows(r, "Uncertain")
        },
    );
    marker("AMBIGUOUS");
    drive(
        "new passive realization after timeout",
        locations,
        &mut writer,
        &mut reader,
        |w, r| w.ready() && shows(w, "After timeout") && shows(r, "After timeout"),
    );
    submit(&writer, "Passive replay");
    writer.back_button().emit_clicked();
    drive(
        "navigate away while blocked",
        locations,
        &mut writer,
        &mut reader,
        |w, _| {
            w.ready()
                && w.location_text() == root_location
                && w.status_text().starts_with("Editing paused")
        },
    );
    writer.forward_button().emit_clicked();
    drive(
        "return without rearming",
        locations,
        &mut writer,
        &mut reader,
        |w, _| {
            w.ready()
                && w.location_text() == text_location
                && shows(w, "After timeout")
                && w.status_text().starts_with("Edit outcome unknown")
        },
    );
    submit(&writer, "Navigation replay");
    writer.refresh_button().emit_clicked();
    drive(
        "explicit refresh rearms editor",
        locations,
        &mut writer,
        &mut reader,
        |w, _| {
            w.ready() && w.status_text() == "Connected · Text editing" && shows(w, "After timeout")
        },
    );
    submit(&writer, "Final");
    let mut final_ack = false;
    drive(
        "final acknowledgement and observed edit",
        locations,
        &mut writer,
        &mut reader,
        |w, r| {
            final_ack |=
                w.status_text() == "Edit accepted · Current value reread" && shows(w, "Final");
            final_ack && w.ready() && shows(w, "Final") && r.ready() && shows(r, "Final")
        },
    );
    assert_eq!(writer.surface_handles().as_ref(), Some(&writer_handles));
    assert_eq!(reader.surface_handles().as_ref(), Some(&reader_handles));
    assert_eq!(writer.location_text(), text_location);
    assert_eq!(reader.location_text(), text_location);
    close(&mut reader);
    close(&mut writer);
    marker("PASSED");
}
