//! Actual JavaScript owner -> one native FIFO -> GTK -> acknowledgment proofs.
//! ONE test owns GTK. Portable observation below uses explicit mock storage;
//! it proves this bridge, not remote following or complete native Session T6.
use gtk4::prelude::*;
use lagrange_host_linux::{
    images_composition::public_entry_loader::PublicEntryCompositionLoader,
    js_env::{actor::{JsEnvActor, ShutdownOutcome}, native_style_port::{install_native_style_control, install_native_style_with_receipts, NativeStylePortError},
        renderer_port::{install_renderer_with_realizations, RendererPortHost, RendererPortTx}},
    linux_adapter::RendererAdapterOps,
    native_viewer::environment_loader,
};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn bounded<F: std::future::Future>(rt: &tokio::runtime::Runtime, future: F) -> F::Output {
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(15), future).await })
        .expect("bounded actor/host proof wait")
}

fn host() -> (RendererPortHost, RendererPortTx) {
    RendererPortHost::new(Box::new(|_| Err("GLB is outside this scalar bridge proof".into())))
}

fn install(rt: &tokio::runtime::Runtime, actor: &JsEnvActor, tx: RendererPortTx) {
    bounded(rt, actor.with_context(move |ctx| {
        let style = tx.style_control();
        install_renderer_with_realizations(ctx, tx, "rendererAdapter", Some("epochFor"))?;
        install_native_style_with_receipts(ctx, style, "nativeStyle", Some("styleClosed"))
    })).unwrap();
    let stock: Value = serde_json::from_str(include_str!("../../../test/fixtures/theme/stock-tokens.json")).unwrap();
    let derived: Value = serde_json::from_str(include_str!("../../../test/fixtures/theme/derived-tokens.json")).unwrap();
    start(rt, actor, &format!("globalThis.stock = {stock}; globalThis.derived = {derived};"));
}

fn query(rt: &tokio::runtime::Runtime, actor: &JsEnvActor, source: &str) -> Value {
    let text = bounded(rt, actor.eval_async(source)).expect("guest query");
    serde_json::from_str(&text).unwrap()
}

fn run(rt: &tokio::runtime::Runtime, actor: &JsEnvActor, host: &mut RendererPortHost, source: &str) -> Value {
    let sender = actor.clone_sender();
    let source = source.to_owned();
    let (done, mut receive) = tokio::sync::oneshot::channel();
    rt.spawn(async move { let _ = done.send(sender.eval_async(&source).await); });
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        host.pump();
        match receive.try_recv() {
            Ok(result) => return serde_json::from_str(&result.expect("pumped guest work")).unwrap(),
            Err(tokio::sync::oneshot::error::TryRecvError::Closed) => panic!("guest work lost response"),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => {}
        }
        assert!(Instant::now() < deadline, "bounded GTK/guest proof");
        rt.block_on(tokio::task::yield_now());
    }
}

fn start(rt: &tokio::runtime::Runtime, actor: &JsEnvActor, source: &str) {
    // eval starts a promise but does not occupy an EvalAsync command until its
    // completion. A subsequent push/query can therefore prove owner liveness.
    bounded(rt, actor.eval(source)).expect("start guest work without waiting for GTK");
}

const OPEN: &str = r#"(async () => {
  const {createCompositor} = await import('compositor');
  globalThis.createCompositor = createCompositor;
  globalThis.compositor = createCompositor({rendererAdapter});
  await compositor.openView({viewId:'pane', viewDescriptor:{kind:'canvas',width:400,height:250},
    presentationDescriptor:{kind:'inspector',subject:{objectId:'root'},parameters:{
      fields:{title:{kind:'text',value:'Stored title'}},writable:['title'],
      references:[{kind:'ref',imageId:'image',objectId:'child'}]}}});
  globalThis.handle = compositor.surfaceHandleForView('pane');
  return handle;
})()"#;

fn find_entry(root: &gtk4::Widget) -> Option<gtk4::Entry> {
    if let Ok(entry) = root.clone().downcast() { return Some(entry); }
    let mut child = root.first_child();
    while let Some(widget) = child {
        if let Some(entry) = find_entry(&widget) { return Some(entry); }
        child = widget.next_sibling();
    }
    None
}

struct Pane {
    window: gtk4::Window,
    parent: gtk4::Box,
    root: gtk4::Widget,
    entry: gtk4::Entry,
    focus: gtk4::Widget,
}

