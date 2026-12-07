//! Real GTK and actual binary against scripted HTTP. This proves native
//! mechanics/assembly, not Images authorization or a live cluster (N3).
use gtk4::prelude::*;
use lagrange_host_linux::{
    image_read_transport::ImageReadTransport,
    js_env::native_style_port::NativeStylePortError,
    native_viewer::window::{Locator, Viewer},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{BufRead, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
const TOKEN: &str = "native-viewer-test-only";
const SWEDISH_LOCALE: &str = "sv_SE.UTF-8";
const CATALOG: &str = "environment/catalog";
const THEME: &str = "fixture/theme";
fn token_id(path: &str) -> String { format!("{THEME}/tokens/{path}") }
fn fixture_tokens() -> Vec<Value> {
    serde_json::from_str(include_str!("../../../test/fixtures/theme/stock-tokens.json")).unwrap()
}
fn theme_reads() -> Vec<String> {
    let mut ids = vec![CATALOG.into(), THEME.into()];
    ids.extend(fixture_tokens().iter().map(|token| token_id(token["path"].as_str().unwrap())));
    assert_eq!(ids.len(), 17);
    ids
}
fn theme_records() -> BTreeMap<String, Value> {
    let reference = |id: &str| json!({"kind":"ref","imageId":"i","objectId":id});
    let mut records = BTreeMap::new();
    let mut indexed = vec![];
    for token in fixture_tokens() {
        let id = token_id(token["path"].as_str().unwrap());
        indexed.push(reference(&id));
        let value = if token["path"] == "text.primary" { json!({"kind":"text","value":"#112233"}) }
            else if let Some(number) = token["value"].as_u64() { json!({"kind":"integer","value":number.to_string()}) }
            else { json!({"kind":"text","value":token["value"]}) };
        records.insert(id, json!({"slots":{"format":{"kind":"text","value":"environment-design-token/v1"},
            "path":{"kind":"text","value":token["path"]}, "type":{"kind":"text","value":token["type"]},
            "value":value},"indexed":[],"versionToken":"fixture-token"}));
    }
    records.insert(THEME.into(), json!({"slots":{"format":{"kind":"text","value":"environment-theme/root/v1"},
        "name":{"kind":"text","value":"Fixture Theme"}},"indexed":indexed,"versionToken":"fixture-theme"}));
    records.insert(CATALOG.into(), json!({"slots":{"format":{"kind":"text","value":"environment-catalog/v1"},
        "defaultTheme":reference(THEME)},"indexed":[reference(THEME)],"versionToken":"fixture-catalog"}));
    records
}
struct Hold {
    operation: String,
    entered: mpsc::Sender<()>,
    release: mpsc::Receiver<()>,
}
struct Data {
    name: String,
    child: String,
    root_target: String,
    deny: bool,
    deny_project: bool,
    deny_object: Option<String>,
    missing_object: Option<String>,
    theme: BTreeMap<String, Value>,
    objects: BTreeMap<String, Value>,
    empty: bool,
    reads: Vec<String>,
    changes: Vec<String>,
    principal: String,
    hold: Option<Hold>,
}
struct Fixture {
    origin: String,
    data: Arc<Mutex<Data>>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Fixture {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let data = Arc::new(Mutex::new(Data {
            name: "Native Project".into(),
            child: "b".into(),
            root_target: "root".into(),
            deny: false,
            deny_project: false,
            deny_object: None,
            missing_object: None,
            theme: theme_records(),
            objects: BTreeMap::new(),
            empty: false,
            reads: vec![],
            changes: vec![],
            principal: "live-reader".into(),
            hold: None,
        }));
        let state = data.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let halt = stop.clone();
        let worker = thread::spawn(move || {
            let mut held = Vec::new();
            while !halt.load(Ordering::SeqCst) {
                let mut stream = match listener.accept() {
                    Ok((stream, _)) => stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(e) => panic!("fixture accept: {e}"),
                };
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let Some(body) = read(&mut stream) else {
                    continue;
                };
                let operation = body["operation"].as_str().unwrap().to_string();
                let object = body["objectId"].as_str().unwrap_or("");
                let hold = {
                    let mut state = state.lock().unwrap();
                    state.reads.push(if operation == "object" { object.into() }
                        else if operation == "observe" && body["afterCursor"] == "" { "anchor".into() }
                        else { operation.clone() });
                    if state
                        .hold
                        .as_ref()
                        .is_some_and(|h| h.operation == operation || (operation == "object" && h.operation == object))
                    {
                        state.hold.take()
                    } else {
                        None
                    }
                };
                if let Some(hold) = hold {
                    // Hold only the addressed read; the real feed and the other
                    // two owners must remain independently able to progress.
                    let state = state.clone();
                    held.push(thread::spawn(move || {
                        let _ = hold.entered.send(());
                        let _ = hold.release.recv_timeout(Duration::from_secs(8));
                        reply(stream, body, &state);
                    }));
                } else {
                    reply(stream, body, &state);
                }
            }
            for request in held { request.join().unwrap(); }
        });
        Self {
            origin,
            data,
            stop,
            worker: Some(worker),
        }
    }
    fn hold(&self, operation: &str) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered, rx) = mpsc::channel();
        let (tx, release) = mpsc::channel();
        self.data.lock().unwrap().hold = Some(Hold {
            operation: operation.into(),
            entered,
            release,
        });
        (rx, tx)
    }
    fn reads(&self) -> Vec<String> {
        self.data.lock().unwrap().reads.clone()
    }
    fn primary(&self, color: &str) {
        self.data.lock().unwrap().theme.get_mut(&token_id("text.primary")).unwrap()["slots"]["value"]["value"] = json!(color);
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(worker) = self.worker.take() {
            let result = worker.join();
            if !thread::panicking() {
                result.unwrap();
            }
        }
    }
}
fn reply(mut stream: TcpStream, body: Value, state: &Mutex<Data>) {
    let operation = body["operation"].as_str().unwrap();
    let object = body["objectId"].as_str().unwrap_or("");
    let state = state.lock().unwrap();
    let denied = state.deny || object == "denied" ||
        (state.deny_project && operation == "project") || state.deny_object.as_deref() == Some(object);
    let missing = operation == "object" && state.missing_object.as_deref() == Some(object);
    let result = if operation == "session" {
        Value::Null
    } else if operation == "observe" {
        let after = body["afterCursor"].as_str().unwrap();
        let from = if after.is_empty() { state.changes.len() } else { after.parse::<usize>().unwrap() };
        let events: Vec<_> = state.changes.iter().enumerate().skip(from).map(|(i, id)|
            json!({"kind":"object.put", "objectId":id, "cursor":(i+1).to_string()})).collect();
        json!({"events":events,"cursor":state.changes.len().to_string()})
    } else if operation == "project" {
        json!({"descriptor":{"projectId":"p","name":state.name,"members":if state.empty {vec![]} else {vec![json!({"key":"root","role":"application-root","target":{"kind":"ref","imageId":"i","objectId":state.root_target}}),json!({"key":"denied","role":"object","target":{"kind":"ref","imageId":"i","objectId":"denied"}})]}},"versionToken":"opaque-project"})
    } else if let Some(record) = state.theme.get(object) {
        record.clone()
    } else if let Some(record) = state.objects.get(object) {
        record.clone()
    } else {
        json!({"slots":if object=="root" {json!({"title":{"kind":"text","value":"Root record"},"child":{"kind":"ref","imageId":"i","objectId":state.child}})} else {json!({"title":{"kind":"text","value":format!("Record {object}")}})},"indexed":[],"versionToken":"opaque-object"})
    };
    let protocol = &body["protocol"];
    let mut reply = if denied {
        json!({"protocol":protocol,"ok":false,"error":"DENIED"})
    } else if missing {
        json!({"protocol":protocol,"ok":false,"error":"NOT_FOUND"})
    } else {
        json!({"protocol":protocol,"ok":true,"result":result})
    };
    if protocol == "environment-image-read/v2" && !denied && !missing {
        reply["principal"] = json!(state.principal);
    }
    let body = reply.to_string();
    let status = if denied { 403 } else if missing { 404 } else { 200 };
    let _=write!(stream,"HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
}
fn read(stream: &mut TcpStream) -> Option<Value> {
    let mut bytes = vec![];
    let mut byte = [0];
    while !bytes.ends_with(b"\r\n\r\n") {
        if stream.read_exact(&mut byte).is_err() {
            return None;
        }
        bytes.push(byte[0]);
        assert!(bytes.len() < 16384);
    }
    let headers = String::from_utf8(bytes).unwrap();
    assert!(headers.starts_with("POST /v1/read HTTP/1.1"));
    assert!(headers
        .to_lowercase()
        .contains(&format!("authorization: bearer {TOKEN}")));
    let length: usize = headers
        .lines()
        .find_map(|line| {
            line.to_lowercase()
                .strip_prefix("content-length: ")
                .map(str::to_owned)
        })
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(length < 16384);
    let mut body = vec![0; length];
    stream.read_exact(&mut body).ok()?;
    Some(serde_json::from_slice(&body).unwrap())
}
fn locator() -> Locator {
    Locator {
        live: false,
        edit_text: false,
        image_id: "i".into(),
        project_id: "p".into(),
        member_key: None,
    }
}
fn viewer(rt: &tokio::runtime::Runtime, fixture: &Fixture, locator: Locator) -> Viewer {
    let transport = ImageReadTransport::new(
        &fixture.origin,
        TOKEN,
        None,
        Duration::from_secs(2),
        rt.handle().clone(),
    )
    .unwrap();
    Viewer::new(locator, &fixture.origin, transport, rt.handle().clone()).unwrap()
}
#[track_caller]
fn drive(viewer: &mut Viewer, mut until: impl FnMut(&Viewer) -> bool) {
    let limit = Instant::now() + Duration::from_secs(6);
    loop {
        viewer.tick();
        while gtk4::glib::MainContext::default().iteration(false) {}
        if until(viewer) {
            return;
        }
        assert!(
            Instant::now() < limit,
            "viewer deadline at {}: status={}, ready={}, busy={}, queued={}",
            std::panic::Location::caller(), viewer.status_text(), viewer.ready(), viewer.busy(), viewer.pending_commands()
        );
        thread::sleep(Duration::from_millis(2));
    }
}
fn widgets(root: &gtk4::Widget, out: &mut Vec<gtk4::Widget>) {
    out.push(root.clone());
    let mut child = root.first_child();
    while let Some(widget) = child {
        widgets(&widget, out);
        child = widget.next_sibling();
    }
}
fn buttons(root: &gtk4::Box) -> Vec<gtk4::Button> {
    let mut all = vec![];
    widgets(root.upcast_ref(), &mut all);
    all.into_iter().filter_map(|w| w.downcast().ok()).collect()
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
    // The pane's provider belongs only to the realized tool and descendants.
    // This temporary sibling shares its actual GTK ancestry without that CSS.
    parent.append(&plain);
    assert!(plain.root().is_some());
    assert_eq!(plain.is_sensitive(), reference.is_sensitive());
    let color = rgb(plain.upcast_ref());
    parent.remove(&plain);
    assert!(plain.parent().is_none());
    color
}
fn close(viewer: &mut Viewer) {
    viewer.request_close();
    drive(viewer, |v| v.stopped().is_some());
    viewer.join_stopped().unwrap();
    viewer.window().destroy();
}

fn navigation_location(app: &Viewer, object: &str, back: bool, forward: bool) {
    assert_eq!(app.location_text(), format!("Image: i · Object: {object}"));
    assert_eq!(app.back_button().is_sensitive(), back);
    assert_eq!(app.forward_button().is_sensitive(), forward);
}
#[track_caller]
fn settle_navigation(app: &mut Viewer) {
    drive(app, |v| v.ready() && v.pending_commands() == 0);
}
fn authenticated_live_viewer(rt: &tokio::runtime::Runtime) {
    // The guest container and transport own closure while v2 authentication
    // is still in flight. A late server response cannot construct a Session.
    {
        let fixture = Fixture::new();
        let mut loc = locator();
        loc.live = true;
        let (entered, release) = fixture.hold("session");
        let mut app = viewer(rt, &fixture, loc);
        drive(&mut app, |_| entered.try_recv().is_ok());
        close(&mut app);
        release.send(()).unwrap();
        assert_eq!(fixture.reads(), ["session"]);
        assert!(app.surface_handles().is_none());
    }
    let fixture = Fixture::new();
    let mut loc = locator();
    loc.live = true;
    loc.member_key = Some("root".into());
    let mut app = viewer(rt, &fixture, loc);
    app.window().present();
    drive(&mut app, |v| v.ready() && !v.busy());
    let handles = app.surface_handles().unwrap();
    let reads = fixture.reads();
    assert_eq!(reads.first().map(String::as_str), Some("session"));
    assert_eq!(reads.iter().filter(|s| *s == "anchor").count(), 1);
    assert!(text(&app.inspector_pane()).contains("Root record"));
    let initial_location = app.location_text();
    {
        let mut state = fixture.data.lock().unwrap();
        state.name = "Live project update".into();
        state.objects.insert("root".into(), json!({"slots":{"title":{"kind":"text","value":"Live selected update"}},
            "indexed":[],"versionToken":"changed"}));
        state.changes.push("root".into());
    }
    drive(&mut app, |v| text(&v.project_pane()).contains("Live project update")
        && text(&v.inspector_pane()).contains("Live selected update"));
    assert_eq!(app.location_text(), initial_location);
    assert!(!app.back_button().is_sensitive());
    assert_eq!(app.surface_handles().unwrap(), handles);
    fixture.primary("#445566");
    fixture.data.lock().unwrap().changes.push(token_id("text.primary"));
    drive(&mut app, |v| rgb(&tool(&v.inspector_pane())) == (0x44, 0x55, 0x66));
    // Revoke without an event: an explicit Refresh must actually reread.
    fixture.data.lock().unwrap().deny_object = Some(CATALOG.into());
    app.enqueue_refresh();
    drive(&mut app, |v| !v.busy() && v.status_text().contains("Theme cannot"));
    assert!(!app.inspector_pane().is_sensitive());
    fixture.data.lock().unwrap().deny_object = None;
    app.enqueue_refresh();
    drive(&mut app, |v| v.ready() && !v.busy());
    assert_eq!(app.surface_handles().unwrap(), handles);
    {
        let mut state = fixture.data.lock().unwrap();
        state.deny_project = true;
        state.changes.push("root".into());
    }
    drive(&mut app, |v| !v.ready() && v.status_text().contains("Read failed"));
    fixture.data.lock().unwrap().deny_project = false;
    app.enqueue_refresh();
    drive(&mut app, |v| v.ready() && !v.busy());
    assert_eq!(app.surface_handles().unwrap(), handles);
    assert_eq!(app.location_text(), initial_location);
    // The host may have already dequeued this gesture when a different
    // dependency fails. Idle failure disables input without releasing busy;
    // a later successful object read cannot acknowledge the newer failure.
    fixture.data.lock().unwrap().objects.remove("root");
    fixture.data.lock().unwrap().changes.push("root".into());
    drive(&mut app, |v| !buttons(&v.inspector_pane()).is_empty());
    let (entered, release) = fixture.hold("b");
    buttons(&app.inspector_pane())[0].emit_clicked();
    drive(&mut app, |_| entered.try_recv().is_ok());
    {
        let mut state = fixture.data.lock().unwrap();
        state.deny_project = true;
        state.changes.push("root".into());
    }
    drive(&mut app, |v| v.status_text().contains("Read failed"));
    assert!(app.busy());
    assert!(!app.inspector_pane().is_sensitive());
    // The failed projection is visible. Its user presses Refresh while the
    // earlier navigation still owns busy. Its completion republishes failure
    // before the host can dispatch the queued recovery.
    let project_reads = || fixture.reads().iter().filter(|id| id.as_str() == "project").count();
    let before_recovery = project_reads();
    let (retry_entered, retry_release) = fixture.hold("project");
    app.refresh_button().emit_clicked();
    assert_eq!(app.pending_commands(), 1);
    release.send(()).unwrap();
    drive(&mut app, |_| retry_entered.try_recv().is_ok());
    assert!(app.busy());
    assert!(!app.project_pane().is_sensitive());
    retry_release.send(()).unwrap();
    drive(&mut app, |v| !v.busy());
    assert!(app.status_text().contains("Read failed"));
    assert!(!app.project_pane().is_sensitive());
    assert_eq!(project_reads(), before_recovery + 1, "one explicit recovery read");
    fixture.data.lock().unwrap().deny_project = false;
    app.enqueue_refresh();
    drive(&mut app, |v| v.ready());
    fixture.data.lock().unwrap().principal = "other-reader".into();
    drive(&mut app, |v| v.stopped().is_some());
    assert_eq!(app.stopped(), Some(false));
    assert!(app.join_stopped().is_err());
    app.window().destroy();
}

// A separate actor drives the unmodified production guest. Only the test
// renderer wrapper can delay a concrete operation after actual GTK dispatch.
fn live_guest_races(rt: &tokio::runtime::Runtime) {
    use lagrange_host_linux::{
        image_read_transport::install_read_transport,
        images_composition::public_entry_loader::PublicEntryCompositionLoader,
        js_env::{actor::{JsEnvActor, ShutdownOutcome}, native_style_port::install_native_style_with_receipts,
            renderer_port::{install_renderer_with_realizations, RendererPortHost}},
        native_viewer::environment_loader,
    };
    use rquickjs::{prelude::Async, Function};
    use std::{cell::RefCell, rc::Rc};
    for mode in ["create-error", "attach-clean", "attach-error", "compensate-error",
        "present-clean", "present-error", "project-error", "gesture", "member"] {
        let fixture = Fixture::new();
        let data = fixture.data.clone();
        let transport = ImageReadTransport::new(&fixture.origin, TOKEN, None, Duration::from_secs(2),
            rt.handle().clone()).unwrap();
        let network = transport.clone();
        let env = environment_loader().with_module("test/live-races", include_str!("support/live-viewer-races.js"));
        let (loader, _) = PublicEntryCompositionLoader::new(env).unwrap();
        let actor = JsEnvActor::spawn(loader).unwrap();
        let (mut owner, tx) = RendererPortHost::new(Box::new(|_| Err("GLB not requested".into())));
        let emitted = Rc::new(RefCell::new(None));
        let capture = emitted.clone();
        owner.adapter().set_intent_sink(Rc::new(move |event| { capture.replace(Some(event)); }));
        let (gestures, requested) = mpsc::channel::<(String, tokio::sync::oneshot::Sender<String>)>();
        rt.block_on(actor.with_context(move |ctx| {
            let style = tx.style_control();
            install_renderer_with_realizations(ctx, tx, "actualRenderer", Some("actualEpoch"))?;
            install_native_style_with_receipts(ctx, style, "actualStyle", Some("actualStyleClosed"))?;
            install_read_transport(ctx, network)?;
            ctx.globals().set("retargetProject", Function::new(ctx.clone(), move || {
                let mut state = data.lock().unwrap();
                state.root_target = "replacement".into();
                state.changes.push("root".into());
            })?)?;
            ctx.globals().set("takeGtkGesture", Function::new(ctx.clone(), Async(move |handle: String| {
                let (reply, receipt) = tokio::sync::oneshot::channel();
                gestures.send((handle, reply)).unwrap();
                async move { receipt.await.unwrap() }
            }))?)
        })).unwrap();
        let sender = actor.clone_sender();
        let source = format!("import('test/live-races').then(m=>m.runLiveRace('{mode}'))");
        let (complete, mut response) = tokio::sync::oneshot::channel();
        rt.spawn(async move { let _ = complete.send(sender.eval_async(&source).await); });
        let pane = gtk4::Box::new(gtk4::Orientation::Vertical, 0);
        let deadline = Instant::now() + Duration::from_secs(12);
        let result = loop {
            owner.pump();
            if let Ok((handle, reply)) = requested.try_recv() {
                owner.adapter().mount_gtk_surface(&handle, &pane).unwrap();
                buttons(&pane)[0].emit_clicked();
                let event = emitted.take().expect("actual GTK activation");
                assert!(owner.adapter().realization_is_current(&event));
                reply.send(json!({"handle":event.surface_handle, "epoch":event.epoch.to_string(),
                    "intent":event.intent}).to_string()).unwrap();
            }
            if let Ok(receipt) = response.try_recv() { break receipt.unwrap(); }
            assert!(Instant::now() < deadline, "guest did not settle {mode}");
            thread::sleep(Duration::from_millis(1));
        };
        let observed: Value = serde_json::from_str(&result).unwrap();
        if mode == "gesture" || mode == "member" {
            let initial = if mode == "member" { json!("read-failed") } else { Value::Null };
            assert_eq!(observed, json!([initial, "replacement"]), "{mode}");
            assert_eq!(fixture.reads().iter().filter(|id| *id == "root").count(), 0, "stale target never read");
            assert_eq!(fixture.reads().iter().filter(|id| *id == "replacement").count(), 1);
        } else {
            assert_eq!(observed, json!([false, if mode.ends_with("clean") {"clean"} else {"actual"}]), "{mode}");
        }
        transport.close();
        assert_eq!(rt.block_on(actor.shutdown()), ShutdownOutcome::Clean);
    }
}

fn navigation_controls(rt: &tokio::runtime::Runtime) {
    let fixture = Fixture::new();
    let mut app = viewer(rt, &fixture, locator());
    app.window().present();
    drive(&mut app, |v| v.ready() && v.window().is_mapped());
    let mut expected = theme_reads();
    expected.push("project".into());
    assert_eq!(fixture.reads(), expected, "navigation adds no startup read");
    assert_eq!(app.location_text(), "No object selected.");
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());

    buttons(&app.project_pane())[0].emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Root record"));
    navigation_location(&app, "root", false, false);
    buttons(&app.inspector_pane())[0].emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Record b"));
    navigation_location(&app, "b", true, false);
    expected.extend(["root".into(), "b".into()]);

    // Back must read conflicting data that has never appeared in this viewer.
    fixture.data.lock().unwrap().objects.insert("root".into(), json!({
        "slots":{"title":{"kind":"text","value":"Fresh root from service"},
            "child":{"kind":"ref","imageId":"i","objectId":"c"}},
        "indexed":[],"versionToken":"fresh-root"}));
    app.back_button().emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Fresh root from service"));
    assert!(!text(&app.inspector_pane()).contains("Root record"));
    assert_eq!(buttons(&app.inspector_pane())[0].label().as_deref(), Some("c"));
    navigation_location(&app, "root", false, true);
    app.forward_button().emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Record b"));
    navigation_location(&app, "b", true, false);
    app.back_button().emit_clicked();
    settle_navigation(&mut app);
    expected.extend(["root".into(), "b".into(), "root".into()]);
    assert_eq!(fixture.reads(), expected, "each direction reads only its fresh object");

    // Refresh and an adjacent duplicate preserve the forward branch. A new
    // reference then replaces that branch; a direction at the edge does no I/O.
    app.enqueue_refresh();
    settle_navigation(&mut app);
    navigation_location(&app, "root", false, true);
    expected.extend(theme_reads());
    expected.extend(["project".into(), "root".into()]);
    buttons(&app.project_pane())[0].emit_clicked();
    settle_navigation(&mut app);
    navigation_location(&app, "root", false, true);
    expected.push("root".into());
    buttons(&app.inspector_pane())[0].emit_clicked();
    settle_navigation(&mut app);
    navigation_location(&app, "c", true, false);
    expected.push("c".into());
    app.forward_button().emit_clicked();
    settle_navigation(&mut app);
    assert_eq!(fixture.reads(), expected);

    // Denied and missing revisits replace known readable content and occupy
    // the attempted visit, rather than skipping it or serving cached fields.
    fixture.data.lock().unwrap().deny_object = Some("root".into());
    app.back_button().emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Not authorized"));
    assert!(!text(&app.inspector_pane()).contains("Fresh root from service"));
    navigation_location(&app, "root", false, true);
    app.forward_button().emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Record c"));
    {
        let mut data = fixture.data.lock().unwrap();
        data.deny_object = None;
        data.missing_object = Some("root".into());
    }
    app.back_button().emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Unavailable"));
    assert!(!text(&app.inspector_pane()).contains("Fresh root from service"));
    navigation_location(&app, "root", false, true);
    {
        let mut data = fixture.data.lock().unwrap();
        data.missing_object = None;
        data.objects.insert("c".into(), json!({"slots":{
            "title":{"kind":"text","value":"Record c"},
            "child":{"kind":"ref","imageId":"i","objectId":"old-queued-target"}},
            "indexed":[],"versionToken":"c-with-child"}));
    }
    app.forward_button().emit_clicked();
    settle_navigation(&mut app);
    expected.extend(["root".into(), "c".into(), "root".into(), "c".into()]);
    assert_eq!(fixture.reads(), expected);

    // One held actual Back read keeps subsequent directions and ordinary
    // activation in the same FIFO. The old inspector key changes meaning on
    // Back and must be discarded at its existing realization-epoch boundary.
    let old_button = buttons(&app.inspector_pane())[0].clone();
    let (entered, release) = fixture.hold("root");
    app.back_button().emit_clicked();
    drive(&mut app, |_| entered.try_recv().is_ok());
    assert_eq!(app.location_text(), "Image: i · Object: c");
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    assert!(app.status_text().contains("Reading"));
    old_button.emit_clicked();
    // Programmatic signals exercise the bounded input callback while the
    // visible buttons are disabled. No target is captured in a direction.
    app.forward_button().emit_clicked();
    app.back_button().emit_clicked();
    buttons(&app.project_pane())[1].emit_clicked();
    assert_eq!(app.pending_commands(), 4);
    app.tick();
    assert!(app.busy());
    assert_eq!(app.pending_commands(), 4);
    expected.push("root".into());
    assert_eq!(fixture.reads(), expected);
    release.send(()).unwrap();
    settle_navigation(&mut app);
    expected.extend(["c".into(), "root".into(), "denied".into()]);
    assert_eq!(fixture.reads(), expected, "relative FIFO order, with no stale-key read or prefetch");
    assert_eq!(app.discarded_intents(), 1);
    assert!(text(&app.inspector_pane()).contains("Not authorized"));
    navigation_location(&app, "denied", true, false);
    old_button.emit_clicked();
    assert_eq!(app.pending_commands(), 0, "detached realization cannot enqueue");

    // A pin reaches the production semantic activation route, but cannot
    // degrade to a current read or silently reread the previous selection.
    fixture.data.lock().unwrap().objects.insert("root".into(), json!({
        "slots":{"title":{"kind":"text","value":"Pin holder"},
            "child":{"kind":"pinned-ref","imageId":"i","objectId":"historical", "revision":"42"}},
        "indexed":[],"versionToken":"root-with-pin"}));
    buttons(&app.project_pane())[0].emit_clicked();
    settle_navigation(&mut app);
    assert!(text(&app.inspector_pane()).contains("Pin holder"));
    expected.push("root".into());
    let handles = app.surface_handles().unwrap();
    buttons(&app.inspector_pane())[0].emit_clicked();
    drive(&mut app, |v| !v.busy() && v.pending_commands() == 0);
    assert!(!app.ready());
    assert!(app.status_text().contains("Read failed"));
    assert_eq!(fixture.reads(), expected, "unsupported pin performs zero object reads");
    assert_eq!(app.surface_handles().unwrap(), handles);
    assert!(app.location_text().is_empty());
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    fixture.data.lock().unwrap().objects.remove("root");
    app.enqueue_refresh();
    settle_navigation(&mut app);
    assert_eq!(app.surface_handles().unwrap(), handles);
    assert!(text(&app.inspector_pane()).contains("Root record"));
    assert_eq!(app.location_text(), "Image: i · Object: root");
    expected.extend(theme_reads());
    expected.extend(["project".into(), "root".into()]);
    buttons(&app.inspector_pane())[0].emit_clicked();
    settle_navigation(&mut app);
    expected.push("b".into());
    assert_eq!(fixture.reads(), expected);

    // Two real button signals before the next pump are two relative steps,
    // not two copies of the destination visible when the first was queued.
    app.back_button().emit_clicked();
    app.back_button().emit_clicked();
    assert_eq!(app.pending_commands(), 2);
    settle_navigation(&mut app);
    navigation_location(&app, "denied", true, true);
    assert!(text(&app.inspector_pane()).contains("Not authorized"));
    app.forward_button().emit_clicked();
    app.forward_button().emit_clicked();
    assert_eq!(app.pending_commands(), 2);
    settle_navigation(&mut app);
    navigation_location(&app, "b", true, false);
    expected.extend(["root".into(), "denied".into(), "root".into(), "b".into()]);
    assert_eq!(fixture.reads(), expected);

    // Directions share the fixed 32 waiting slots with semantic activation.
    // Close fences all queued input, scalar style and actual network work
    // independently of the held Back response.
    let (entered, release) = fixture.hold("root");
    app.back_button().emit_clicked();
    drive(&mut app, |_| entered.try_recv().is_ok());
    let project_button = buttons(&app.project_pane())[0].clone();
    for index in 0..40 {
        match index % 3 {
            0 => app.back_button().emit_clicked(),
            1 => app.forward_button().emit_clicked(),
            _ => project_button.emit_clicked(),
        }
    }
    assert_eq!(app.pending_commands(), 32);
    assert_eq!(app.dropped_commands(), 8);
    expected.push("root".into());
    assert_eq!(fixture.reads(), expected);
    let held_style = app.style_control().set_resolved_tokens_json(true, "null".into());
    app.request_close();
    assert_eq!(rt.block_on(async { tokio::time::timeout(Duration::from_secs(1), held_style).await })
        .expect("close fences style while Back is held"), Err(NativeStylePortError::Closed));
    app.back_button().emit_clicked();
    app.forward_button().emit_clicked();
    project_button.emit_clicked();
    app.enqueue_refresh();
    assert_eq!(app.pending_commands(), 0);
    assert!(app.location_text().is_empty());
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    drive(&mut app, |v| v.stopped().is_some());
    release.send(()).unwrap();
    app.join_stopped().unwrap();
    app.tick();
    assert!(!app.ready());
    assert!(app.location_text().is_empty());
    assert!(app.project_pane().first_child().is_none());
    assert!(app.inspector_pane().first_child().is_none());
    assert_eq!(fixture.reads(), expected, "close cannot dispatch queued reads or resurrect history");
    app.window().destroy();
}

