//! NativeStylePort owns acknowledged scalar style dispatch and retirement.
//! Execution uses RendererPortHost's existing FIFO and GTK pump. There is no
//! second scheduler, renderer operation, palette, observer or Session here.
use std::sync::{mpsc, Arc, Mutex};

use futures::future::BoxFuture;
use serde_json::Value;
use tokio::sync::{oneshot, watch};

use super::renderer_port::HostRequest;
use crate::linux_adapter::LinuxRendererAdapter;

const MAX_STYLE_BYTES: usize = 16 * 1024;
type StyleResult = Result<(), NativeStylePortError>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeStylePortError {
    Closed,
    Busy,
    InvalidInput,
    ApplyFailed(String),
    Unavailable,
}

impl NativeStylePortError {
    fn code(&self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Busy => "busy",
            Self::InvalidInput => "invalid-input",
            Self::ApplyFailed(_) => "apply-failed",
            Self::Unavailable => "unavailable",
        }
    }

    fn message(&self) -> &str {
        match self {
            Self::Closed => "Native style control is retired.",
            Self::Busy => "Native style application is still pending.",
            Self::InvalidInput => "Invalid native style input.",
            Self::ApplyFailed(message) => message,
            Self::Unavailable => "Native style host is unavailable.",
        }
    }
}

struct Pending {
    id: u64,
    tokens: Option<Value>,
    done: oneshot::Sender<StyleResult>,
}

enum Work {
    Idle,
    Queued(Pending),
    Applying(u64),
}

struct State {
    closed: bool,
    next_id: u64,
    work: Work,
    // Only retirement's result is retained, never a token or prior apply error.
    terminal: Option<StyleResult>,
}

struct Inner {
    state: Mutex<State>,
    retired: watch::Sender<bool>,
}

impl Inner {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        // No external code, GTK, await or acknowledgment runs under this lock.
        self.state.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    fn retire(&self) {
        let (pending, terminal) = {
            let mut state = self.lock();
            state.closed = true;
            let pending = match std::mem::replace(&mut state.work, Work::Idle) {
                Work::Queued(pending) => Some(pending),
                work => { state.work = work; None }
            };
            if matches!(state.work, Work::Idle) && state.terminal.is_none() {
                state.terminal = Some(Ok(()));
            }
            (pending, state.terminal.is_some())
        };
        if let Some(pending) = pending {
            let _ = pending.done.send(Err(NativeStylePortError::Closed));
        }
        if terminal { self.retired.send_replace(true); }
    }

    fn unavailable(&self) {
        let pending = {
            let mut state = self.lock();
            state.closed = true;
            let pending = match std::mem::replace(&mut state.work, Work::Idle) {
                Work::Queued(pending) => Some(pending),
                _ => None,
            };
            if state.terminal.is_none() {
                state.terminal = Some(Err(NativeStylePortError::Unavailable));
            }
            pending
        };
        if let Some(pending) = pending {
            let _ = pending.done.send(Err(NativeStylePortError::Unavailable));
        }
        self.retired.send_replace(true);
    }
}

/// One control belongs to one GTK adapter lifetime. Clones share custody;
/// retirement is terminal. Only one queued/applying style request is admitted.
#[derive(Clone)]
pub struct NativeStyleControl {
    tx: mpsc::Sender<HostRequest>,
    inner: Arc<Inner>,
}

impl NativeStyleControl {
    pub(crate) fn new(tx: mpsc::Sender<HostRequest>) -> Self {
        let (retired, _) = watch::channel(false);
        Self { tx, inner: Arc::new(Inner {
            state: Mutex::new(State { closed: false, next_id: 0, work: Work::Idle, terminal: None }),
            retired,
        }) }
    }

    /// Registration is synchronous, before the returned future is first polled.
    /// `withdraw` records RAW null intent; JSON null cannot turn an apply into
    /// withdrawal. Token semantics are checked only by the existing GTK setter.
    pub fn set_resolved_tokens_json(&self, withdraw: bool, json: String) -> BoxFuture<'static, StyleResult> {
        let registration = (|| {
            if json.len() > MAX_STYLE_BYTES { return Err(NativeStylePortError::InvalidInput); }
            let value: Value = serde_json::from_str(&json).map_err(|_| NativeStylePortError::InvalidInput)?;
            let tokens = match (withdraw, value) {
                (true, Value::Null) => None,
                (false, value @ Value::Array(_)) => Some(value),
                _ => return Err(NativeStylePortError::InvalidInput),
            };
            let mut state = self.inner.lock();
            if state.closed {
                return Err(if matches!(state.terminal, Some(Err(_))) {
                    NativeStylePortError::Unavailable
                } else { NativeStylePortError::Closed });
            }
            if !matches!(state.work, Work::Idle) { return Err(NativeStylePortError::Busy); }
            // No open slot is released before its marker is consumed, so an
            // old marker cannot survive until this opaque identity wraps.
            let id = state.next_id.wrapping_add(1);
            state.next_id = id;
            let (done, receiver) = oneshot::channel();
            state.work = Work::Queued(Pending { id, tokens, done });
            Ok((id, receiver))
        })();
        let (id, receiver) = match registration {
            Ok(registered) => registered,
            Err(error) => return Box::pin(async move { Err(error) }),
        };
        // Retirement may already have removed the payload. The sole queued
        // marker is still harmless, and no new request can enter a retired port.
        if self.tx.send(HostRequest::Style(StyleDispatch { id, inner: self.inner.clone() })).is_err() {
            self.inner.unavailable();
        }
        Box::pin(async move {
            receiver.await.unwrap_or(Err(NativeStylePortError::Unavailable))
        })
    }

    /// Fences admission NOW, including when this future is never polled. Queued
    /// work is cancelled immediately; an already claimed GTK call must finish.
    /// This retires dispatch, not the widgets and not an already applied style.
    pub fn retire(&self) -> BoxFuture<'static, StyleResult> {
        let mut retired = self.inner.retired.subscribe();
        self.begin_retire();
        let inner = self.inner.clone();
        Box::pin(async move {
            loop {
                if *retired.borrow_and_update() {
                    return inner.lock().terminal.clone().unwrap_or(Err(NativeStylePortError::Unavailable));
                }
                if retired.changed().await.is_err() { return Err(NativeStylePortError::Unavailable); }
            }
        })
    }

    pub(crate) fn begin_retire(&self) { self.inner.retire(); }
    pub(crate) fn host_gone(&self) { self.inner.unavailable(); }
}

