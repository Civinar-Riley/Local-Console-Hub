//! Bounded, ordered terminal input with one writer and a receipt per request.
//! Queue insertion never waits for the console to read. A receipt succeeds only
//! after all bytes were written; a failed/closed writer rejects pending input.

use std::collections::VecDeque;
use std::future::Future;
use std::io::{self, Write};
use std::pin::Pin;
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread::JoinHandle;

use super::{lock, PtyError};

const MAX_INPUT_BYTES: usize = 1024 * 1024;
const MAX_INPUT_REQUESTS: usize = 256;
const WRITE_CHUNK_BYTES: usize = 4096;

#[derive(Debug)]
struct Receipt {
    result: Mutex<(Option<io::Result<()>>, Option<Waker>, bool)>,
    ready: Condvar,
}

impl Receipt {
    fn complete(&self, result: io::Result<()>) {
        let waker = {
            let mut state = lock(&self.result);
            if state.2 {
                return;
            }
            state.2 = true;
            state.0 = Some(result);
            state.1.take()
        };
        self.ready.notify_all();
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

/// Completion of one input request. Merely entering the queue is not success.
#[derive(Debug)]
pub struct PendingInput(Arc<Receipt>);

impl PendingInput {
    #[cfg(test)]
    pub(crate) fn controlled_for_test() -> (Self, impl FnOnce(io::Result<()>)) {
        let receipt = Arc::new(Receipt {
            result: Mutex::new((None, None, false)),
            ready: Condvar::new(),
        });
        let pending = Self(Arc::clone(&receipt));
        (pending, move |result| receipt.complete(result))
    }

    pub fn wait(self) -> Result<(), PtyError> {
        let mut state = lock(&self.0.result);
        loop {
            if let Some(result) = state.0.take() {
                return result.map_err(|source| PtyError::Write { source });
            }
            state = self
                .0
                .ready
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

impl Future for PendingInput {
    type Output = Result<(), PtyError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut state = lock(&self.0.result);
        if let Some(result) = state.0.take() {
            Poll::Ready(result.map_err(|source| PtyError::Write { source }))
        } else {
            state.1 = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

#[derive(Debug)]
struct Request {
    bytes: Vec<u8>,
    receipt: Arc<Receipt>,
}

#[derive(Debug, Clone)]
struct Failure {
    kind: io::ErrorKind,
    message: String,
}

impl Failure {
    fn closed() -> Self {
        Self {
            kind: io::ErrorKind::BrokenPipe,
            message: "the terminal input is closed".to_owned(),
        }
    }

    fn error(&self) -> io::Error {
        io::Error::new(self.kind, self.message.clone())
    }
}

#[derive(Debug, Default)]
struct Queue {
    requests: VecDeque<Request>,
    // Includes the in-flight request until its write finishes.
    bytes: usize,
    count: usize,
    failure: Option<Failure>,
    active: Option<Arc<Receipt>>,
}

#[derive(Debug, Default)]
struct Shared {
    queue: Mutex<Queue>,
    available: Condvar,
}

impl Shared {
    fn fail(&self, failure: Failure) {
        let pending = {
            let mut queue = lock(&self.queue);
            queue.failure.get_or_insert(failure);
            let failure = queue.failure.as_ref().unwrap().clone();
            let requests = queue.requests.drain(..).collect::<Vec<_>>();
            for request in &requests {
                queue.bytes -= request.bytes.len();
                queue.count -= 1;
            }
            (requests, failure, queue.active.clone())
        };
        self.available.notify_all();
        if let Some(active) = pending.2 {
            active.complete(Err(pending.1.error()));
        }
        for request in pending.0 {
            request.receipt.complete(Err(pending.1.error()));
        }
    }
}

#[derive(Debug)]
pub(super) struct InputWriter {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl InputWriter {
    pub(super) fn spawn(writer: impl Write + Send + 'static, pid: u32) -> io::Result<Self> {
        let shared = Arc::new(Shared::default());
        let worker_shared = Arc::clone(&shared);
        let worker = std::thread::Builder::new()
            .name(format!("lch-pty-write-{pid}"))
            .spawn(move || {
                // A panic must settle the active and queued receipts too.
                let panic_shared = Arc::clone(&worker_shared);
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    write_forever(writer, worker_shared);
                }));
                if result.is_err() {
                    panic_shared.fail(Failure {
                        kind: io::ErrorKind::BrokenPipe,
                        message: "the terminal input writer panicked".to_owned(),
                    });
                }
            })?;
        Ok(Self {
            shared,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub(super) fn enqueue(&self, bytes: &[u8]) -> io::Result<PendingInput> {
        let mut queue = lock(&self.shared.queue);
        if let Some(failure) = &queue.failure {
            return Err(failure.error());
        }
        if bytes.len() > MAX_INPUT_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal input exceeds the 1 MiB limit; paste smaller pieces",
            ));
        }
        if queue.count >= MAX_INPUT_REQUESTS || bytes.len() > MAX_INPUT_BYTES - queue.bytes {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "the terminal input queue is full; wait for the program to read before typing again",
            ));
        }
        let receipt = Arc::new(Receipt {
            result: Mutex::new((None, None, false)),
            ready: Condvar::new(),
        });
        queue.requests.push_back(Request {
            bytes: bytes.to_vec(),
            receipt: Arc::clone(&receipt),
        });
        queue.bytes += bytes.len();
        queue.count += 1;
        self.shared.available.notify_one();
        Ok(PendingInput(receipt))
    }

    /// Stop accepting bytes, fail queued requests and cancel the active Win32
    /// write. Retrying cancellation covers the interval between the worker's
    /// closed check and WriteFile; no lock needed by the worker is held here.
    pub(super) fn close(&self) -> io::Result<()> {
        self.shared.fail(Failure::closed());
        let mut worker = lock(&self.worker);
        if let Some(thread) = worker.as_ref() {
            #[cfg(windows)]
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            #[cfg(windows)]
            while !thread.is_finished() {
                if std::time::Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "the terminal input writer did not finish after cancellation",
                    ));
                }
                use std::os::windows::io::AsRawHandle;
                use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
                use windows_sys::Win32::System::IO::CancelSynchronousIo;
                if unsafe { CancelSynchronousIo(thread.as_raw_handle() as _) } == 0 {
                    let error = io::Error::last_os_error();
                    if error.raw_os_error() != Some(ERROR_NOT_FOUND as i32) {
                        return Err(error);
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            #[cfg(not(windows))]
            let _ = thread;
        }
        if let Some(thread) = worker.take() {
            thread
                .join()
                .map_err(|_| io::Error::other("the terminal input writer panicked"))?;
        }
        Ok(())
    }
}

impl Drop for InputWriter {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

struct ActiveReceipt {
    receipt: Arc<Receipt>,
    completed: bool,
}

impl ActiveReceipt {
    fn complete(mut self, result: io::Result<()>) {
        self.completed = true;
        self.receipt.complete(result);
    }
}

impl Drop for ActiveReceipt {
    fn drop(&mut self) {
        if !self.completed {
            self.receipt.complete(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "the terminal input writer stopped before completing the write",
            )));
        }
    }
}

fn write_forever(mut writer: impl Write, shared: Arc<Shared>) {
    loop {
        let request = {
            let mut queue = lock(&shared.queue);
            while queue.requests.is_empty() && queue.failure.is_none() {
                queue = shared
                    .available
                    .wait(queue)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            if queue.failure.is_some() {
                return;
            }
            let request = queue.requests.pop_front().unwrap();
            queue.active = Some(Arc::clone(&request.receipt));
            request
        };
        let receipt = ActiveReceipt {
            receipt: Arc::clone(&request.receipt),
            completed: false,
        };
        let result = (|| {
            let mut remaining = request.bytes.as_slice();
            while !remaining.is_empty() {
                if let Some(failure) = &lock(&shared.queue).failure {
                    return Err(failure.error());
                }
                let count = remaining.len().min(WRITE_CHUNK_BYTES);
                // Do not use write_all here: its Interrupted retry can start
                // another blocking write after close cancelled the last one.
                match writer.write(&remaining[..count]) {
                    Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                    Ok(written) => remaining = &remaining[written..],
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }
            Ok(())
        })();
        {
            let mut queue = lock(&shared.queue);
            queue.bytes -= request.bytes.len();
            queue.count -= 1;
            queue.active = None;
        }
        if let Err(error) = &result {
            shared.fail(Failure {
                kind: error.kind(),
                message: error.to_string(),
            });
        }
        receipt.complete(result);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::task::Wake;
    use std::time::Duration;

    type WrittenBytes = Arc<Mutex<Vec<u8>>>;

    struct GateWriter {
        entered: Sender<()>,
        release: Receiver<()>,
        written: WrittenBytes,
        fail: bool,
        panic: bool,
    }

    impl Write for GateWriter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.entered.send(()).unwrap();
            self.release.recv().unwrap();
            assert!(!self.panic, "injected input writer panic");
            if self.fail {
                return Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "injected write failure",
                ));
            }
            lock(&self.written).extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn gated(fail: bool, panic: bool) -> (InputWriter, Receiver<()>, Sender<()>, WrittenBytes) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let written = Arc::new(Mutex::new(Vec::new()));
        let writer = GateWriter {
            entered: entered_tx,
            release: release_rx,
            written: Arc::clone(&written),
            fail,
            panic,
        };
        (
            InputWriter::spawn(writer, 0).unwrap(),
            entered_rx,
            release_tx,
            written,
        )
    }

    #[test]
    fn queued_input_is_nonblocking_ordered_and_receipts_wait_for_delivery() {
        let (writer, entered, release, written) = gated(false, false);
        let first = writer.enqueue(b"first").unwrap();
        entered.recv_timeout(Duration::from_secs(2)).unwrap();
        let second = writer.enqueue(b"second").unwrap();
        assert!(lock(&first.0.result).0.is_none(), "queued is not delivered");
        assert!(lock(&second.0.result).0.is_none());
        release.send(()).unwrap();
        first.wait().unwrap();
        entered.recv_timeout(Duration::from_secs(2)).unwrap();
        release.send(()).unwrap();
        second.wait().unwrap();
        assert_eq!(&*lock(&written), b"firstsecond");
        writer.close().unwrap();
    }

    #[test]
    fn pending_input_bounds_include_the_active_write_and_reject_whole_requests() {
        let (writer, entered, release, _) = gated(false, false);
        let first = writer.enqueue(&vec![b'x'; MAX_INPUT_BYTES]).unwrap();
        entered.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(
            writer.enqueue(b"y").unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert_eq!(
            writer
                .enqueue(&vec![0; MAX_INPUT_BYTES + 1])
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput,
        );
        // Mark closed before releasing the test writer; it must not start the
        // next 4 KiB chunk, and close must not wait for the full paste.
        writer.shared.fail(Failure::closed());
        release.send(()).unwrap();
        assert!(first.wait().is_err());
        writer.close().unwrap();
    }

    #[test]
    fn pending_input_count_is_bounded_even_for_empty_requests() {
        let (writer, entered, release, _) = gated(false, false);
        let active = writer.enqueue(b"x").unwrap();
        entered.recv_timeout(Duration::from_secs(2)).unwrap();
        let mut pending = Vec::new();
        for _ in 1..MAX_INPUT_REQUESTS {
            pending.push(writer.enqueue(b"").unwrap());
        }
        assert_eq!(
            writer.enqueue(b"").unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        writer.shared.fail(Failure::closed());
        for receipt in pending {
            assert!(receipt.wait().is_err());
        }
        release.send(()).unwrap();
        let _ = active.wait();
        writer.close().unwrap();
        writer.close().unwrap();
        assert_eq!(
            writer.enqueue(b"later").unwrap_err().kind(),
            io::ErrorKind::BrokenPipe
        );
    }

    #[test]
    fn write_failures_and_panics_settle_active_and_queued_receipts() {
        for panic in [false, true] {
            let (writer, entered, release, _) = gated(true, panic);
            let first = writer.enqueue(b"first").unwrap();
            entered.recv_timeout(Duration::from_secs(2)).unwrap();
            let second = writer.enqueue(b"second").unwrap();
            release.send(()).unwrap();
            assert!(first.wait().is_err());
            assert!(second.wait().is_err());
            assert_eq!(
                writer.enqueue(b"third").unwrap_err().kind(),
                io::ErrorKind::BrokenPipe
            );
            writer.close().unwrap();
        }
    }

    struct Notify(Sender<()>);

    impl Wake for Notify {
        fn wake(self: Arc<Self>) {
            let _ = self.0.send(());
        }
    }

    #[test]
    fn async_receipt_wakes_only_when_the_write_completes() {
        let (writer, entered, release, _) = gated(false, false);
        let mut pending = writer.enqueue(b"hello").unwrap();
        entered.recv_timeout(Duration::from_secs(2)).unwrap();
        let (notify_tx, notify_rx) = mpsc::channel();
        let waker = Waker::from(Arc::new(Notify(notify_tx)));
        let mut cx = Context::from_waker(&waker);
        assert!(Pin::new(&mut pending).poll(&mut cx).is_pending());
        release.send(()).unwrap();
        notify_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(
            Pin::new(&mut pending).poll(&mut cx),
            Poll::Ready(Ok(()))
        ));
        writer.close().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn close_cancels_a_blocked_windows_pipe_write_and_fails_queued_input() {
        use std::fs::File;
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        use windows_sys::Win32::System::Pipes::CreatePipe;
        use windows_sys::Win32::System::Threading::GetThreadIOPendingFlag;

        let mut read = std::ptr::null_mut();
        let mut write = std::ptr::null_mut();
        assert_ne!(
            unsafe { CreatePipe(&mut read, &mut write, std::ptr::null(), 4096) },
            0
        );
        // Keep the read end alive without consuming any bytes. Cancellation
        // must work without terminating a child or breaking its pipe first.
        let _unread = unsafe { File::from_raw_handle(read as _) };
        let writer = InputWriter::spawn(unsafe { File::from_raw_handle(write as _) }, 0).unwrap();
        let active = writer.enqueue(&vec![b'x'; MAX_INPUT_BYTES / 2]).unwrap();
        let queued = writer.enqueue(b"queued").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            let mut pending_io = 0;
            let worker = lock(&writer.worker);
            assert_ne!(
                unsafe {
                    GetThreadIOPendingFlag(
                        worker.as_ref().unwrap().as_raw_handle() as _,
                        &mut pending_io,
                    )
                },
                0
            );
            drop(worker);
            if pending_io != 0 {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the writer blocks in pipe I/O"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(lock(&active.0.result).0.is_none());
        let (closed_tx, closed_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let closed = writer.close();
            let _ = closed_tx.send(closed);
        });
        closed_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("close cancels blocked input")
            .unwrap();
        assert!(active.wait().is_err());
        assert!(queued.wait().is_err());
    }
}