#[test]
fn real_gtk_viewer_and_existing_binary() {
    gtk4::init().unwrap();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let fixture = Fixture::new();
    let (entered, release) = fixture.hold(&token_id("typography.ui.size"));
    let mut app = viewer(&rt, &fixture, locator());
    app.window().present();
    drive(&mut app, |_| entered.try_recv().is_ok());
    assert!(!app.ready());
    assert!(app.surface_handles().is_none());
    assert!(app.project_pane().first_child().is_none());
    assert!(app.inspector_pane().first_child().is_none());
    let mut expected = theme_reads();
    assert_eq!(fixture.reads(), expected, "last dependency must complete before presentation/Project read");
    release.send(()).unwrap();
    drive(&mut app, |v| v.ready() && v.window().is_mapped());
    assert!(text(&app.project_pane()).contains("Native Project"));
    let styles = app.style_control();
    expected.push("project".into());
    assert_eq!(fixture.reads(), expected);
    assert_eq!(rgb(&tool(&app.project_pane())), (17, 34, 51), "actual served non-stock Theme reaches GTK before ready");
    assert!(
        buttons(&app.inspector_pane()).is_empty(),
        "canonical empty inspector, no prefetch"
    );
    buttons(&app.project_pane())[0].emit_clicked();
    drive(&mut app, |v| {
        text(&v.inspector_pane()).contains("Root record") && v.ready()
    });
    expected.push("root".into());
    assert_eq!(fixture.reads(), expected);
    // Two panes emit before a pump: their arrival order must be preserved.
    buttons(&app.inspector_pane())[0].emit_clicked();
    buttons(&app.project_pane())[0].emit_clicked();
    assert_eq!(app.pending_commands(), 2);
    drive(&mut app, |v| {
        v.ready() && v.pending_commands() == 0 && text(&v.inspector_pane()).contains("Root record")
    });
    expected.extend(["b".into(), "root".into()]);
    assert_eq!(fixture.reads(), expected);
    fixture.primary("#617283");
    let idle_until = Instant::now() + Duration::from_millis(100);
    drive(&mut app, |_| Instant::now() >= idle_until);
    assert_eq!(fixture.reads(), expected, "a server edit alone starts no following or reread");
    assert_eq!(rgb(&tool(&app.project_pane())), (17, 34, 51));
    let old_button = buttons(&app.inspector_pane())[0].clone();
    let before = app.surface_handles().unwrap();
    let (entered, release) = fixture.hold("project");
    app.enqueue_refresh();
    drive(&mut app, |_| entered.try_recv().is_ok());
    assert_eq!(rgb(&tool(&app.project_pane())), (97, 114, 131), "Refresh acknowledges the changed Theme before its Project read");
    old_button.emit_clicked();
    app.tick(); // queue the old epoch while refresh is held
    fixture.data.lock().unwrap().child = "c".into();
    release.send(()).unwrap();
    drive(&mut app, |v| v.ready() && v.pending_commands() == 0);
    assert_eq!(app.discarded_intents(), 1, "old epoch is rejected before target routing");
    assert_eq!(
        app.surface_handles().unwrap(),
        before,
        "refresh reuses surfaces"
    );
    expected.extend(theme_reads());
    expected.extend(["project".into(), "root".into()]);
    assert_eq!(
        fixture.reads(), expected,
        "old event cannot read new target under reused key"
    );
    old_button.emit_clicked();
    assert_eq!(
        app.pending_commands(),
        0,
        "detached button cannot enqueue into live session"
    );
    app.tick();
    assert_eq!(
        fixture.reads(),
        expected,
        "destroyed widget queue is detached"
    );
    buttons(&app.inspector_pane())[0].emit_clicked();
    drive(&mut app, |v| {
        text(&v.inspector_pane()).contains("Record c") && v.ready()
    });
    buttons(&app.project_pane())[1].emit_clicked();
    drive(&mut app, |v| {
        text(&v.inspector_pane())
            .to_lowercase()
            .contains("not authorized")
            && v.ready()
    });
    let retained = tool(&app.project_pane());
    app.project_pane().set_sensitive(false);
    let plain_rgb = neutral_disabled_rgb(&retained);
    let themed_disabled = rgb(&retained);
    assert_ne!(themed_disabled, plain_rgb, "disabled styling alone cannot stand in for withdrawal");
    app.project_pane().set_sensitive(true);
    let before_failure = fixture.reads().len();
    fixture.data.lock().unwrap().deny_object = Some(token_id("text.primary"));
    app.enqueue_refresh();
    drive(&mut app, |v| {
        !v.busy() && v.status_text().contains("Theme cannot be read")
    });
    assert!(!app.ready());
    assert_eq!(app.surface_handles().unwrap(), before);
    assert!(app.location_text().is_empty());
    assert!(!app.back_button().is_sensitive());
    assert!(!app.forward_button().is_sensitive());
    assert_eq!(tool(&app.project_pane()), retained, "failed Theme refresh neither destroys nor replaces the panes");
    assert_eq!(rgb(&retained), plain_rgb);
    assert_ne!(rgb(&retained), themed_disabled);
    let dependency_reads = theme_reads();
    let refused_at = dependency_reads.iter().position(|id| id == &token_id("text.primary")).unwrap();
    assert_eq!(&fixture.reads()[before_failure..], &dependency_reads[..=refused_at], "no Project/selection reads after Theme denial");
    fixture.data.lock().unwrap().deny_object = None;
    app.enqueue_refresh();
    drive(&mut app, |v| v.ready());
    assert_eq!(rgb(&tool(&app.project_pane())), (97, 114, 131));
    fixture.primary("malformed-color");
    app.enqueue_refresh();
    drive(&mut app, |v| !v.busy() && v.status_text().contains("Theme cannot be read"));
    assert_eq!(rgb(&tool(&app.project_pane())), plain_rgb, "malformed readable data also withdraws");
    assert_eq!(app.surface_handles().unwrap(), before);
    fixture.primary("#3c4d5e");
    app.enqueue_refresh();
    drive(&mut app, |v| v.ready());
    assert_eq!(rgb(&tool(&app.project_pane())), (60, 77, 94));
    fixture.data.lock().unwrap().deny_project = true;
    app.enqueue_refresh();
    drive(&mut app, |v| !v.busy() && v.status_text().contains("Read failed"));
    assert!(!app.ready());
    assert_eq!(app.surface_handles().unwrap(), before);
    fixture.data.lock().unwrap().deny_project = false;
    fixture.data.lock().unwrap().name = "Fresh Project".into();
    app.enqueue_refresh();
    drive(&mut app, |v| {
        v.ready() && text(&v.project_pane()).contains("Fresh Project")
    });
    let (entered, release) = fixture.hold("project");
    app.enqueue_refresh();
    drive(&mut app, |_| entered.try_recv().is_ok());
    let queued_button = buttons(&app.project_pane())[0].clone();
    for _ in 0..100 {
        queued_button.emit_clicked();
    }
    assert_eq!(app.pending_commands(), 32);
    assert_eq!(app.dropped_commands(), 68);
    // Hold an actual scalar request behind the same guest/read drain. Window
    // close must settle it WITHOUT pumping GTK or waiting for that guest read.
    let held_style = styles.set_resolved_tokens_json(true, "null".into());
    app.request_close();
    assert_eq!(rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(1), held_style).await
    }).expect("window close fences styling independently of guest progress"), Err(NativeStylePortError::Closed));
    queued_button.emit_clicked();
    assert_eq!(
        app.pending_commands(),
        0,
        "close disables admission and clears queued work"
    );
    drive(&mut app, |v| v.stopped().is_some());
    release.send(()).unwrap();
    app.join_stopped().unwrap();
    assert!(app.project_pane().first_child().is_none());
    assert!(app.inspector_pane().first_child().is_none());
    app.window().destroy();

    fixture.data.lock().unwrap().empty = true;
    let mut empty = viewer(&rt, &fixture, locator());
    empty.window().present();
    drive(&mut empty, |v| v.ready());
    assert!(buttons(&empty.project_pane()).is_empty());
    close(&mut empty);
    fixture.data.lock().unwrap().empty = false;
    let mut requested = locator();
    requested.member_key = Some("root".into());
    let mut selected = viewer(&rt, &fixture, requested);
    selected.window().present();
    drive(&mut selected, |v| v.ready());
    assert!(text(&selected.inspector_pane()).contains("Root record"));
    close(&mut selected);
    // Initial failures retain the one composition; repeated explicit retries
    // must not destroy/reopen its terminal style control or duplicate panes.
    for malformed in [false, true] {
        if malformed { fixture.primary("invalid-initial"); }
        else { fixture.data.lock().unwrap().deny = true; }
        let mut initial = viewer(&rt, &fixture, locator());
        initial.window().present();
        drive(&mut initial, |v| !v.busy());
        assert!(initial.status_text().contains("Theme cannot be read"));
        assert!(initial.project_pane().first_child().is_none());
        assert!(initial.inspector_pane().first_child().is_none());
        initial.enqueue_refresh();
        drive(&mut initial, |v| !v.busy() && v.pending_commands() == 0);
        assert!(!initial.ready());
        fixture.data.lock().unwrap().deny = false;
        fixture.primary("#112233");
        initial.enqueue_refresh();
        drive(&mut initial, |v| v.ready());
        assert_eq!(rgb(&tool(&initial.project_pane())), (17, 34, 51));
        assert!(initial.inspector_pane().first_child().unwrap().next_sibling().is_none());
        close(&mut initial);
    }
    fixture.data.lock().unwrap().deny_project = true;
    let mut retry_locator = locator();
    retry_locator.member_key = Some("root".into());
    let mut project_retry = viewer(&rt, &fixture, retry_locator);
    project_retry.window().present();
    drive(&mut project_retry, |v| !v.busy());
    assert!(project_retry.status_text().contains("Read failed"));
    project_retry.enqueue_refresh();
    drive(&mut project_retry, |v| !v.busy() && v.pending_commands() == 0);
    fixture.data.lock().unwrap().deny_project = false;
    project_retry.enqueue_refresh();
    drive(&mut project_retry, |v| v.ready());
    assert!(text(&project_retry.inspector_pane()).contains("Root record"), "explicit member remains pending across failed initial Project reads");
    assert!(project_retry.inspector_pane().first_child().unwrap().next_sibling().is_none());
    close(&mut project_retry);
    // Retirement while an initial dependency is held fences the actual guest
    // traversal. A late HTTP response cannot apply style or resurrect views.
    let (entered, release) = fixture.hold(CATALOG);
    let mut held = viewer(&rt, &fixture, locator());
    held.window().present();
    drive(&mut held, |_| entered.try_recv().is_ok());
    held.request_close();
    drive(&mut held, |v| v.stopped().is_some());
    release.send(()).unwrap();
    held.join_stopped().unwrap();
    assert!(held.project_pane().first_child().is_none());
    assert!(held.inspector_pane().first_child().is_none());
    assert!(!held.ready());
    held.window().destroy();
    // Both apply and withdrawal rejection are terminal, even when canonical
    // composition/actor teardown subsequently completes successfully.
    for withdrawal in [false, true] {
        let mut failed = viewer(&rt, &fixture, locator());
        failed.window().present();
        drive(&mut failed, |v| v.ready());
        drop(failed.style_control().retire());
        fixture.data.lock().unwrap().deny = withdrawal;
        failed.enqueue_refresh();
        drive(&mut failed, |v| v.stopped().is_some());
        assert_eq!(failed.stopped(), Some(false));
        assert!(!failed.ready());
        assert!(failed.join_stopped().is_err(), "successful teardown cannot erase terminal operation failure");
        failed.window().destroy();
        fixture.data.lock().unwrap().deny = false;
    }
    let probe = TcpListener::bind("127.0.0.1:0").unwrap();
    let unreachable = format!("http://{}", probe.local_addr().unwrap());
    drop(probe);
    let transport = ImageReadTransport::new(
        &unreachable,
        TOKEN,
        None,
        Duration::from_secs(1),
        rt.handle().clone(),
    )
    .unwrap();
    let mut offline = Viewer::new(locator(), &unreachable, transport, rt.handle().clone()).unwrap();
    offline.window().present();
    drive(&mut offline, |v| !v.busy() && v.window().is_mapped());
    assert!(offline.status_text().contains("Theme cannot be read"));
    close(&mut offline);
    navigation_controls(&rt);
    authenticated_live_viewer(&rt);
    live_guest_races(&rt);
    binary(&fixture);
}
fn binary(fixture: &Fixture) {
    use std::os::unix::fs::PermissionsExt;
    let executable = env!("CARGO_BIN_EXE_lagrange-host-linux");
    let help = bounded_output(Command::new(executable).args(["view", "--help"]));
    assert!(help.status.success());
    assert!(String::from_utf8(help.stdout)
        .unwrap()
        .contains("--credential-file"));
    let invalid = bounded_output(Command::new(executable).args(["view", "--endpoint"]));
    assert!(!invalid.status.success());
    let credential = std::env::temp_dir().join(format!("native-viewer-cli-{}", std::process::id()));
    std::fs::write(&credential, TOKEN).unwrap();
    std::fs::set_permissions(&credential, std::fs::Permissions::from_mode(0o600)).unwrap();
    let reads_before = fixture.reads().len();
    let mut command = Command::new(executable);
    comma_decimal_environment(&mut command);
    let mut child = ChildGuard(
        command
            .args([
                "view",
                "--endpoint",
                &fixture.origin,
                "--image",
                "i",
                "--project",
                "p",
                "--credential-file",
            ])
            .arg(&credential)
            .args(["--member", "root"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let (tx, rx) = mpsc::channel();
    let stdout = child.stdout.take().unwrap();
    let output = thread::spawn(move || {
        for line in std::io::BufReader::new(stdout).lines() {
            let _ = tx.send(line.unwrap());
        }
    });
    let ready = rx.recv_timeout(Duration::from_secs(6));
    if ready.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    assert_eq!(
        ready.unwrap(),
        "{\"event\":\"native-viewer-ready\"}",
        "actual binary signals only after requested navigation and mapped GTK window"
    );
    let mut expected = theme_reads();
    expected.extend(["project".into(), "root".into()]);
    assert_eq!(&fixture.reads()[reads_before..], expected,
        "hostile-locale actual executable reads exactly the catalog dependencies and explicitly requested root");
    assert_eq!(unsafe { libc::kill(child.id() as i32, libc::SIGTERM) }, 0);
    let limit = Instant::now() + Duration::from_secs(9);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > limit {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("native binary failed to stop")
        }
        thread::sleep(Duration::from_millis(5));
    };
    output.join().unwrap();
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert!(status.success(), "native exit {status}: {stderr}");
    assert!(!stderr.contains(TOKEN));
    std::fs::remove_file(credential).unwrap();
}

// Set only each child's environment. Mutating libc locale in a libtest worker
// would race with the harness and the other native test threads.
fn clear_locale_overrides(command: &mut Command) {
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(|key| key.starts_with("LC_")) {
            command.env_remove(key);
        }
    }
    command.env_remove("LANGUAGE").env_remove("PANGO_LANGUAGE");
}

fn comma_decimal_environment(command: &mut Command) {
    clear_locale_overrides(command);
    command.env("LANG", SWEDISH_LOCALE)
        .env("LC_ALL", SWEDISH_LOCALE)
        .env("LC_NUMERIC", SWEDISH_LOCALE);
}

// Every short diagnostic child has an absolute deadline, bounded concurrent
// pipe readers, and kill/wait custody on failure. It cannot hang the native gate
// or block itself on a full stderr pipe before its timeout is observed.
fn bounded_output(command: &mut Command) -> Output {
    const OUTPUT_LIMIT: u64 = 16 * 1024;
    fn read_output(pipe: impl Read) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        pipe.take(OUTPUT_LIMIT + 1).read_to_end(&mut bytes)?;
        Ok(bytes)
    }
    let mut child = ChildGuard(command.stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().expect("spawn bounded native diagnostic"));
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let out = thread::spawn(move || read_output(stdout));
    let err = thread::spawn(move || read_output(stderr));
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Err(error) => break Err(format!("wait for native diagnostic: {error}")),
            Ok(None) if Instant::now() >= deadline => break Err("native diagnostic exceeded 10s".into()),
            Ok(None) => thread::sleep(Duration::from_millis(5)),
        }
    };
    if status.is_err() {
        let _ = child.kill();
        child.wait().expect("reap failed native diagnostic");
    }
    let stdout = out.join().expect("native stdout reader").expect("read native stdout");
    let stderr = err.join().expect("native stderr reader").expect("read native stderr");
    assert!(stdout.len() <= OUTPUT_LIMIT as usize && stderr.len() <= OUTPUT_LIMIT as usize,
        "native diagnostic exceeded its output limit");
    let status = status.unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&stderr)));
    Output { status, stdout, stderr }
}

