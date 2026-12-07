//! GTK session owner. All waiting UI commands stay here; the worker receives
//! exactly one operation at a time and never touches GTK or semantic targets.
use crate::image_read_transport::{install_read_transport, ImageReadTransport};
use crate::js_env::{
    actor::{JsEnvActor, ShutdownOutcome},
    native_style_port::{install_native_style_with_receipts, NativeStyleControl},
    renderer_port::{install_renderer_with_realizations, RendererPortHost},
};
use crate::linux_adapter::{RealizedIntent, RendererAdapterOps};
use gtk4::prelude::*;
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, collections::VecDeque, rc::Rc, sync::mpsc, thread, time::Duration};
use tokio::sync::{mpsc as async_mpsc, watch};

const QUEUE_LIMIT: usize = 32;
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Locator {
    pub live: bool,
    pub edit_text: bool,
    pub image_id: String,
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_key: Option<String>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Handles {
    project: String,
    inspector: String,
}
#[derive(Clone, Deserialize)]
enum RefKind {
    #[serde(rename = "ref")]
    Ref,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObjectLocation {
    #[serde(rename = "kind")]
    _kind: RefKind,
    #[serde(default, deserialize_with = "optional_image_id")]
    image_id: Option<String>,
    #[serde(deserialize_with = "nonempty_object_id")]
    object_id: String,
}
fn optional_image_id<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}
fn nonempty_object_id<'de, D: serde::Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    let value = String::deserialize(input)?;
    if value.is_empty() {
        return Err(serde::de::Error::custom("Object identity must not be empty"));
    }
    Ok(value)
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NavigationState {
    // An explicit null is legal; an omitted state field is a malformed result.
    #[serde(deserialize_with = "Option::deserialize")]
    current: Option<ObjectLocation>,
    can_back: bool,
    can_forward: bool,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum EditStatus {
    Available,
    Confirmed,
    ConfirmedReadFailed,
    RefreshOriginal,
    Denied,
    Conflict,
    ConflictReadFailed,
    Uncertain,
}
impl EditStatus {
    fn message(&self) -> &'static str {
        match self {
            Self::RefreshOriginal => "Editing paused · Return to the edited object and Refresh",
            Self::Available => "Connected · Text editing",
            Self::Confirmed => "Edit accepted · Current value reread",
            Self::ConfirmedReadFailed => "Edit accepted · Refresh to read the current value",
            Self::Denied => "Edit denied",
            Self::Conflict => "Edit conflicted · Current value reread",
            Self::ConflictReadFailed => "Edit conflicted · Refresh to read the current value",
            Self::Uncertain => "Edit outcome unknown · Refresh before editing again",
        }
    }
}
#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
enum OperationResult {
    Ready { handles: Handles, navigation: NavigationState, edit: Option<EditStatus> },
    ThemeFailed,
    ReadFailed,
    Terminal,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Projection {
    revision: u64,
    result: OperationResult,
}
enum Command {
    Refresh,
    Back,
    Forward,
    Activate(RealizedIntent),
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum InputState {
    Starting,
    Ready,
    RecoverableFailure,
}
struct InputQueue {
    commands: VecDeque<Command>,
    closing: bool,
    state: InputState,
    dropped: usize,
}
impl InputQueue {
    fn failed(&mut self) {
        if self.state != InputState::RecoverableFailure {
            self.commands.clear();
        }
        // Once failure is visible, only explicit Refresh requests can enter.
        // Another status receipt must not erase a user's pending recovery.
        self.state = InputState::RecoverableFailure;
    }
    fn push(&mut self, command: Command) -> bool {
        if self.closing || (!matches!(&command, Command::Refresh) && self.state != InputState::Ready) {
            return false;
        }
        if self.commands.len() == QUEUE_LIMIT {
            self.dropped += 1;
            return false;
        }
        self.commands.push_back(command);
        true
    }
}
enum Event {
    Completed(Result<Projection, ()>),
    Stopped(bool),
}

pub struct Viewer {
    window: gtk4::Window,
    status: gtk4::Label,
    refresh: gtk4::Button,
    back: gtk4::Button,
    forward: gtk4::Button,
    location: gtk4::Label,
    project: gtk4::Box,
    inspector: gtk4::Box,
    renderer: RendererPortHost,
    transport: ImageReadTransport,
    commands: async_mpsc::Sender<Command>,
    close: watch::Sender<bool>,
    events: mpsc::Receiver<Event>,
    live_status: watch::Receiver<Option<Projection>>,
    revision: u64,
    worker: Option<thread::JoinHandle<()>>,
    queue: Rc<RefCell<InputQueue>>,
    handles: Option<Handles>,
    busy: bool,
    ready: bool,
    closing: bool,
    stopped: Option<bool>,
    failed: bool,
    discarded: usize,
}
impl Viewer {
    /// Must run on the GTK owner after gtk4::init. Network execution is supplied
    /// by the process root and is independent of the embedded guest's executor.
    pub fn new(
        locator: Locator,
        endpoint_label: &str,
        transport: ImageReadTransport,
        executor: tokio::runtime::Handle,
    ) -> Result<Self, String> {
        let window = gtk4::Window::builder()
            .title("Lagrange Environment")
            .default_width(1000)
            .default_height(700)
            .build();
        let body = gtk4::Box::new(gtk4::Orientation::Vertical, 12);
        body.set_margin_top(16);
        body.set_margin_bottom(16);
        body.set_margin_start(16);
        body.set_margin_end(16);
        let endpoint = gtk4::Label::new(Some(endpoint_label));
        endpoint.set_xalign(0.0);
        let status = gtk4::Label::new(Some("Connecting…"));
        status.set_xalign(0.0);
        let refresh = gtk4::Button::with_label("Refresh");
        let back = gtk4::Button::with_label("Back");
        let forward = gtk4::Button::with_label("Forward");
        back.set_sensitive(false);
        forward.set_sensitive(false);
        let location = gtk4::Label::new(None);
        location.set_xalign(0.0);
        location.set_selectable(true);
        location.set_wrap(true);
        let toolbar = gtk4::Box::new(gtk4::Orientation::Horizontal, 12);
        status.set_hexpand(true);
        toolbar.append(&status);
        toolbar.append(&back);
        toolbar.append(&forward);
        toolbar.append(&refresh);
        let panes = gtk4::Paned::new(gtk4::Orientation::Horizontal);
        panes.set_position(340);
        panes.set_vexpand(true);
        let project = gtk4::Box::new(gtk4::Orientation::Vertical, 8);
        let inspector = gtk4::Box::new(gtk4::Orientation::Vertical, 8);
        let left = gtk4::ScrolledWindow::builder()
            .child(&project)
            .hexpand(true)
            .vexpand(true)
            .build();
        let right = gtk4::ScrolledWindow::builder()
            .child(&inspector)
            .hexpand(true)
            .vexpand(true)
            .build();
        panes.set_start_child(Some(&left));
        panes.set_end_child(Some(&right));
        body.append(&endpoint);
        body.append(&toolbar);
        body.append(&location);
        body.append(&panes);
        window.set_child(Some(&body));
        let (mut renderer, renderer_tx) = RendererPortHost::new(Box::new(|_| {
            Err("GLB is unavailable in this viewer composition".into())
        }));
        let queue = Rc::new(RefCell::new(InputQueue {
            commands: VecDeque::new(),
            closing: false,
            state: InputState::Starting,
            dropped: 0,
        }));
        let input = queue.clone();
        renderer.adapter().set_intent_sink(Rc::new(move |event| {
            input.borrow_mut().push(Command::Activate(event));
        }));
        // A Viewer owns its three actual GTK toolbar bindings. The shell
        // chooses navigation targets when the queued commands are admitted.
        let bind_button = |button: &gtk4::Button, command: fn() -> Command| {
            let input = queue.clone();
            let notice = status.clone();
            button.connect_clicked(move |_| {
                let mut input = input.borrow_mut();
                let dropped = input.dropped;
                input.push(command());
                if input.dropped != dropped { notice.set_text("Input queue full. Please wait."); }
            });
        };
        bind_button(&back, || Command::Back);
        bind_button(&forward, || Command::Forward);
        bind_button(&refresh, || Command::Refresh);
        let (commands, mut requests) = async_mpsc::channel(1);
        let (close, mut closing) = watch::channel(false);
        let (notify, events) = mpsc::channel();
        let (publish, live_status) = watch::channel(None);
        let live = locator.live;
        let network = transport.clone();
        let styles = renderer_tx.style_control();
        let config = serde_json::to_string(&locator).map_err(|_| "Invalid viewer locator")?;
        let worker = thread::Builder::new().name("native-viewer-session".into()).spawn(move || {
            executor.block_on(async move {
                let actor = match super::loader().and_then(JsEnvActor::spawn) {
                    Ok(actor) => actor,
                    Err(_) => {
                        drop(styles.retire());
                        let _ = notify.send(Event::Stopped(false)); return;
                    }
                };
                let installed_styles = styles.clone();
                let host_close = closing.clone();
                let installed = actor.with_context(move |ctx| {
                    install_renderer_with_realizations(ctx, renderer_tx, "__viewerRenderer", live.then_some("__viewerEpoch"))?;
                    ctx.globals().set("__viewerClosing", rquickjs::Function::new(ctx.clone(), move || *host_close.borrow())?)?;
                    ctx.globals().set("__viewerStatus", rquickjs::Function::new(ctx.clone(), move |json: String| {
                        let decoded = serde_json::from_str::<Projection>(&json).map_err(|_| rquickjs::Error::new_from_js_message(
                            "viewer status", "projection", "Invalid guest status"))?;
                        publish.send_replace(Some(decoded));
                        Ok::<_, rquickjs::Error>(())
                    })?)?;
                    install_native_style_with_receipts(ctx, installed_styles, "__viewerStyle", live.then_some("__viewerStyleClosed"))?;
                    install_read_transport(ctx, network)
                }).await;
                if installed.is_err() {
                    drop(styles.retire());
                    let _ = actor.shutdown().await;
                    let _ = notify.send(Event::Stopped(false)); return;
                }
                let sender = actor.clone_sender();
                let open = format!(r#"(async () => {{
                  if (!globalThis.__nativeSession) {{
                    const {{createNativeViewer}} = await import('native/viewer-session');
                    globalThis.__nativeSession = createNativeViewer({{...{config},rendererAdapter:__viewerRenderer,nativeStyle:__viewerStyle,epochFor:globalThis.__viewerEpoch,hostClosing:__viewerClosing,isStyleRetirementRefusal:globalThis.__viewerStyleClosed,publishStatus:__viewerStatus}});
                  }}
                  return __nativeSession.refresh();
                }})()"#);
                let mut next = Some(open.clone());
                let mut failed = false;
                loop {
                    if *closing.borrow() { break; }
                    if let Some(source) = next.take() {
                        let operation = sender.eval_async(&source);
                        let result = tokio::select! {
                            biased;
                            _ = closing.changed() => break,
                            result = operation => result.ok().and_then(|text| if live {
                                serde_json::from_str(&text).ok()
                            } else {
                                serde_json::from_str(&text).ok().map(|result| Projection {revision: 0, result})
                            }).ok_or(()),
                        };
                        failed = result.is_err();
                        if notify.send(Event::Completed(result)).is_err() || failed { break; }
                    }
                    let command = tokio::select! {
                        biased;
                        _ = closing.changed() => break,
                        request = requests.recv() => match request { Some(command) => command, None => break },
                    };
                    next = Some(match command {
                        Command::Refresh => open.clone(),
                        Command::Back => "__nativeSession.goBack()".into(),
                        Command::Forward => "__nativeSession.goForward()".into(),
                        Command::Activate(event) => format!("__nativeSession.activate({}, {}, {})",
                            serde_json::to_string(&event.surface_handle).expect("string serialization"),
                            serde_json::to_string(&event.intent).expect("intent serialization"),
                            serde_json::to_string(&event.epoch.to_string()).expect("epoch serialization")),
                    });
                }
                // Queue teardown before shutdown. GTK keeps pumping operations;
                // the actor's whole-drain deadline is recorded immediately.
                drop(styles.retire());
                let teardown = sender.eval_async("(async () => { await globalThis.__nativeSession?.close(); return null; })()");
                let (teardown, outcome) = tokio::join!(teardown, actor.shutdown_within(Duration::from_secs(5)));
                let _ = notify.send(Event::Stopped(!failed && teardown.is_ok() && outcome == ShutdownOutcome::Clean));
            });
        }).map_err(|_| "Cannot start native viewer session")?;
        Ok(Self {
            window,
            status,
            refresh,
            back,
            forward,
            location,
            project,
            inspector,
            renderer,
            transport,
            commands,
            close,
            events,
            live_status,
            revision: 0,
            worker: Some(worker),
            queue,
            handles: None,
            busy: true,
            ready: false,
            closing: false,
            stopped: None,
            failed: false,
            discarded: 0,
        })
    }
    pub fn window(&self) -> gtk4::Window {
        self.window.clone()
    }
    pub fn refresh_button(&self) -> gtk4::Button {
        self.refresh.clone()
    }
    pub fn back_button(&self) -> gtk4::Button { self.back.clone() }
    pub fn forward_button(&self) -> gtk4::Button { self.forward.clone() }
    pub fn location_text(&self) -> String { self.location.text().to_string() }
    pub fn status_text(&self) -> String {
        self.status.text().to_string()
    }
    pub fn ready(&self) -> bool {
        self.ready && !self.busy && !self.closing
    }
    pub fn busy(&self) -> bool {
        self.busy
    }
    pub fn closing(&self) -> bool {
        self.closing
    }
    pub fn stopped(&self) -> Option<bool> {
        self.stopped
    }
    pub fn discarded_intents(&self) -> usize {
        self.discarded
    }
    pub fn project_pane(&self) -> gtk4::Box {
        self.project.clone()
    }
    pub fn inspector_pane(&self) -> gtk4::Box {
        self.inspector.clone()
    }
    pub fn surface_handles(&self) -> Option<(String, String)> {
        self.handles
            .as_ref()
            .map(|h| (h.project.clone(), h.inspector.clone()))
    }
    /// The same host-only scalar control installed in this viewer's actor.
    /// Theme selection and following are not part of this window's policy.
    pub fn style_control(&self) -> NativeStyleControl { self.renderer.style_control() }
    pub fn enqueue_refresh(&mut self) {
        self.refresh.emit_clicked();
    }
    pub fn pending_commands(&self) -> usize {
        self.queue.borrow().commands.len()
    }
    pub fn dropped_commands(&self) -> usize {
        self.queue.borrow().dropped
    }

    pub fn request_close(&mut self) {
        if self.closing {
            return;
        }
        self.closing = true;
        let _ = self.close.send(true);
        self.renderer.retire_styles(); // independent of a held guest command
        self.ready = false;
        self.back.set_sensitive(false);
        self.forward.set_sensitive(false);
        self.location.set_text("");
        {
            let mut input = self.queue.borrow_mut();
            input.closing = true;
            input.commands.clear();
        }
        self.transport.close(); // independent of JavaScript progress
        self.window.set_visible(false);
    }
    fn apply_projection(&mut self, projection: Projection) {
        if self.closing || projection.revision < self.revision { return; }
        self.revision = projection.revision;
        match projection.result {
            OperationResult::Ready { handles, navigation, edit } => {
                let mounted = self
                    .renderer
                    .adapter()
                    .mount_gtk_surface(&handles.project, &self.project)
                    .and_then(|_| {
                        self.renderer
                            .adapter()
                            .mount_gtk_surface(&handles.inspector, &self.inspector)
                    });
                if mounted.is_err() {
                    self.failed = true;
                    self.request_close();
                    return;
                }
                self.handles = Some(handles);
                self.ready = true;
                self.queue.borrow_mut().state = InputState::Ready;
                self.back.set_sensitive(!self.busy && navigation.can_back);
                self.forward.set_sensitive(!self.busy && navigation.can_forward);
                self.location.set_text(&navigation.current.map_or_else(
                    || "No object selected.".into(),
                    |current| format!("Image: {} · Object: {}",
                        current.image_id.as_deref().unwrap_or("(unspecified)"), current.object_id),
                ));
                self.project.set_sensitive(true);
                self.inspector.set_sensitive(true);
                if !self.busy { self.status.set_text(edit.as_ref().map_or("Connected · Read only", EditStatus::message)); }
            }
            failure @ (OperationResult::ThemeFailed | OperationResult::ReadFailed) => {
                self.ready = false;
                self.back.set_sensitive(false);
                self.forward.set_sensitive(false);
                self.location.set_text("");
                self.queue.borrow_mut().failed();
                self.project.set_sensitive(false);
                self.inspector.set_sensitive(false);
                self.status.set_text(match failure {
                    OperationResult::ThemeFailed => "Theme cannot be read or is invalid. Use Refresh to retry.",
                    _ => "Read failed or access denied. Use Refresh to reconnect.",
                });
            }
            OperationResult::Terminal => {
                self.failed = true;
                self.status.set_text("Native viewer failed.");
                self.request_close();
            }
        }
    }
    /// Called from one GLib callback. No recursive MainContext iteration and no
    /// blocking actor call occurs while the GTK owner holds this mutable borrow.
    pub fn tick(&mut self) {
        self.renderer.pump_ops(64);
        let latest = if self.live_status.has_changed().unwrap_or(false) {
            self.live_status.borrow_and_update().clone()
        } else { None };
        if let Some(projection) = latest { self.apply_projection(projection); }
        while let Ok(event) = self.events.try_recv() {
            match event {
                Event::Completed(result) => {
                    self.busy = false;
                    if self.closing {
                        continue;
                    }
                    match result {
                        Ok(completed) => {
                            // A newer idle update can cross an older success in
                            // the two channels. Only this receipt releases busy.
                            let latest = self.live_status.borrow_and_update().clone();
                            let current = latest.filter(|p| p.revision > completed.revision);
                            self.apply_projection(current.unwrap_or(completed));
                        }
                        Err(()) => {
                            self.failed = true;
                            self.status.set_text("Native viewer failed.");
                            self.request_close();
                        }
                    }
                }
                Event::Stopped(clean) => {
                    self.renderer.retire_styles();
                    self.stopped = Some(clean && !self.failed);
                    if !clean { self.request_close(); }
                    self.ready = false;
                    self.back.set_sensitive(false);
                    self.forward.set_sensitive(false);
                    self.location.set_text("");
                    self.busy = false;
                    let _ = self.renderer.adapter().destroy_all();
                }
            }
        }
        if self.closing || self.busy || self.stopped.is_some() {
            return;
        }
        loop {
            let command = { self.queue.borrow_mut().commands.pop_front() };
            let Some(command) = command else {
                break;
            };
            if let Command::Activate(event) = &command {
                if !self.renderer.adapter().realization_is_current(event) {
                    self.discarded += 1;
                    continue;
                }
            }
            if self.commands.try_send(command).is_err() {
                self.failed = true;
                self.request_close();
                return;
            }
            self.busy = true;
            self.back.set_sensitive(false);
            self.forward.set_sensitive(false);
            self.status.set_text("Reading…");
            break;
        }
    }
    /// Only call after Stopped; no wait on GTK-dependent guest work remains.
    pub fn join_stopped(&mut self) -> Result<(), String> {
        if self.stopped.is_none() {
            return Err("Viewer has not stopped".into());
        }
        if let Some(worker) = self.worker.take() {
            worker.join().map_err(|_| "Viewer worker failed")?;
        }
        if self.stopped != Some(true) {
            return Err("Native viewer shutdown was incomplete".into());
        }
        Ok(())
    }
}
impl Drop for Viewer {
    fn drop(&mut self) {
        let _ = self.close.send(true);
        self.renderer.retire_styles();
        {
            let mut input = self.queue.borrow_mut();
            input.closing = true;
            input.commands.clear();
        }
        self.transport.close();
        let _ = self.renderer.adapter().destroy_all();
    }
}

#[cfg(test)]
mod tests {
    use super::{Command, InputQueue, InputState, OperationResult};

    #[test]
    fn only_a_refresh_admitted_after_failure_survives_a_repeated_failure() {
        let mut input = InputQueue {
            commands: Default::default(), closing: false, state: InputState::Starting, dropped: 0,
        };
        assert!(input.push(Command::Refresh));
        input.failed();
        assert!(input.commands.is_empty());
        assert!(!input.push(Command::Back));
        assert!(input.push(Command::Refresh));
        input.failed();
        assert!(matches!(input.commands.pop_front(), Some(Command::Refresh)));
        assert!(input.commands.is_empty());

        input.state = InputState::Ready;
        assert!(input.push(Command::Forward));
        assert!(input.push(Command::Refresh));
        input.failed();
        assert!(input.commands.is_empty(), "a new failure fences the previous healthy queue");
        input.failed();
        assert!(input.commands.is_empty(), "repeated failure never synthesizes recovery");
        input.closing = true;
        assert!(!input.push(Command::Refresh));
    }

    use serde_json::{json, Value};

    #[test]
    fn navigation_result_has_a_closed_explicit_data_shape() {
        let empty = json!({"kind":"ready", "handles":{"project":"p", "inspector":"i"},
            "navigation":{"current":null, "canBack":false, "canForward":false}});
        assert!(serde_json::from_value::<OperationResult>(empty.clone()).is_ok());
        let mut located = empty.clone();
        located["navigation"]["current"] = json!({"kind":"ref", "imageId":"image", "objectId":"object"});
        assert!(serde_json::from_value::<OperationResult>(located.clone()).is_ok());
        // Absent and empty image identifiers retain the shared distinction;
        // neither is silently manufactured from a present null or other type.
        for image in [None, Some(json!(""))] {
            let mut value = located.clone();
            let current = value["navigation"]["current"].as_object_mut().unwrap();
            current.remove("imageId");
            if let Some(image) = image { current.insert("imageId".into(), image); }
            assert!(serde_json::from_value::<OperationResult>(value).is_ok());
        }
        for field in ["current", "canBack", "canForward"] {
            let mut value = empty.clone();
            value["navigation"].as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<OperationResult>(value).is_err(), "missing {field}");
        }
        for field in ["kind", "objectId"] {
            let mut value = located.clone();
            value["navigation"]["current"].as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<OperationResult>(value).is_err(), "missing current {field}");
        }
        let mut absent = empty.clone();
        absent.as_object_mut().unwrap().remove("navigation");
        assert!(serde_json::from_value::<OperationResult>(absent).is_err());
        for (pointer, invalid) in [
            ("/navigation", Value::Null),
            ("/navigation/current", json!([])),
            ("/navigation/current/kind", json!("pinned-ref")),
            ("/navigation/current/objectId", json!("")),
            ("/navigation/current/objectId", json!(5)),
            ("/navigation/current/imageId", Value::Null),
            ("/navigation/current/imageId", json!(5)),
            ("/navigation/canBack", json!(1)),
            ("/navigation/canForward", Value::Null),
        ] {
            let mut value = located.clone();
            *value.pointer_mut(pointer).unwrap() = invalid;
            assert!(serde_json::from_value::<OperationResult>(value).is_err(), "invalid {pointer}");
        }
        for pointer in ["", "/navigation", "/navigation/current"] {
            let mut value = located.clone();
            value.pointer_mut(pointer).unwrap().as_object_mut().unwrap()
                .insert("unexpected".into(), json!(true));
            assert!(serde_json::from_value::<OperationResult>(value).is_err(), "extra field at {pointer}");
        }
    }
}