impl Pane {
    fn mount(host: &mut RendererPortHost, handle: &str) -> Self {
        let window = gtk4::Window::builder().default_width(450).default_height(300).build();
        let parent = gtk4::Box::new(gtk4::Orientation::Vertical, 0);
        host.adapter().mount_gtk_surface(handle, &parent).unwrap();
        window.set_child(Some(&parent));
        window.present();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !window.is_mapped() {
            host.pump();
            assert!(Instant::now() < deadline, "map real GTK proof window");
        }
        let root = parent.first_child().unwrap().first_child().unwrap();
        let entry = find_entry(&root).expect("real editable inspector field");
        entry.set_text("Typed text is not the stored descriptor");
        assert!(entry.grab_focus());
        host.pump();
        let focus = gtk4::prelude::GtkWindowExt::focus(&window).expect("real non-null focus before styling");
        assert!(focus == entry.clone().upcast::<gtk4::Widget>() || focus.is_ancestor(&entry));
        Self { window, parent, root, entry, focus }
    }

    fn assert_preserved(&self) {
        assert_eq!(self.parent.first_child().unwrap().first_child().unwrap(), self.root);
        assert_eq!(find_entry(&self.root).unwrap(), self.entry);
        assert_eq!(self.entry.text().as_str(), "Typed text is not the stored descriptor");
        assert_eq!(gtk4::prelude::GtkWindowExt::focus(&self.window).unwrap(), self.focus);
    }
}

impl Drop for Pane { fn drop(&mut self) { self.window.destroy(); } }

fn stop(rt: &tokio::runtime::Runtime, actor: JsEnvActor, host: &mut RendererPortHost) {
    host.retire_styles();
    run(rt, &actor, host, "(async () => { await rendererAdapter.destroyAll(); return null; })()");
    assert_eq!(bounded(rt, actor.shutdown()), ShutdownOutcome::Clean);
}

// A real edit gesture is captured while the follow owner is reading. Its
// eligibility is decided only after the actual GTK rendering work has settled.
fn selected_echo_preserves_the_typed_gesture(rt: &tokio::runtime::Runtime) {
    use std::{cell::RefCell, rc::Rc};

    let (mut owner, tx) = host();
    let actor = JsEnvActor::spawn(environment_loader()).unwrap();
    install(rt, &actor, tx);
    let events = Rc::new(RefCell::new(Vec::new()));
    let sink = events.clone();
    owner.adapter().set_intent_sink(Rc::new(move |event| sink.borrow_mut().push(event)));
    let handle = run(rt, &actor, &mut owner, r#"(async () => {
        const {createEnvironmentShell} = await import('environment-shell');
        const {createSelectionModel} = await import('selection-model');
        const {createCompositor} = await import('compositor');
        const compositor = createCompositor({rendererAdapter});
        const defer = () => { let resolve; const promise = new Promise(done => resolve = done); return {promise, resolve}; };
        const target = {kind:'ref', imageId:'image', objectId:'text'};
        const changed = defer(), read = defer(), release = defer(), update = defer(), closed = defer();
        let held = false;
        const shell = createEnvironmentShell({selectionModel:createSelectionModel(), compositor,
          writableSlots:['title'], navigator:{async navigate(subject) {
            if (held) { read.resolve(); await release.promise; }
            return {versionToken:'same-record-version', presentations:[{kind:'inspector', subject,
              context:{fields:{title:{kind:'text',value:'Stored title'}}, references:[]}}]};
          }}});
        await shell.openWorkspace(target);
        await shell.selectObject(target);
        const follow = shell.followSelected({imageId:'image', async openObservation() {
          return {cursor:'anchor', changes:(async function* () { yield await changed.promise; await closed.promise; })(),
            done:closed.promise, stop:closed.resolve};
        }, onUpdate: update.resolve});
        await follow.ready;
        globalThis.beginEcho = () => { held = true; changed.resolve(target); return read.promise.then(() => null); };
        globalThis.finishEcho = () => { release.resolve(); return update.promise.then(() => null); };
        globalThis.explicitRefresh = () => shell.inspectSelected().then(() => null);
        globalThis.stopFollowing = () => follow.stop().then(() => null);
        return compositor.surfaceHandleForView(shell.inspectorViewId);
    })()"#).as_str().unwrap().to_owned();
    let pane = Pane::mount(&mut owner, &handle);
    run(rt, &actor, &mut owner, "beginEcho()");
    pane.entry.emit_activate();
    assert_eq!(events.borrow().len(), 1);
    run(rt, &actor, &mut owner, "finishEcho()");
    pane.assert_preserved();
    assert!(owner.adapter().realization_is_current(&events.borrow()[0]));

    run(rt, &actor, &mut owner, "explicitRefresh()");
    assert!(!owner.adapter().realization_is_current(&events.borrow()[0]));
    pane.entry.emit_activate();
    assert_eq!(events.borrow().len(), 1, "a detached widget cannot submit again");
    run(rt, &actor, &mut owner, "stopFollowing()");
    stop(rt, actor, &mut owner);
}