fn assert_swedish(locale: &Value) {
    assert!(matches!(locale.as_str(), Some("sv_SE.UTF-8" | "sv_SE.utf8")),
        "actual Swedish UTF-8 locale required, got {locale}");
}

#[test]
fn existing_binary_preserves_locale_and_numeric_json_after_gtk() {
    let mut preflight = Command::new("locale");
    preflight.arg("decimal_point");
    comma_decimal_environment(&mut preflight);
    let preflight = bounded_output(&mut preflight);
    assert!(preflight.status.success(), "install/generate sv_SE.UTF-8 before native tests: {}",
        String::from_utf8_lossy(&preflight.stderr));
    assert_eq!(String::from_utf8(preflight.stdout).unwrap().trim(), ",",
        "sv_SE.UTF-8 must be installed and active; a C-locale fallback is not a proof");

    let executable = env!("CARGO_BIN_EXE_lagrange-host-linux");
    for all_categories in [true, false] {
        let mut command = Command::new(executable);
        command.arg("check-locale");
        clear_locale_overrides(&mut command);
        if all_categories {
            // LC_ALL overrides the apparently protective LC_NUMERIC=C. Only
            // production initialization can establish the actual numeric C.
            command.env("LC_ALL", SWEDISH_LOCALE).env("LANG", "C").env("LC_NUMERIC", "C");
        } else {
            command.env("LANG", SWEDISH_LOCALE).env("LC_NUMERIC", SWEDISH_LOCALE).env("LC_TIME", "C");
        }
        let output = bounded_output(&mut command);
        assert!(output.status.success(), "locale diagnostic failed: {}",
            String::from_utf8_lossy(&output.stderr));
        let text = String::from_utf8(output.stdout).unwrap();
        assert_eq!(text.lines().count(), 1, "one bounded diagnostic record");
        let report: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(report["protocol"], "native-locale-check/v1");
        assert_eq!(report.as_object().unwrap().len(), 4, "fixed diagnostic schema");
        assert_eq!(report["beforeGtk"], report["afterGtk"], "GTK must not reset locale");
        let locale = &report["afterGtk"];
        assert_eq!(locale.as_object().unwrap().len(), 6);
        assert_eq!(locale["numeric"], "C");
        assert_eq!(locale["decimalPoint"], ".");
        assert_swedish(&locale["ctype"]);
        assert_swedish(&locale["messages"]);
        if all_categories {
            assert_swedish(&locale["time"]);
            assert_eq!(locale["monday"], "måndag", "LC_TIME must affect actual libc output");
        } else {
            assert_eq!(locale["time"], "C");
            assert_eq!(locale["monday"], "Monday", "explicit nonnumeric category override survives");
        }
        // Expectations live in Rust: no co-wrong JS parsing or length-only
        // check can mask corruption of the first number in [0,1].
        assert_eq!(report["json"], json!({"array": [0, 1], "fractions": [1.5, -2.75, 0.0625]}));
    }
    let rejected = bounded_output(Command::new(executable).args(["check-locale", "unexpected"]));
    assert!(!rejected.status.success());
    assert!(rejected.stdout.is_empty());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("check-locale accepts no arguments."));
}