pub(crate) struct StyleDispatch {
    id: u64,
    inner: Arc<Inner>,
}

impl StyleDispatch {
    fn claim(self) -> Option<Application> {
        let pending = {
            let mut state = self.inner.lock();
            if state.closed { return None; }
            match std::mem::replace(&mut state.work, Work::Idle) {
                Work::Queued(pending) if pending.id == self.id => {
                    // Retain admission until this marker is consumed, even if
                    // the response future was abandoned before GTK got here.
                    if pending.done.is_closed() { return None; }
                    state.work = Work::Applying(self.id);
                    pending
                }
                work => { state.work = work; return None; }
            }
        };
        Some(Application { inner: self.inner, pending: Some(pending) })
    }

    pub(crate) fn execute(self, adapter: &mut LinuxRendererAdapter) {
        if let Some(application) = self.claim() {
            let result = adapter.set_resolved_tokens(application.pending.as_ref().unwrap().tokens.as_ref())
                .map_err(NativeStylePortError::ApplyFailed);
            application.finish(result);
        }
    }
}

/// The GTK-local execution lease is also the unwind/acknowledgment-loss guard.
/// No state lock spans GTK or the response wakeup.
struct Application {
    inner: Arc<Inner>,
    pending: Option<Pending>,
}

impl Application {
    fn finish(mut self, result: StyleResult) {
        let pending = self.pending.take().unwrap();
        let terminal = {
            let mut state = self.inner.lock();
            if matches!(state.work, Work::Applying(id) if id == pending.id) {
                state.work = Work::Idle;
            }
            if state.closed && state.terminal.is_none() { state.terminal = Some(Ok(())); }
            state.terminal.is_some()
        };
        // Admission is idle BEFORE waking a caller that immediately submits the
        // next serial update. A dropped caller has no remaining acknowledgment.
        let _ = pending.done.send(result);
        if terminal { self.inner.retired.send_replace(true); }
    }
}

impl Drop for Application {
    fn drop(&mut self) {
        if let Some(pending) = self.pending.take() {
            self.inner.unavailable();
            let _ = pending.done.send(Err(NativeStylePortError::Unavailable));
        }
    }
}

fn result_json(result: StyleResult) -> String {
    match result {
        Ok(()) => serde_json::json!({"ok": true}),
        Err(error) => serde_json::json!({"ok": false, "code": error.code(), "message": error.message()}),
    }.to_string()
}

/// Install a separate host control. Functions are captured by this object,
/// never routed through mutable per-process global native-function names.
pub fn install_native_style_control(ctx: &rquickjs::Ctx, control: NativeStyleControl, name: &str) -> rquickjs::Result<()> {
    install_native_style_with_receipts(ctx, control, name, None)
}