#[test]
fn acknowledged_scalar_bridge_and_real_portable_theme_follow() {
    gtk4::init().expect("GTK requires Xvfb");
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();

    selected_echo_preserves_the_typed_gesture(&rt);

    // The full port, actual GTK widgets, honest acknowledgment, and a live JS
    // owner while the GTK application is deliberately held.
    let (mut first, tx) = host();
    let actor = JsEnvActor::spawn(environment_loader()).unwrap();
    install(&rt, &actor, tx.clone());
    assert_eq!(query(&rt, &actor, "Object.keys(rendererAdapter).sort()"), json!([
        "attachPresentation", "createSurface", "destroyAll", "destroySurface", "detachPresentation", "resize"]));
    assert_eq!(query(&rt, &actor, "Object.keys(nativeStyle).sort()"), json!(["retire", "setResolvedTokens"]));
    let handle = run(&rt, &actor, &mut first, OPEN).as_str().unwrap().to_owned();
    let pane = Pane::mount(&mut first, &handle);
    let original = first.adapter().gtk_descriptor(&handle).unwrap();
    let original_action = first.adapter().activate_gtk_action(&handle, 0).unwrap().unwrap();
    let plain = first.adapter().gtk_foreground_rgb(&handle).unwrap();
    start(&rt, &actor, r#"
      globalThis.order = [];
      globalThis.__jsenv_on_push = async value => { order.push(value); };
      globalThis.pending = nativeStyle.setResolvedTokens(stock).then(() => order.push('applied'));
    "#);
    bounded(&rt, actor.push("responsive")).unwrap();
    assert_eq!(query(&rt, &actor, "order"), json!(["responsive"]));
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), plain);
    assert_eq!(query(&rt, &actor, "nativeStyle.setResolvedTokens(derived).then(()=>'wrong', e=>e.code)"), "busy");
    assert_eq!(first.pump_ops(1), 1, "exactly one style request, no busy backlog");
    assert_eq!(query(&rt, &actor, "pending.then(() => order)"), json!(["responsive", "applied"]));
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((28, 36, 40)));
    pane.assert_preserved();

    run(&rt, &actor, &mut first, "nativeStyle.setResolvedTokens(derived).then(()=>null)");
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((240, 243, 247)));
    pane.assert_preserved();
    // Actual guest raw values must not silently turn into null withdrawal.
    let invalid = query(&rt, &actor, r#"(async () => {
      const nulled = []; nulled.toJSON = () => null;
      const changed = []; changed.toJSON = () => ({});
      const throwing = []; throwing.toJSON = () => { throw new Error('hidden'); };
      const circular = []; circular.push(circular);
      const cases = [NaN, Infinity, undefined, false, 1, 'x', {}, {toJSON:()=>null},
        nulled, changed, throwing, circular, ['x'.repeat(17000)]];
      const results = [];
      for (const value of cases) {
        try { await nativeStyle.setResolvedTokens(value); results.push('wrong'); }
        catch (error) { results.push([error.name, error.code]); }
      }
      return results;
    })()"#);
    assert_eq!(invalid, json!(vec![json!(["NativeStylePortError", "invalid-input"]); 13]));
    assert_eq!(first.pump_ops(64), 0, "invalid envelopes never dispatch GTK");
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((240, 243, 247)));
    // Semantic invalidity belongs to the GTK validator and acknowledges failure
    // only after that real call, without partially restyling any pane.
    for mutation in ["v.pop()", "v[0] = v[1]", "v[0].path='css.inject'", "v[0].value='red; url(secret)'"] {
        let source = format!("(async()=>{{const v=JSON.parse(JSON.stringify(stock));{mutation};try{{await nativeStyle.setResolvedTokens(v);return 'wrong';}}catch(e){{return e.code;}}}})()");
        assert_eq!(run(&rt, &actor, &mut first, &source), "apply-failed");
        assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((240, 243, 247)));
        pane.assert_preserved();
    }
    run(&rt, &actor, &mut first, "nativeStyle.setResolvedTokens(null).then(()=>null)");
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), plain);
    pane.assert_preserved();
    run(&rt, &actor, &mut first, "nativeStyle.setResolvedTokens(stock).then(()=>null)");
    assert_eq!(first.adapter().gtk_descriptor(&handle).unwrap(), original);
    assert_eq!(first.adapter().activate_gtk_action(&handle, 0).unwrap().unwrap(), original_action);
    let later = run(&rt, &actor, &mut first, r#"(async()=>{
      const view = await compositor.openView({viewId:'later',viewDescriptor:{kind:'canvas'},
        presentationDescriptor:{kind:'inspector',subject:null,parameters:{fields:{},references:[]}}});
      return compositor.surfaceHandleForView(view);
    })()"#);
    assert_eq!(first.adapter().gtk_foreground_rgb(later.as_str().unwrap()).unwrap(), Some((28, 36, 40)),
        "an attach after acknowledged style application consumes the existing adapter appearance");

    // Install another control in the SAME guest: installing it must not redirect
    // the first object's captured functions to a mutable global native target.
    let (mut other, other_tx) = host();
    let other_handle = other.adapter().create_surface(&json!({"kind":"canvas"})).unwrap();
    other.adapter().attach_presentation(&other_handle, &original.clone().unwrap()).unwrap();
    bounded(&rt, actor.with_context(move |ctx| install_native_style_control(ctx, other_tx.style_control(), "otherStyle"))).unwrap();
    run(&rt, &actor, &mut other, "otherStyle.setResolvedTokens(derived).then(()=>null)");
    run(&rt, &actor, &mut first, "nativeStyle.setResolvedTokens(stock).then(()=>null)");
    assert_eq!(other.adapter().gtk_foreground_rgb(&other_handle).unwrap(), Some((240, 243, 247)));
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((28, 36, 40)));
    start(&rt, &actor, "globalThis.firstClosing = nativeStyle.setResolvedTokens(derived).then(()=>'wrong', e=>e.code);");
    assert_eq!(query(&rt, &actor, "nativeStyle.retire().then(()=>true)"), true);
    assert_eq!(query(&rt, &actor, "firstClosing"), "closed");
    first.pump();
    assert_eq!(first.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((28, 36, 40)));
    assert_eq!(other.adapter().gtk_foreground_rgb(&other_handle).unwrap(), Some((240, 243, 247)),
        "retiring and late-pumping one adapter cannot affect another");
    run(&rt, &actor, &mut other, "otherStyle.setResolvedTokens(stock).then(()=>null)");
    assert_eq!(other.adapter().gtk_foreground_rgb(&other_handle).unwrap(), Some((28, 36, 40)),
        "the other control remains live");
    start(&rt, &actor, "globalThis.lost = otherStyle.setResolvedTokens(stock).then(()=>'wrong', e=>e.code);");
    drop(other);
    assert_eq!(query(&rt, &actor, "lost"), "unavailable");
    assert_eq!(query(&rt, &actor, "otherStyle.retire().then(()=>'wrong', e=>e.code)"), "unavailable");
    stop(&rt, actor, &mut first);
    assert!(pane.parent.first_child().is_none());
    drop(pane);

    // A GTK gesture that passed the host's dequeue check can still cross
    // guest-side detach. Check the concrete acknowledgment even when the
    // replacement uses the very same descriptor object on the same handle.
    {
        let (mut owner, tx) = host();
        let actor = JsEnvActor::spawn(environment_loader()).unwrap();
        install(&rt, &actor, tx);
        run(&rt, &actor, &mut owner, OPEN);
        start(&rt, &actor, "globalThis.descriptor = compositor.liveView('pane').presentationDescriptor;");
        let initial = query(&rt, &actor, "epochFor(handle, descriptor)");
        assert!(initial.as_str().unwrap().parse::<u64>().is_ok());
        assert_eq!(query(&rt, &actor, "epochFor(handle, {...descriptor})"), Value::Null);
        start(&rt, &actor, "globalThis.replacing = compositor.presentOn('pane', descriptor);");
        assert_eq!(query(&rt, &actor, "compositor.liveView('pane').presentationDescriptor === descriptor"), true);
        assert_eq!(query(&rt, &actor, "epochFor(handle, descriptor)"), Value::Null,
            "detaching revokes the captured GTK gesture before its work reaches GTK");
        let replacement = run(&rt, &actor, &mut owner, "replacing.then(()=>epochFor(handle, descriptor))");
        assert_ne!(replacement, initial);
        assert!(replacement.as_str().unwrap().parse::<u64>().is_ok());
        stop(&rt, actor, &mut owner);
    }

    // Queued apply AND queued withdrawal: guest retirement and the host's
    // immediate fence settle without a GTK pump, and late dequeue has no effect.
    for withdraw in [false, true] {
        for guest_retirement in [false, true] {
            let (mut owner, tx) = host();
            let actor = JsEnvActor::spawn(environment_loader()).unwrap();
            install(&rt, &actor, tx);
            let handle = run(&rt, &actor, &mut owner, OPEN).as_str().unwrap().to_owned();
            run(&rt, &actor, &mut owner, "nativeStyle.setResolvedTokens(derived).then(()=>null)");
            start(&rt, &actor, &format!("globalThis.held = nativeStyle.setResolvedTokens({}).then(()=>'wrong', e=>e.code);", if withdraw {"null"} else {"stock"}));
            if guest_retirement {
                assert_eq!(query(&rt, &actor, "nativeStyle.retire() === nativeStyle.retire()"), true);
                assert_eq!(query(&rt, &actor, "nativeStyle.retire().then(()=>true)"), true);
            } else { owner.retire_styles(); }
            assert_eq!(query(&rt, &actor, "held"), "closed");
            assert_eq!(query(&rt, &actor, r#"(nativeStyle.setResolvedTokens(stock).then(() => null, error =>
                [styleClosed(error), styleClosed(Object.assign(new Error(error.message), {name:error.name, code:error.code}))]))"#),
                json!([true, false]));
            assert_eq!(query(&rt, &actor, "nativeStyle.setResolvedTokens(stock).then(()=>'wrong', e=>e.code)"), "closed");
            owner.pump();
            assert_eq!(owner.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((240, 243, 247)));
            stop(&rt, actor, &mut owner);
        }
    }

    // Direct Rust destruction fences at invocation, BEFORE polling its future.
    let (mut owner, tx) = host();
    let style = tx.style_control();
    let queued = style.set_resolved_tokens_json(false, include_str!("../../../test/fixtures/theme/stock-tokens.json").into());
    let destruction = tx.destroy_all();
    assert_eq!(bounded(&rt, queued), Err(NativeStylePortError::Closed));
    owner.pump();
    bounded(&rt, destruction).unwrap();

    // Raw Compositor close fences views immediately, but style remains live
    // during its admitted-operation drain until actual destroyAll invocation.
    let (mut owner, tx) = host();
    let actor = JsEnvActor::spawn(environment_loader()).unwrap();
    install(&rt, &actor, tx);
    run(&rt, &actor, &mut owner, OPEN);
    start(&rt, &actor, r#"
      globalThis.destroyDispatched = false;
      globalThis.gate = new Promise(resolve => { globalThis.release = resolve; });
      globalThis.drainCompositor = createCompositor({rendererAdapter:{...rendererAdapter,
          createSurface: async descriptor => { await gate; return rendererAdapter.createSurface(descriptor); },
          destroyAll() { destroyDispatched = true; return rendererAdapter.destroyAll(); },
        }});
        globalThis.opening = drainCompositor.openView({viewDescriptor:{kind:'canvas'},
          presentationDescriptor:{kind:'inspector',subject:null,parameters:{fields:{},references:[]}}}).catch(()=>null);
      globalThis.draining = drainCompositor.destroy();
    "#);
    assert_eq!(query(&rt, &actor, "destroyDispatched"), false);
    run(&rt, &actor, &mut owner, "nativeStyle.setResolvedTokens(stock).then(()=>null)");
    assert_eq!(query(&rt, &actor, "destroyDispatched"), false, "raw Compositor drain has not called the port fence");
    start(&rt, &actor, "release();");
    run(&rt, &actor, &mut owner, "draining.then(()=>null)");
    assert_eq!(query(&rt, &actor, "destroyDispatched"), true);
    assert_eq!(query(&rt, &actor, "nativeStyle.setResolvedTokens(stock).then(()=>'wrong', e=>e.code)"), "closed");
    assert!(owner.adapter().gtk_descriptor(query(&rt, &actor, "handle").as_str().unwrap()).is_err());
    stop(&rt, actor, &mut owner);

    // Explicit guest destroyAll wins over held apply/withdrawal without GTK.
    for withdraw in [false, true] {
        let (mut owner, tx) = host();
        let actor = JsEnvActor::spawn(environment_loader()).unwrap();
        install(&rt, &actor, tx);
        let handle = run(&rt, &actor, &mut owner, OPEN).as_str().unwrap().to_owned();
        run(&rt, &actor, &mut owner, "nativeStyle.setResolvedTokens(derived).then(()=>null)");
        start(&rt, &actor, &format!("globalThis.held=nativeStyle.setResolvedTokens({}).then(()=>'wrong',e=>e.code); globalThis.destruction=rendererAdapter.destroyAll();", if withdraw {"null"} else {"stock"}));
        assert_eq!(query(&rt, &actor, "held"), "closed");
        run(&rt, &actor, &mut owner, "destruction.then(()=>null)");
        assert!(owner.adapter().gtk_descriptor(&handle).is_err());
        stop(&rt, actor, &mut owner);
    }

    // The canonical native lifecycle follows actual public Images through the GTK bridge.
    let loader = environment_loader()
        .with_module("session-theme-lifecycle", include_str!("../../../src/session-theme-lifecycle.js"))
        .with_module("test/theme-bridge", include_str!("support/native-theme-bridge.js"));
    let (loader, audit) = PublicEntryCompositionLoader::new(loader).unwrap();
    let actor = JsEnvActor::spawn(loader).unwrap();
    let (mut owner, tx) = host();
    install(&rt, &actor, tx);
    let handle = run(&rt, &actor, &mut owner, r#"(async()=>{
      const {open} = await import('test/theme-bridge');
      globalThis.themeProof = await open({rendererAdapter,nativeStyle,stock});
      return themeProof.handle;
    })()"#).as_str().unwrap().to_owned();
    let pane = Pane::mount(&mut owner, &handle);
    assert_eq!(owner.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((28, 36, 40)));
    query(&rt, &actor, "themeProof.edit().then(()=>null)");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        owner.pump();
        if owner.adapter().gtk_foreground_rgb(&handle).unwrap() == Some((17, 34, 51)) { break; }
        assert!(Instant::now() < deadline, "real authorized invalidation must update GTK");
    }
    assert_eq!(owner.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((17, 34, 51)));
    pane.assert_preserved();
    query(&rt, &actor, "themeProof.denyDependency().then(()=>null)");
    let deadline = Instant::now() + Duration::from_secs(15);
    let state = loop {
        owner.pump();
        let state = query(&rt, &actor, "themeProof.state()");
        if state["errors"].as_array().unwrap().len() == 1 { break state; }
        assert!(Instant::now() < deadline, "readable Theme invalidation must reach denied dependency");
    };
    assert_eq!(state["errors"], json!(["AuthorityError"]));
    assert!(state["reads"].as_array().unwrap().contains(&json!("denied-token")));
    assert!(state["changes"].as_array().unwrap().contains(&json!({"objectId":"theme","kind":"object.put"})));
    assert_eq!(owner.adapter().gtk_foreground_rgb(&handle).unwrap(), plain,
        "denied dependency withdraws the provider instead of replacing it with another palette");
    pane.assert_preserved();
    assert_eq!(run(&rt, &actor, &mut owner, "themeProof.restore()"), handle.as_str());
    assert_eq!(owner.adapter().gtk_foreground_rgb(&handle).unwrap(), Some((17, 34, 51)));
    pane.assert_preserved();
    start(&rt, &actor, "globalThis.closedSession = themeProof.closeDuringOpen();");
    assert_eq!(query(&rt, &actor, "nativeStyle.setResolvedTokens(stock).then(()=>'wrong', e=>e.code)"), "closed",
        "canonical close fenced the real port before the admitted renderer operation could drain");
    run(&rt, &actor, &mut owner, "closedSession.then(()=>null)");
    assert!(pane.parent.first_child().is_none());
    let audit = audit.lock().unwrap();
    assert!(!audit.is_empty());
    assert!(audit.iter().all(|(_, requested, _)| requested == "portable-runtime"));
    drop(audit);
    assert_eq!(bounded(&rt, actor.shutdown()), ShutdownOutcome::Clean);
}