struct ChildGuard(std::process::Child);
impl std::ops::Deref for ChildGuard {
    type Target = std::process::Child;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
impl std::ops::DerefMut for ChildGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn retained_runtime_ceiling_child() {
    if std::env::var_os("OE_RETAIN_RUNTIME_TEST").is_none() {
        return;
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (tx, rx) = mpsc::channel();
    runtime.spawn_blocking(move || {
        tx.send(()).unwrap();
        loop {
            thread::park();
        }
    });
    rx.recv().unwrap();
    // Model retained OS resolver work after ordinary viewer cleanup. The exact
    // production ceiling must still terminate this stuck Runtime destruction.
    lagrange_host_linux::native_viewer::cli::start_exit_ceiling();
    drop(runtime);
    panic!("retained blocking worker unexpectedly disappeared");
}

#[test]
fn process_ceiling_survives_retained_runtime_shutdown() {
    let mut child = ChildGuard(
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "retained_runtime_ceiling_child",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("OE_RETAIN_RUNTIME_TEST", "1")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let limit = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < limit, "process ceiling failed");
        thread::sleep(Duration::from_millis(10));
    };
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert_eq!(status.code(), Some(1));
    assert!(
        stderr.contains("Native viewer shutdown exceeded its process deadline."),
        "{stderr}"
    );
}