/// The optional host query authenticates this control's own native setter
/// refusals. It adds no operation to the guest style control.
pub fn install_native_style_with_receipts(ctx: &rquickjs::Ctx, control: NativeStyleControl, name: &str,
    refusal_query: Option<&str>) -> rquickjs::Result<()> {
    use rquickjs::{prelude::Async, Function, Object};
    let requests = control.clone();
    let set = Function::new(ctx.clone(), Async(move |withdraw: bool, json: String| {
        let pending = requests.set_resolved_tokens_json(withdraw, json);
        async move { result_json(pending.await) }
    }))?;
    let retire = Function::new(ctx.clone(), Async(move || {
        let pending = control.retire();
        async move { result_json(pending.await) }
    }))?;
    let factory: Function = ctx.eval(r#"(setNative, retireNative) => {
      const stringify = JSON.stringify;
      const parse = JSON.parse;
      const isArray = Array.isArray;
      const refused = new WeakSet();
      function failure(code, message) {
        const error = new Error(message);
        error.name = 'NativeStylePortError';
        error.code = code;
        return error;
      }
      function observed(promise) { promise.catch(() => {}); return promise; }
      function decode(json, setter) {
        const result = parse(json);
        if (!result.ok) {
          const error = failure(result.code, result.message);
          if (setter && result.code === 'closed') refused.add(error);
          throw error;
        }
      }
      function invalid() {
        return observed(Promise.reject(failure('invalid-input', 'Invalid native style input.')));
      }
      let retirement = null;
      const control = Object.freeze({
        setResolvedTokens(value) {
          const withdraw = value === null;
          if (!withdraw && !isArray(value)) return invalid();
          let json;
          try { json = stringify(value); } catch (_) { return invalid(); }
          if (typeof json !== 'string') return invalid();
          return observed(setNative(withdraw, json).then(json => decode(json, true)));
        },
        retire() {
          if (retirement === null) retirement = observed(retireNative().then(json => decode(json, false)));
          return retirement;
        },
      });
      return {control, refusedByRetirement: error => refused.has(error)};
    }"#)?;
    let binding: Object = factory.call((set, retire))?;
    ctx.globals().set(name, binding.get::<_, Object>("control")?)?;
    if let Some(query) = refusal_query {
        ctx.globals().set(query, binding.get::<_, Function>("refusedByRetirement")?)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::poll;
    use std::task::Poll;

    fn setup() -> (NativeStyleControl, mpsc::Receiver<HostRequest>) {
        let (tx, rx) = mpsc::channel();
        (NativeStyleControl::new(tx), rx)
    }

    fn dispatch(rx: &mpsc::Receiver<HostRequest>) -> StyleDispatch {
        match rx.try_recv().unwrap() {
            HostRequest::Style(dispatch) => dispatch,
            _ => panic!("expected scalar style request"),
        }
    }

    #[tokio::test]
    async fn claimed_work_delays_retirement_and_keeps_its_actual_result() {
        let (control, rx) = setup();
        let operation = control.set_resolved_tokens_json(false, "[]".into());
        let application = dispatch(&rx).claim().unwrap();
        let mut first = control.retire();
        let mut second = control.retire();
        assert!(matches!(poll!(first.as_mut()), Poll::Pending));
        assert!(matches!(poll!(second.as_mut()), Poll::Pending));
        assert_eq!(control.set_resolved_tokens_json(true, "null".into()).await, Err(NativeStylePortError::Closed));
        let failure = NativeStylePortError::ApplyFailed("GTK rejected the input".into());
        application.finish(Err(failure.clone()));
        assert_eq!(operation.await, Err(failure));
        assert_eq!(first.await, Ok(()));
        assert_eq!(second.await, Ok(()));
    }

    #[tokio::test]
    async fn queued_cancellation_is_immediate_and_cannot_be_claimed() {
        for withdraw in [false, true] {
            let (control, rx) = setup();
            let operation = control.set_resolved_tokens_json(withdraw, if withdraw { "null" } else { "[]" }.into());
            assert_eq!(control.retire().await, Ok(()));
            assert_eq!(operation.await, Err(NativeStylePortError::Closed));
            assert!(dispatch(&rx).claim().is_none());
            assert_eq!(control.retire().await, Ok(()));
        }
    }

    #[tokio::test]
    async fn dropped_wait_retains_capacity_until_queue_consumption() {
        let (control, rx) = setup();
        let first = control.set_resolved_tokens_json(false, "[]".into());
        drop(first);
        assert_eq!(control.set_resolved_tokens_json(false, "[]".into()).await, Err(NativeStylePortError::Busy));
        assert!(dispatch(&rx).claim().is_none());
        let next = control.set_resolved_tokens_json(false, "[]".into());
        dispatch(&rx).claim().unwrap().finish(Ok(()));
        assert_eq!(next.await, Ok(()));
    }

    #[tokio::test]
    async fn host_and_execution_loss_are_explicit_and_terminal() {
        let (control, rx) = setup();
        let operation = control.set_resolved_tokens_json(false, "[]".into());
        let application = dispatch(&rx).claim().unwrap();
        let retirement = control.retire();
        drop(application); // lost acknowledgment/unwinding during a claimed call
        assert_eq!(operation.await, Err(NativeStylePortError::Unavailable));
        assert_eq!(retirement.await, Err(NativeStylePortError::Unavailable));
        let (control, rx) = setup();
        drop(rx);
        assert_eq!(control.set_resolved_tokens_json(false, "[]".into()).await, Err(NativeStylePortError::Unavailable));
        assert_eq!(control.retire().await, Err(NativeStylePortError::Unavailable));
    }

    #[tokio::test]
    async fn invalid_envelopes_never_enqueue_or_become_withdrawal() {
        let (control, rx) = setup();
        for (withdraw, json) in [(false, "null".into()), (true, "[]".into()),
            (false, "{}".into()), (false, "broken".into()), (false, " ".repeat(MAX_STYLE_BYTES + 1))] {
            assert_eq!(control.set_resolved_tokens_json(withdraw, json).await, Err(NativeStylePortError::InvalidInput));
        }
        assert!(rx.try_recv().is_err());
    }
}
