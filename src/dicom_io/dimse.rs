//! Native DICOM Upper Layer / DIMSE service class user (SCU) operations: C-ECHO, C-STORE,
//! C-FIND, and C-MOVE. Ports the same request/response shapes as the dcmtk CLIs
//! (`echoscu`/`dcmsend`/`findscu`/`movescu`) this replaces, but as library calls that return
//! structured results instead of printing/exiting - callers decide what counts as a failure.
//!
//! `dcmnorm-dimse` (the DICOM Upper Layer/association crate used here) is purely transport-layer: it
//! knows about PDUs and presentation-context negotiation, nothing about DIMSE command semantics.
//! Every operation below hand-builds its own command dataset via
//! `InMemDicomObject::command_from_element_iter` + `dcmnorm_dictionary::tags`, the same way
//! dcmtk/dicom-rs's example CLIs do - there is no higher-level DIMSE helper anywhere in this
//! dependency stack, including for C-MOVE (which has no reference implementation to port from;
//! its command dataset and response loop are built directly from PS3.7).
//!
//! `dcmnorm-dimse` 0.9.1's `ClientAssociation` does not release on `Drop` (older versions did) - every
//! function here explicitly releases once it has a terminal result (via `release_and_log` - see
//! its doc comment for why a failed release is only ever logged, never turned into an `Err`, and
//! can't fall back to `.abort()` the way every other fallible step does) and aborts on error paths
//! otherwise.

use std::collections::HashMap;
use std::error::Error as StdError;
use std::fmt;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry};
use dcmnorm_core::{dicom_value, DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids, StandardDataDictionary};
use dcmnorm_dimse::{
    association::{client::ClientAssociationOptions, Error as AssociationError},
    pdu::{
        ExtendedNegotiation, PDataValue, PDataValueType, Pdu, PresentationContextNegotiated,
        RoleSelection,
    },
    ClientAssociation, Incoming,
};
use dcmnorm_encoding::{TransferSyntax, TransferSyntaxIndex};
use dcmnorm_object::{FileMetaTable, InMemDicomObject, OpenFileOptions, ReadPreamble};
use dcmnorm_transcode::TransferSyntaxRegistry;

use super::find_keys::FindNegotiation;
use super::io::{
    can_encode_transfer_syntax, encodes_without_loss, is_mpeg_transfer_syntax, read_dicom_file,
    transcode_dcmnorm_object_owned,
};
use super::json::write_dataset_as_dicom_json_with_options;
use super::mpeg::{too_long_before_decoding, VideoFrameClaim};
use super::streaming_transcode::prepare_streaming_dataset_for_dimse;
use super::types::{
    DicomJsonError, DicomJsonFormat, DicomJsonKeyStyle, DicomJsonWriteOptions, ReadError,
    TranscodeError, WriteError,
};

/// Which DICOM UL teardown verb an external `cancel` request is asking for - see
/// [`CancelSignal`]. `Release` sends a real A-RELEASE-RQ and waits (briefly) for the peer's
/// A-RELEASE-RP, matching a normal successful terminal response's own teardown path. `Abort`
/// sends A-ABORT and returns immediately without waiting on the peer at all - faster and more
/// certain when the caller needs to be assured the association is over as soon as possible.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelMode {
    Release,
    Abort,
}

/// A shared flag an external caller uses to ask an in-progress SCU call to stop waiting and
/// tear down its association - checked once per `poll_bounded` tick (see its doc comment).
/// Replaces a plain `AtomicBool` so a caller can ask for either DICOM UL teardown verb
/// ([`CancelMode`]), not just "cancel".
pub struct CancelSignal(AtomicU8);

impl CancelSignal {
    pub fn new() -> Arc<Self> {
        Arc::new(Self(AtomicU8::new(0)))
    }

    pub fn request(&self, mode: CancelMode) {
        let value = match mode {
            CancelMode::Release => 1,
            CancelMode::Abort => 2,
        };
        self.0.store(value, Ordering::SeqCst);
    }

    pub fn requested(&self) -> Option<CancelMode> {
        match self.0.load(Ordering::SeqCst) {
            1 => Some(CancelMode::Release),
            2 => Some(CancelMode::Abort),
            _ => None,
        }
    }
}

#[derive(Debug)]
pub enum DimseError {
    Association(AssociationError),
    Read(ReadError),
    Write(WriteError),
    Transcode(TranscodeError),
    Json(DicomJsonError),
    Io(std::io::Error),
    UnknownTransferSyntax(String),
    NoAcceptedPresentationContext,
    NoAcceptablePresentationContext {
        sop_class_uid: String,
        transfer_syntax_uid: String,
    },
    NoFilesToSend,
    InvalidQueryKey(String),
    /// A query value that is not one of its attribute's VR, such as text for `Rows`; says which.
    InvalidQueryValue(String),
    /// A `move_scu` retrieve's level/UID options don't form a valid C-MOVE Identifier (an unknown
    /// `QueryRetrieveLevel`, a SERIES/IMAGE retrieve without its `SeriesInstanceUID`, an IMAGE
    /// retrieve without any `SOPInstanceUID`, or a UID that isn't one) - rejected before any
    /// association is opened.
    InvalidMoveIdentifier(String),
    /// Something the peer sent didn't have the shape a well-behaved SCP response should have
    /// (missing Status, malformed PDU sequence, etc.) - not one of the specific, expected error
    /// paths above.
    Protocol(String),
    /// The operation's absolute wall-clock ceiling (`*ScuOptions::timeout`) elapsed before it
    /// reached a terminal state. Distinct from `Io`'s per-read timeout: this fires even if
    /// individual reads keep succeeding - e.g. a peer sending periodic pending-status responses
    /// without ever making real progress - since it's checked against a fixed deadline computed
    /// once at the start of the call, not reset by activity. See `poll_bounded`.
    AbsoluteTimeout,
    /// A `move_scu` retrieve's own `stale_data_path` hasn't had a file created/modified within
    /// `stale_data_timeout`, even though the association with the source is still nominally
    /// alive (e.g. it keeps sending pending C-MOVE-RSPs) - a faster, more specific signal than
    /// `AbsoluteTimeout` for a retrieve that's stopped actually writing data to our own storage.
    StaleDataConnection {
        path: PathBuf,
    },
    /// An external caller (`*ScuOptions::cancel`) asked this operation to stop waiting - not
    /// a peer/protocol failure. `move_scu` catches this itself and turns it into a successful,
    /// `cancelled: true` result rather than letting it propagate as an error to its caller (see
    /// `poll_bounded` and `move_scu`); `echo_scu`/`store_scu`/`find_scu` have no equivalent
    /// "we already know the outcome" case, so it propagates as a plain error for them.
    Cancelled(CancelMode),
}

impl fmt::Display for DimseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Association(error) => write!(formatter, "DICOM association error: {error}"),
            Self::Read(error) => write!(formatter, "failed to read DICOM data: {error}"),
            Self::Write(error) => write!(formatter, "failed to write DICOM data: {error}"),
            Self::Transcode(error) => write!(formatter, "failed to transcode DICOM data: {error}"),
            Self::Json(error) => write!(formatter, "failed to build DICOM JSON: {error}"),
            Self::Io(error) => write!(formatter, "I/O error: {error}"),
            Self::UnknownTransferSyntax(uid) => write!(formatter, "unknown transfer syntax: {uid}"),
            Self::NoAcceptedPresentationContext => {
                write!(formatter, "peer did not accept any proposed presentation context")
            }
            Self::NoAcceptablePresentationContext { sop_class_uid, transfer_syntax_uid } => write!(
                formatter,
                "no accepted presentation context for SOP class {sop_class_uid} with transfer syntax {transfer_syntax_uid}"
            ),
            Self::NoFilesToSend => write!(formatter, "no valid DICOM files to send"),
            Self::InvalidQueryKey(key) => write!(formatter, "invalid query key '{key}'"),
            Self::InvalidQueryValue(message) => write!(formatter, "invalid query value for {message}"),
            Self::InvalidMoveIdentifier(message) => write!(formatter, "invalid C-MOVE identifier: {message}"),
            Self::Protocol(message) => write!(formatter, "DIMSE protocol error: {message}"),
            Self::AbsoluteTimeout => write!(formatter, "operation exceeded its absolute timeout"),
            Self::StaleDataConnection { path } => write!(
                formatter,
                "no new data written under {} within the configured staleness window; treating the connection as stale",
                path.display()
            ),
            Self::Cancelled(CancelMode::Release) => {
                write!(formatter, "operation was cancelled by the caller (graceful release)")
            }
            Self::Cancelled(CancelMode::Abort) => {
                write!(formatter, "operation was cancelled by the caller (hard abort)")
            }
        }
    }
}

impl StdError for DimseError {
    fn source(&self) -> Option<&(dyn StdError + 'static)> {
        match self {
            Self::Association(error) => Some(error),
            Self::Read(error) => Some(error),
            Self::Write(error) => Some(error),
            Self::Transcode(error) => Some(error),
            Self::Json(error) => Some(error),
            Self::Io(error) => Some(error),
            Self::UnknownTransferSyntax(_)
            | Self::NoAcceptedPresentationContext
            | Self::NoAcceptablePresentationContext { .. }
            | Self::NoFilesToSend
            | Self::InvalidQueryKey(_)
            | Self::InvalidQueryValue(_)
            | Self::InvalidMoveIdentifier(_)
            | Self::Protocol(_)
            | Self::AbsoluteTimeout
            | Self::StaleDataConnection { .. }
            | Self::Cancelled(_) => None,
        }
    }
}

impl From<AssociationError> for DimseError {
    fn from(value: AssociationError) -> Self {
        Self::Association(value)
    }
}

impl From<ReadError> for DimseError {
    fn from(value: ReadError) -> Self {
        Self::Read(value)
    }
}

impl From<WriteError> for DimseError {
    fn from(value: WriteError) -> Self {
        Self::Write(value)
    }
}

impl From<TranscodeError> for DimseError {
    fn from(value: TranscodeError) -> Self {
        Self::Transcode(value)
    }
}

impl From<DicomJsonError> for DimseError {
    fn from(value: DicomJsonError) -> Self {
        Self::Json(value)
    }
}

impl From<std::io::Error> for DimseError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

/// Optional sink for DIMSE debug detail - association negotiation, each command sent/received,
/// and the eventual release/abort - that every `*_scu` function below reports through if its
/// Options carry one via `on_log`. A trait (rather than a plain `Fn(String)`) so the napi
/// binding can implement it once over a `ThreadsafeFunction`, matching how `ScpHandlers` bridges
/// its own callbacks across that same boundary.
pub trait DimseLogger: Send + Sync {
    fn log(&self, message: String);
}

/// Calls `logger.log(message())` if a logger is present - `message` is only built when
/// something is actually listening, so this costs nothing when no logger was supplied.
///
/// `pub(super)` (rather than private) so `scp.rs` - the SCP/server-side counterpart of this
/// module's SCU functions - can report the same association/presentation-context/per-message/
/// release detail through its own `ScpOptions::on_log`.
pub(super) fn log_event(logger: Option<&dyn DimseLogger>, message: impl FnOnce() -> String) {
    if let Some(logger) = logger {
        logger.log(message());
    }
}

pub(super) fn transfer_syntax(uid: &str) -> Result<&'static TransferSyntax, DimseError> {
    TransferSyntaxRegistry
        .get(uid)
        .ok_or_else(|| DimseError::UnknownTransferSyntax(uid.to_owned()))
}

pub(super) fn implicit_vr_le() -> &'static TransferSyntax {
    transfer_syntax(uids::IMPLICIT_VR_LITTLE_ENDIAN)
        .expect("Implicit VR Little Endian is always registered")
}

fn default_transfer_syntaxes() -> Vec<String> {
    vec![
        uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned(),
        uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned(),
    ]
}

/// Establishes an association proposing the given (abstract syntax, transfer syntaxes) pairs,
/// each as its own presentation context - mirrors how `store_scu` needs one context per (SOP
/// class, transfer syntax) pair it might send, while `echo_scu`/`find_scu`/`move_scu` each pass
/// a single pair.
fn establish(
    destination: &str,
    calling_ae_title: &str,
    called_ae_title: Option<&str>,
    max_pdu_length: u32,
    presentation_contexts: &[(String, Vec<String>)],
    timeout: Option<Duration>,
    logger: Option<&dyn DimseLogger>,
) -> Result<ClientAssociation<TcpStream>, DimseError> {
    establish_with_role(
        destination,
        calling_ae_title,
        called_ae_title,
        max_pdu_length,
        presentation_contexts,
        None,
        None,
        timeout,
        logger,
    )
}

/// [`establish`], also proposing the role this side takes for a SOP class (PS3.7 D.3.3.4).
#[allow(clippy::too_many_arguments)]
fn establish_with_role(
    destination: &str,
    calling_ae_title: &str,
    called_ae_title: Option<&str>,
    max_pdu_length: u32,
    presentation_contexts: &[(String, Vec<String>)],
    role: Option<RoleSelection>,
    extended_negotiation: Option<ExtendedNegotiation>,
    timeout: Option<Duration>,
    logger: Option<&dyn DimseLogger>,
) -> Result<ClientAssociation<TcpStream>, DimseError> {
    log_event(logger, || {
        format!(
            "opening association to {destination} (calling AE {calling_ae_title:?}, called AE {:?}, max PDU {max_pdu_length}, {} presentation context(s) proposed)",
            called_ae_title.unwrap_or("<none>"),
            presentation_contexts.len()
        )
    });

    let mut options = ClientAssociationOptions::new()
        .calling_ae_title(calling_ae_title.to_owned())
        .max_pdu_length(max_pdu_length);

    for (abstract_syntax, transfer_syntaxes) in presentation_contexts {
        options =
            options.with_presentation_context(abstract_syntax.clone(), transfer_syntaxes.clone());
    }

    if let Some(role) = role {
        options = options.with_role_selection(role);
    }

    if let Some(proposal) = extended_negotiation {
        options = options.with_extended_negotiation(proposal);
    }

    if let Some(called_ae_title) = called_ae_title {
        options = options.called_ae_title(called_ae_title.to_owned());
    }

    if let Some(timeout) = timeout {
        options = options
            .read_timeout(timeout)
            .write_timeout(timeout)
            .connection_timeout(timeout);
    }

    match options.establish_with(destination) {
        Ok(assoc) => {
            log_event(logger, || {
                let negotiated = assoc
                    .presentation_contexts()
                    .iter()
                    .map(|pc| format!("#{} {} / {}", pc.id, pc.abstract_syntax, pc.transfer_syntax))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "association established; negotiated presentation context(s): [{negotiated}]"
                )
            });
            Ok(assoc)
        }
        Err(error) => {
            log_event(logger, || format!("association failed: {error}"));
            Err(error.into())
        }
    }
}

fn send_command(
    assoc: &mut ClientAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
) -> Result<(), DimseError> {
    let mut data = Vec::with_capacity(128);
    command.write_dataset_with_ts(&mut data, implicit_vr_le())?;
    assoc.send(&Pdu::PData {
        data: vec![PDataValue {
            presentation_context_id: pc_id,
            value_type: PDataValueType::Command,
            is_last: true,
            data,
        }],
    })?;
    Ok(())
}

/// Sends a Command followed by its Data Set (the Identifier for C-FIND/C-MOVE, or the instance
/// for C-STORE) as a single P-DATA-TF PDU - one `assoc.send()`, one write - whenever both fit
/// under the negotiated PDU size. Splitting them into two separate PDUs/writes (as this used to
/// do unconditionally for C-FIND/C-MOVE) leaves a gap between them that, since `dcmnorm-dimse`'s
/// TcpStream never sets TCP_NODELAY, Nagle's algorithm can stretch out unpredictably - at least
/// one real-world SCP encountered in production doesn't tolerate that gap and drops or garbles
/// the association. Falls back to two PDUs (fragmenting the data set via `send_pdata`) only when
/// combined they don't fit in one.
fn send_command_with_data(
    assoc: &mut ClientAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    data: Vec<u8>,
) -> Result<(), DimseError> {
    let mut command_data = Vec::with_capacity(128);
    command.write_dataset_with_ts(&mut command_data, implicit_vr_le())?;

    let combined_len = command_data.len() + data.len();
    if combined_len < assoc.acceptor_max_pdu_length().saturating_sub(100) as usize {
        assoc.send(&Pdu::PData {
            data: vec![
                PDataValue {
                    presentation_context_id: pc_id,
                    value_type: PDataValueType::Command,
                    is_last: true,
                    data: command_data,
                },
                PDataValue {
                    presentation_context_id: pc_id,
                    value_type: PDataValueType::Data,
                    is_last: true,
                    data,
                },
            ],
        })?;
    } else {
        assoc.send(&Pdu::PData {
            data: vec![PDataValue {
                presentation_context_id: pc_id,
                value_type: PDataValueType::Command,
                is_last: true,
                data: command_data,
            }],
        })?;
        let mut writer = assoc.send_pdata(pc_id);
        std::io::Write::write_all(&mut writer, &data)?;
        writer.finish()?;
    }
    Ok(())
}

/// The next response command. Message-level (dcmnorm-dimse's `message.rs`): PDU boundaries mean nothing, a peer may pack
/// a response, its data set and the next response into one PDU (dcm4che does), and a read timeout (a `poll_bounded` tick)
/// mid-PDU or mid-message keeps what was read for the retry.
fn receive_command(
    assoc: &mut ClientAssociation<TcpStream>,
) -> Result<InMemDicomObject, DimseError> {
    match assoc.receive_command()? {
        Incoming::Command { data, .. } => Ok(InMemDicomObject::read_dataset_with_ts(
            data.as_slice(),
            implicit_vr_le(),
        )?),
        Incoming::Pdu(other) => Err(DimseError::Protocol(format!(
            "unexpected response PDU: {other:?}"
        ))),
    }
}

/// The data set that follows the response command just received (see `receive_command`).
fn read_pdata_to_end(assoc: &mut ClientAssociation<TcpStream>) -> Result<Vec<u8>, DimseError> {
    Ok(assoc.receive_data_set()?)
}

/// Releases `assoc`, logging clearly if the release itself fails - unlike a bare
/// `assoc.release()?`, which this replaces at every call site and which failed *silently*: no log
/// line at all, just whatever generic error the top-level caller happened to surface, if any.
///
/// Deliberately does *not* return a `Result` - every call site calls this only after it already
/// has the operation's real outcome in hand (a validated terminal DIMSE response), and per PS3.7's
/// layering, the DIMSE operation is complete once that response is received; A-RELEASE is a
/// separate, purely transport-level teardown courtesy, not part of the operation's own success
/// criteria (this matches dcmtk: `movescu`'s reported exit status comes from the C-MOVE-RSP alone,
/// never from whether the later `ASC_releaseAssociation` succeeded). A caller that let a release
/// hiccup override an already-successful result would report the operation as failed - and for a
/// queue-backed caller like the move service, that means an unnecessary retry, re-driving a source
/// PACS through a whole retrieve it already completed. So this only ever logs; it can't fail the
/// call.
///
/// This also can't reuse the log+abort pattern every other fallible step in these SCU functions
/// uses, because `ClientAssociation::release`/`::abort` both take `self` by value - once
/// `release()` has consumed and failed on `assoc`, there is no association object left to call
/// `.abort()` on; that's a hard constraint of this dcmnorm-dimse version's API, not a choice made here.
/// `release()` sends A-RELEASE-RQ and then expects `Pdu::ReleaseRP` back; if the peer sends
/// anything else first (including a stray trailing `PData` - the same shape as the RamSoft "Failed
/// SOP Instance UID List sent as its own PDU" case `move_scu` already drains for, just now on a
/// success/terminal response instead of a failure one), `release()` returns `Err` without sending
/// an A-ABORT PDU. The underlying TCP socket still gets closed (via `TcpStream`'s own `Drop`, once
/// the consumed `assoc` goes out of scope here) - so the peer does see the connection go away -
/// just as an abrupt close rather than a graceful DICOM release/abort handshake.
fn release_and_log(
    assoc: ClientAssociation<TcpStream>,
    logger: Option<&dyn DimseLogger>,
    on_success: impl FnOnce() -> String,
) {
    match assoc.release() {
        Ok(()) => log_event(logger, on_success),
        Err(error) => log_event(logger, || {
            format!(
                "association release failed (peer did not send a clean A-RELEASE-RP), but the \
                 operation's own result was already determined and is not affected by this: {}",
                DimseError::from(error)
            )
        }),
    }
}

// ---------------------------------------------------------------------------------------------
// Absolute-deadline enforcement
//
// `establish`'s `read_timeout` (set once, via `TcpStream::set_read_timeout`) bounds each
// individual blocking read syscall, but a fresh call gets a fresh window - so a peer that keeps
// the association alive by responding periodically (e.g. repeated pending C-MOVE-RSPs) can hold
// a read loop open indefinitely even though nothing is really progressing. `poll_bounded` below
// converts that per-syscall timeout into a genuine absolute ceiling for the whole operation by
// re-deriving each read's timeout from however much of a fixed deadline is left, so it can only
// ever shrink - never reset - as the operation runs.
// ---------------------------------------------------------------------------------------------

/// How often `poll_bounded` re-checks the deadline/stale-data watch/cancel signal while waiting
/// for a read that hasn't produced anything yet. Short enough that a 60s stale-data window (see
/// `StaleDataWatch`) gets several checks, and that an external `cancel` request (see
/// `CancelSignal`) - which a caller may now be synchronously awaiting the real completion of, via
/// `abort()`/`release()` on the napi handle - is noticed well under a second rather than up to the
/// old 5s tick; still long enough not to matter as syscall/CPU overhead at this call frequency.
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// True if `error`'s source chain bottoms out in an `io::Error` of kind `WouldBlock` or
/// `TimedOut` - i.e. this was just a `poll_bounded` tick finding nothing to read yet, not a real
/// failure. Walks the chain rather than matching a specific `DimseError`/`AssociationError`/
/// `ReadError` shape since a read timeout can surface wrapped in any of several dcmnorm-dimse
/// variants (`ReceivePdu`, `ReceivePduItem`, ...) depending on exactly where mid-PDU it landed.
fn is_read_timeout(error: &DimseError) -> bool {
    let mut current: &(dyn StdError + 'static) = error;
    loop {
        if let Some(io_error) = current.downcast_ref::<std::io::Error>() {
            return matches!(
                io_error.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            );
        }
        match current.source() {
            Some(source) => current = source,
            None => return false,
        }
    }
}

/// Watches a local directory's newest file mtime on behalf of a `move_scu` retrieve, so a
/// connection that's technically still alive (the peer keeps responding) but has stopped
/// actually writing new data to our own storage - e.g. a C-STORE receiver stalled downstream, or
/// a peer sending no-progress keepalive pending statuses - can be caught well before the
/// absolute deadline. `move_scu` has no other way to observe this: the instances a C-MOVE
/// retrieve causes to be written arrive over a *separate* inbound association this call has no
/// visibility into (see `MoveScuOptions::stale_data_path`), so this polls the filesystem instead.
struct StaleDataWatch {
    path: PathBuf,
    stale_after: Duration,
    last_progress_at: Instant,
    last_mtime: Option<std::time::SystemTime>,
}

impl StaleDataWatch {
    fn new(path: PathBuf, stale_after: Duration) -> Self {
        Self {
            path,
            stale_after,
            last_progress_at: Instant::now(),
            last_mtime: None,
        }
    }

    /// Newest mtime among the directory's files, or `None` if it doesn't exist yet (nothing has
    /// arrived at all) or is empty - either way, "no progress observed", not an error.
    fn newest_mtime(&self) -> Option<std::time::SystemTime> {
        std::fs::read_dir(&self.path)
            .ok()?
            .filter_map(|entry| entry.ok()?.metadata().ok()?.modified().ok())
            .max()
    }

    fn check(&mut self) -> Result<(), DimseError> {
        let newest = self.newest_mtime();
        if newest.is_some() && newest != self.last_mtime {
            self.last_mtime = newest;
            self.last_progress_at = Instant::now();
        }
        if self.last_progress_at.elapsed() >= self.stale_after {
            return Err(DimseError::StaleDataConnection {
                path: self.path.clone(),
            });
        }
        Ok(())
    }
}

/// Runs `op` (a `receive_command`/`read_pdata_to_end`-shaped blocking read), re-issuing it with
/// ever-shrinking read timeouts until it produces something other than a plain "nothing arrived
/// this tick" timeout. Between ticks, checks `deadline` (`AbsoluteTimeout` once passed),
/// `stale_watch` (`StaleDataConnection` once its window elapses), and `cancel` (`Cancelled` once
/// set) - any of the three aborts the wait immediately without another read attempt. A `deadline`
/// of `None` disables the absolute ceiling entirely (ticks stay at `POLL_INTERVAL`, matching
/// pre-existing behavior for callers that don't opt in).
fn poll_bounded<T>(
    assoc: &mut ClientAssociation<TcpStream>,
    deadline: Option<Instant>,
    mut stale_watch: Option<&mut StaleDataWatch>,
    cancel: Option<&CancelSignal>,
    mut op: impl FnMut(&mut ClientAssociation<TcpStream>) -> Result<T, DimseError>,
) -> Result<T, DimseError> {
    loop {
        if let Some(deadline) = deadline {
            if Instant::now() >= deadline {
                return Err(DimseError::AbsoluteTimeout);
            }
        }
        if let Some(watch) = stale_watch.as_mut() {
            watch.check()?;
        }
        if let Some(cancel) = cancel {
            if let Some(mode) = cancel.requested() {
                return Err(DimseError::Cancelled(mode));
            }
        }

        let tick = match deadline {
            Some(deadline) => POLL_INTERVAL
                .min(deadline.saturating_duration_since(Instant::now()))
                .max(Duration::from_millis(1)),
            None => POLL_INTERVAL,
        };
        assoc
            .inner_stream()
            .set_read_timeout(Some(tick))
            .map_err(DimseError::Io)?;

        match op(assoc) {
            Ok(value) => return Ok(value),
            Err(error) if is_read_timeout(&error) => continue,
            Err(error) => return Err(error),
        }
    }
}

fn command_status(command: &InMemDicomObject) -> Result<u16, DimseError> {
    command
        .element(tags::STATUS)
        .map_err(|error| DimseError::Protocol(format!("response is missing Status: {error}")))?
        .to_int::<u16>()
        .map_err(|error| DimseError::Protocol(format!("Status is not a valid integer: {error}")))
}

fn command_u16(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> u16 {
    command
        .element(tag)
        .ok()
        .and_then(|element| element.to_int::<u16>().ok())
        .unwrap_or(0)
}

/// Whether a received command's `CommandDataSetType` (PS3.7 E.2) says a data set follows it as
/// its own P-DATA-TF - `0x0101` means none, anything else (including the field being absent,
/// which shouldn't happen for a well-formed response but shouldn't be misread as "dataset
/// present" either) means one does.
fn command_has_dataset(command: &InMemDicomObject) -> bool {
    command
        .element(tags::COMMAND_DATA_SET_TYPE)
        .ok()
        .and_then(|element| element.to_int::<u16>().ok())
        .is_some_and(|value| value != 0x0101)
}

/// `0xFF00` ("pending, matches follow") and `0xFF01` ("pending, optional keys not supported")
/// are the two DICOM-defined pending statuses for C-FIND/C-MOVE responses - see PS3.7 C.4.
fn is_pending_status(status: u16) -> bool {
    status == 0xFF00 || status == 0xFF01
}

// ---------------------------------------------------------------------------------------------
// C-ECHO
// ---------------------------------------------------------------------------------------------

pub struct EchoScuOptions {
    pub calling_ae_title: String,
    pub called_ae_title: Option<String>,
    pub timeout: Option<Duration>,
    pub on_log: Option<Box<dyn DimseLogger>>,
    /// Lets an external caller interrupt an in-progress echo - see `MoveScuOptions.cancel` for
    /// the general shape. Unlike move, there's no "we already know the outcome" success case
    /// here: a cancelled echo is just `Err(DimseError::Cancelled(_))`, same as any other failure.
    pub cancel: Option<Arc<CancelSignal>>,
}

/// Performs a C-ECHO (DICOM Verification) against `destination` ("host:port"). Returns the
/// response Status code (0 = success) - callers decide what threshold counts as "up".
pub fn echo_scu(destination: &str, options: EchoScuOptions) -> Result<u16, DimseError> {
    let logger = options.on_log.as_deref();
    let deadline = options.timeout.map(|timeout| Instant::now() + timeout);
    let cancel = options.cancel.as_deref();
    let mut assoc = establish(
        destination,
        &options.calling_ae_title,
        options.called_ae_title.as_deref(),
        dcmnorm_dimse::pdu::DEFAULT_MAX_PDU,
        &[(uids::VERIFICATION.to_owned(), default_transfer_syntaxes())],
        options.timeout,
        logger,
    )?;

    let pc = assoc
        .presentation_contexts()
        .first()
        .cloned()
        .ok_or(DimseError::NoAcceptedPresentationContext)?;

    let command = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, uids::VERIFICATION),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0030])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [1])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0101]),
        ),
    ]);

    log_event(logger, || "sending C-ECHO-RQ (message id 1)".to_owned());
    let result = send_command(&mut assoc, pc.id, &command)
        .and_then(|_| poll_bounded(&mut assoc, deadline, None, cancel, receive_command));

    let response = match result {
        Ok(response) => response,
        Err(error) => {
            log_event(logger, || {
                format!("aborting association after error: {error}")
            });
            let _ = assoc.abort();
            return Err(error);
        }
    };

    let status = command_status(&response)?;
    log_event(logger, || {
        format!("received C-ECHO-RSP: status=0x{status:04X}")
    });
    release_and_log(assoc, logger, || "association released".to_owned());
    Ok(status)
}

// ---------------------------------------------------------------------------------------------
// C-STORE
// ---------------------------------------------------------------------------------------------

pub struct StoreScuOptions {
    pub calling_ae_title: String,
    pub called_ae_title: Option<String>,
    pub max_pdu_length: u32,
    /// When true, a file is only sent in its own transfer syntax. One whose transfer syntax the
    /// peer doesn't accept is not sent, gets a result with an `error`, and the other files still
    /// go out. When the peer accepts nothing at all, the call fails.
    ///
    /// This is about the transfer syntax, not a promise of the same bytes: a deflated file, and
    /// one that is no proper Part 10 file (no header, or one that names the wrong encoding), is
    /// read and its data set written again in the same transfer syntax, with this option too.
    pub never_transcode: bool,
    /// Absolute ceiling for the whole call - connect through release - not reset by activity
    /// (see `poll_bounded`).
    pub timeout: Option<Duration>,
    pub on_log: Option<Box<dyn DimseLogger>>,
    /// Lets an external caller interrupt an in-progress send - see `MoveScuOptions.cancel` for
    /// the general shape. Unlike move, there's no "we already know the outcome" success case
    /// here: a cancelled send is just `Err(DimseError::Cancelled(_))`, same as any other failure.
    pub cancel: Option<Arc<CancelSignal>>,
}

#[derive(Clone, Debug)]
pub struct StoreScuResult {
    pub sop_instance_uid: String,
    /// The peer's C-STORE-RSP Status, or 0x0110 (processing failure) if `error` is set.
    pub status: u16,
    /// Why the file was not sent at all, although the association went on with the others.
    pub error: Option<String>,
}

struct StoreFile {
    path: PathBuf,
    sop_class_uid: String,
    sop_instance_uid: String,
    transfer_syntax_uid: String,
    /// True only when the file parsed strictly as Part 10 under its declared transfer syntax.
    /// Files recovered via `read_dicom_file`'s flexible decoder (e.g. Implicit VR dataset
    /// mislabeled Explicit VR in Group 0002, or meta-less files) must be serialized in the
    /// negotiated transfer syntax rather than raw-copied off disk.
    raw_part10_passthrough_ok: bool,
}

fn store_file_from_object(
    path: &Path,
    object: &dcmnorm_object::DefaultDicomObject,
    raw_part10_passthrough_ok: bool,
) -> StoreFile {
    let meta = object.meta();
    let dataset_uid = |tag| {
        object
            .element(tag)
            .ok()
            .and_then(|e| e.to_str().ok())
            .map(|s| s.trim_end_matches(['\0', ' ']).to_owned())
            .filter(|s| !s.is_empty())
    };
    let sop_class_uid = dataset_uid(tags::SOP_CLASS_UID).unwrap_or_else(|| {
        meta.media_storage_sop_class_uid
            .trim_end_matches(['\0', ' '])
            .to_owned()
    });
    let sop_instance_uid = dataset_uid(tags::SOP_INSTANCE_UID).unwrap_or_else(|| {
        meta.media_storage_sop_instance_uid
            .trim_end_matches(['\0', ' '])
            .to_owned()
    });
    let transfer_syntax_uid = meta
        .transfer_syntax
        .trim_end_matches(['\0', ' '])
        .to_owned();
    StoreFile {
        path: path.to_owned(),
        sop_class_uid,
        sop_instance_uid,
        transfer_syntax_uid,
        raw_part10_passthrough_ok,
    }
}

fn probe_store_file(path: &Path) -> Result<StoreFile, DimseError> {
    // Fast path for Part 10 files: read preamble + File Meta Information + dataset elements only
    // up to (0008,0018) (~400 bytes, never touching PixelData). Per DICOM PS3.7, C-STORE-RQ
    // AffectedSOPClassUID/AffectedSOPInstanceUID must come from dataset (0008,0016)/(0008,0018),
    // falling back to Group 0002 MediaStorageSOP*UID only when absent - real clinical/anonymized
    // Part 10 files frequently carry stale Group 0002 MediaStorageSOP*UID values.
    if let Ok(object) = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .read_until(dcmnorm_core::Tag(0x0008, 0x0019))
        .open_file(path)
    {
        return Ok(store_file_from_object(path, &object, true));
    }

    let object = read_dicom_file(path)?;
    Ok(store_file_from_object(path, &object, false))
}

/// Sends each of `files` via C-STORE to `destination` ("host:port"). Presentation contexts are
/// built from the actual files about to be sent: one context per distinct (SOP class, transfer
/// syntax) pair actually present among `files`, proposing only that single transfer syntax so an
/// acceptance is an exact match requiring no transcode at all. Unless `never_transcode`, each SOP
/// class also gets one shared fallback context offering Explicit/Implicit VR Little Endian (minus
/// whichever of those the class's files already cover natively) - the two transfer syntaxes this
/// build can always encode into, for peers that don't support a file's native compression.
///
/// Earlier versions of this function proposed each SOP class only once, seeded from whichever
/// file of that class happened to be probed first - if that file's native transfer syntax was
/// something this build can only decode (e.g. JPEG 2000, see [`can_encode_transfer_syntax`]), a
/// peer could accept it as the class's one negotiated transfer syntax, and any other file of that
/// class would then need an encode this build can't perform. Proposing one context per (class,
/// transfer syntax) pair means a peer can only negotiate a transfer syntax this build actually
/// has a file for - see [`select_store_presentation_context`] for how a decode-only accepted
/// context is avoided as a transcode fallback for a *different* file's send.
///
/// The fallback path still reuses dcmnorm's own [`transcode_dcmnorm_object`], which (via
/// openjpeg/kakadu/jpeg-ls/video) can transcode a strictly wider set of source transfer syntaxes
/// than the storescu CLI's uncompressed-only fallback did.
///
/// Returns one [`StoreScuResult`] per file that could be probed (a file whose beginning does not read
/// as DICOM gets none, so fewer results than files means that there were some). Failure of the
/// association (can't connect, no acceptable presentation context at all) is a hard `Err`; a
/// per-file non-success Status is just data in the result, not a thrown error, since the caller
/// is in a better position to decide which statuses are retryable/fatal.
///
/// A file that could be probed and turns out to be unreadable only when it is its turn, say because
/// it was cut off, ends the call with an `Err`, and the files after it are not sent. Not so a video:
/// one that cannot be read or converted, or that fits no accepted context without losing pixels (also
/// when the receiver accepted nothing for its class), gets a result with an `error`, and the other
/// files are still sent. With `never_transcode` the same goes for every file whose transfer syntax
/// the receiver didn't accept.
pub fn store_scu(
    destination: &str,
    files: &[PathBuf],
    options: StoreScuOptions,
) -> Result<Vec<StoreScuResult>, DimseError> {
    let logger = options.on_log.as_deref();
    let deadline = options.timeout.map(|timeout| Instant::now() + timeout);
    let cancel = options.cancel.as_deref();
    let probed: Vec<StoreFile> = files
        .iter()
        .filter_map(|path| probe_store_file(path).ok())
        .collect();
    if probed.is_empty() {
        return Err(DimseError::NoFilesToSend);
    }

    let mut presentation_contexts: Vec<(String, Vec<String>)> = Vec::new();
    let mut seen_pairs = std::collections::HashSet::new();
    let mut native_by_sop_class: HashMap<&str, std::collections::HashSet<&str>> = HashMap::new();

    for file in &probed {
        if seen_pairs.insert((
            file.sop_class_uid.as_str(),
            file.transfer_syntax_uid.as_str(),
        )) {
            presentation_contexts.push((
                file.sop_class_uid.clone(),
                vec![file.transfer_syntax_uid.clone()],
            ));
        }
        native_by_sop_class
            .entry(file.sop_class_uid.as_str())
            .or_default()
            .insert(file.transfer_syntax_uid.as_str());
    }

    if !options.never_transcode {
        for (sop_class_uid, native_transfer_syntaxes) in &native_by_sop_class {
            let fallback: Vec<String> = default_transfer_syntaxes()
                .into_iter()
                .filter(|ts| !native_transfer_syntaxes.contains(ts.as_str()))
                .collect();
            if !fallback.is_empty() {
                presentation_contexts.push(((*sop_class_uid).to_owned(), fallback));
            }
        }
    }

    let mut assoc = establish(
        destination,
        &options.calling_ae_title,
        options.called_ae_title.as_deref(),
        options.max_pdu_length,
        &presentation_contexts,
        options.timeout,
        logger,
    )?;

    let negotiated = assoc.presentation_contexts().to_vec();

    let mut results = Vec::with_capacity(probed.len());
    for (index, file) in probed.iter().enumerate() {
        let message_id = (index + 1) as u16;
        match send_and_receive_store(
            &mut assoc,
            file,
            &negotiated,
            message_id,
            options.never_transcode,
            deadline,
            cancel,
            logger,
        ) {
            Ok(Outcome::Status(status)) => results.push(StoreScuResult {
                sop_instance_uid: file.sop_instance_uid.clone(),
                status,
                error: None,
            }),
            Ok(Outcome::NotSent(error)) => {
                log_event(logger, || format!("{}: {error}", file.sop_instance_uid));
                results.push(StoreScuResult {
                    sop_instance_uid: file.sop_instance_uid.clone(),
                    status: NOT_SENT,
                    error: Some(error),
                });
            }
            Err(error) => {
                log_event(logger, || {
                    format!(
                        "aborting association after error on {}: {error}",
                        file.sop_instance_uid
                    )
                });
                let _ = assoc.abort();
                return Err(error);
            }
        }
    }

    // Every file has its result by now. A release that is late or fails does not take them away, as
    // in `echo_scu` and `move_scu` (see `release_and_log`): the caller would send everything again.
    // It only may not hold up the call beyond its deadline.
    let _ = release_within_deadline(assoc, deadline, logger, || {
        let sent = results.iter().filter(|r| r.error.is_none()).count();
        format!("association released ({sent} instance(s) sent)")
    });
    Ok(results)
}

/// Picks which negotiated context to send `file` under: an exact (SOP class, transfer syntax)
/// match needs no transcode, so it's used whenever the peer accepted it. Otherwise, among
/// contexts negotiated for the same SOP class under a *different* transfer syntax, only one this
/// build can actually encode into is eligible - this is what keeps a peer's acceptance of another
/// file's decode-only native context (e.g. JPEG 2000) from being reused here as a transcode
/// target it can't reach; see [`store_scu`]'s doc comment for the failure this avoids.
/// Uncompressed contexts go first, then lossless ones. Another file's video context is never
/// eligible: video is lossy and takes few images. A lossy context is none for a video either.
/// With `never_transcode` only the exact match is, whatever the peer accepted for other files.
fn select_store_presentation_context<'a>(
    file: &StoreFile,
    negotiated: &'a [PresentationContextNegotiated],
    never_transcode: bool,
) -> Result<(&'a PresentationContextNegotiated, &'static TransferSyntax), DimseError> {
    let exact = negotiated.iter().find(|pc| {
        pc.abstract_syntax == file.sop_class_uid && pc.transfer_syntax == file.transfer_syntax_uid
    });
    if let Some(pc) = exact {
        return Ok((pc, transfer_syntax(&pc.transfer_syntax)?));
    }

    let eligible = || {
        negotiated
            .iter()
            .filter(|pc| !never_transcode && is_transcode_context(file, pc))
    };
    let fallback = eligible()
        .find(|pc| is_uncompressed(pc))
        .or_else(|| eligible().find(|pc| keeps_pixels(pc)))
        .or_else(|| eligible().next());
    match fallback {
        Some(pc) => Ok((pc, transfer_syntax(&pc.transfer_syntax)?)),
        None => Err(DimseError::NoAcceptablePresentationContext {
            sop_class_uid: file.sop_class_uid.clone(),
            transfer_syntax_uid: file.transfer_syntax_uid.clone(),
        }),
    }
}

/// Whether `file` may be transcoded for this context. A video has lost enough: what it is
/// transcoded to has the pixels that it decodes to, because the copy keeps its SOP Instance UID.
fn is_transcode_context(file: &StoreFile, pc: &PresentationContextNegotiated) -> bool {
    can_encode_image(file, pc)
        && (!is_mpeg_transfer_syntax(&file.transfer_syntax_uid) || keeps_pixels(pc))
}

fn can_encode_image(file: &StoreFile, pc: &PresentationContextNegotiated) -> bool {
    pc.abstract_syntax == file.sop_class_uid
        && !is_mpeg_transfer_syntax(&pc.transfer_syntax)
        && can_encode_transfer_syntax(&pc.transfer_syntax)
}

fn keeps_pixels(pc: &PresentationContextNegotiated) -> bool {
    is_uncompressed(pc) || encodes_without_loss(&pc.transfer_syntax)
}

fn is_uncompressed(pc: &PresentationContextNegotiated) -> bool {
    transfer_syntax(&pc.transfer_syntax).is_ok_and(|ts| !ts.is_encapsulated_pixel_data())
}

/// What a file that could not be sent is reported with, next to its `error`.
const NOT_SENT: u16 = 0x0110;

/// What became of one file.
enum Outcome {
    /// The peer's answer.
    Status(u16),
    /// Nothing went out, for this reason; the association is as it was.
    NotSent(String),
}

/// Why a video stays behind.
enum Stays<'a> {
    /// None of the contexts that the receiver accepted is one that this build can send it in
    /// without loss.
    NoContext,
    /// Too long for DICOM uncompressed, and there is no compressed one either.
    TooLong(&'a str),
    /// What was made of it cannot be sent.
    Unsendable(&'a str),
}

/// The outcome of a video that stays behind. Says only what is true whatever else the receiver
/// accepted for other files: a syntax that dcmnorm cannot write is as good as none.
fn no_context_for_video(file: &StoreFile, why: Stays<'_>) -> Outcome {
    let (why, advice) = match why {
        Stays::NoContext => (
            "the receiver accepted none of the transfer syntaxes that dcmnorm can send this video \
             in without loss"
                .to_owned(),
            true,
        ),
        Stays::TooLong(reason) => (
            format!(
                "{reason}, and the receiver accepted no compressed transfer syntax that dcmnorm \
                 can send it in without loss"
            ),
            true,
        ),
        // What went wrong is the file or the conversion, not the receiver: nothing to advise.
        Stays::Unsendable(reason) => (reason.to_owned(), false),
    };
    let advice = if advice {
        format!(
            ". The receiver would have to accept the video as it is ({}), or the file could be \
             converted to a lossless transfer syntax that it accepts, such as \
             1.2.840.10008.1.2.4.201 (lossless HTJ2K)",
            file.transfer_syntax_uid
        )
    } else {
        String::new()
    };
    Outcome::NotSent(format!("the video was not sent: {why}{advice}"))
}

/// The lossless compressed context for a video that is too long to go out uncompressed (DICOM's
/// length has 32 bits). `None` if it need not change; the outcome for the file if it cannot be sent.
fn context_for_long_video<'a>(
    object: &dcmnorm_object::DefaultDicomObject,
    file: &StoreFile,
    negotiated: &'a [PresentationContextNegotiated],
) -> Result<Option<(&'a PresentationContextNegotiated, &'static TransferSyntax)>, Outcome> {
    let Some(too_long) = too_long_before_decoding(object) else {
        return Ok(None);
    };
    let lossless = negotiated
        .iter()
        .filter(|pc| is_transcode_context(file, pc) && !is_uncompressed(pc))
        .find_map(|pc| Some((pc, transfer_syntax(&pc.transfer_syntax).ok()?)));
    match lossless {
        Some(_) => Ok(lossless),
        None => Err(no_context_for_video(file, Stays::TooLong(&too_long))),
    }
}

fn check_send_limits(
    deadline: Option<Instant>,
    cancel: Option<&CancelSignal>,
) -> Result<(), DimseError> {
    if let Some(deadline) = deadline {
        #[cfg(not(test))]
        let passed = false;
        #[cfg(test)]
        let passed = DEADLINE_PASSED.get();
        if passed || Instant::now() >= deadline {
            return Err(DimseError::AbsoluteTimeout);
        }
    }
    if let Some(cancel) = cancel {
        if let Some(mode) = cancel.requested() {
            return Err(DimseError::Cancelled(mode));
        }
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// Lets a test say when the deadline of a send passes, however slow the machine is.
    pub(super) static DEADLINE_PASSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Wraps a `Write` sink (such as `PDataWriter`) to check `deadline` and `cancel` between chunks
/// during large C-STORE dataset sends, allowing the caller to abort the association cleanly
/// without emitting a final `is_last = true` PDV.
struct BoundedSendWriter<'a, W> {
    inner: &'a mut W,
    deadline: Option<Instant>,
    cancel: Option<&'a CancelSignal>,
    interrupted: Option<DimseError>,
}

impl<'a, W: std::io::Write> BoundedSendWriter<'a, W> {
    fn new(inner: &'a mut W, deadline: Option<Instant>, cancel: Option<&'a CancelSignal>) -> Self {
        Self {
            inner,
            deadline,
            cancel,
            interrupted: None,
        }
    }

    fn take_interrupted(&mut self) -> Option<DimseError> {
        self.interrupted.take()
    }
}

impl<W: std::io::Write> std::io::Write for BoundedSendWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if let Err(err) = check_send_limits(self.deadline, self.cancel) {
            let msg = err.to_string();
            self.interrupted = Some(err);
            return Err(std::io::Error::other(msg));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if let Err(err) = check_send_limits(self.deadline, self.cancel) {
            let msg = err.to_string();
            self.interrupted = Some(err);
            return Err(std::io::Error::other(msg));
        }
        self.inner.flush()
    }
}

fn verify_store_object_matches_probed(
    object: &dcmnorm_object::DefaultDicomObject,
    expected: &StoreFile,
) -> Result<(), DimseError> {
    let actual = store_file_from_object(&expected.path, object, expected.raw_part10_passthrough_ok);
    if actual.sop_class_uid != expected.sop_class_uid
        || actual.sop_instance_uid != expected.sop_instance_uid
        || actual.transfer_syntax_uid != expected.transfer_syntax_uid
    {
        return Err(DimseError::Io(std::io::Error::other(format!(
            "file {} changed after probing before C-STORE send (expected SOP class/instance/TS {}/{}/{}, found {}/{}/{})",
            expected.path.display(),
            expected.sop_class_uid,
            expected.sop_instance_uid,
            expected.transfer_syntax_uid,
            actual.sop_class_uid,
            actual.sop_instance_uid,
            actual.transfer_syntax_uid,
        ))));
    }
    Ok(())
}

/// What goes out as the data set of one C-STORE-RQ, found out before the request is sent.
enum Dataset {
    /// The bytes of a strict Part 10 file behind its meta information, from where `file` is.
    Raw { file: std::fs::File, length: u64 },
    /// Written in the transfer syntax of the context.
    Object(dcmnorm_object::DefaultDicomObject),
    /// Decoded frame by frame while it goes out.
    Streamed(Box<super::streaming_transcode::PreparedNativeDatasetStream>),
}

/// A file ready to be sent: everything that can go wrong with the file has gone wrong already.
struct Prepared<'a> {
    pc: &'a PresentationContextNegotiated,
    ts: &'static TransferSyntax,
    dataset: Dataset,
}

/// Why a file is not ready.
enum Unready {
    /// The file stays behind, for this outcome.
    Behind(Outcome),
    Error(DimseError),
}

impl<E: Into<DimseError>> From<E> for Unready {
    fn from(error: E) -> Self {
        Unready::Error(error.into())
    }
}

/// Sends `file` and returns the answer, or why the file stays behind. Nothing of a video that
/// cannot be sent (damage, a bad icon, a cut file) stops the files after it; only the
/// limits of the call do.
fn send_and_receive_store(
    assoc: &mut ClientAssociation<TcpStream>,
    file: &StoreFile,
    negotiated: &[PresentationContextNegotiated],
    message_id: u16,
    never_transcode: bool,
    deadline: Option<Instant>,
    cancel: Option<&CancelSignal>,
    logger: Option<&dyn DimseLogger>,
) -> Result<Outcome, DimseError> {
    let is_video = is_mpeg_transfer_syntax(&file.transfer_syntax_uid);
    let prepared = prepare_store(file, negotiated, never_transcode, deadline, cancel, logger);
    let outcome = match prepared {
        Ok(prepared) => {
            return send_prepared(assoc, file, prepared, message_id, deadline, cancel, logger)
        }
        Err(Unready::Behind(outcome)) => outcome,
        Err(Unready::Error(error))
            if is_video
                && !matches!(
                    error,
                    DimseError::AbsoluteTimeout | DimseError::Cancelled(_)
                ) =>
        {
            let reason = format!("the file cannot be got ready to send: {error}");
            no_context_for_video(file, Stays::Unsendable(&reason))
        }
        Err(Unready::Error(error)) => return Err(error),
    };
    // A limit that was reached while the file was being got ready is not a file that stays behind.
    check_send_limits(deadline, cancel)?;
    Ok(outcome)
}

/// The context and the data set of `file`.
fn prepare_store<'a>(
    file: &StoreFile,
    negotiated: &'a [PresentationContextNegotiated],
    never_transcode: bool,
    deadline: Option<Instant>,
    cancel: Option<&CancelSignal>,
    logger: Option<&dyn DimseLogger>,
) -> Result<Prepared<'a>, Unready> {
    use std::io::{Seek, SeekFrom};

    // Nothing more is read once the call is over.
    check_send_limits(deadline, cancel)?;
    let behind = |why| Unready::Behind(no_context_for_video(file, why));
    let (pc, ts) = match select_store_presentation_context(file, negotiated, never_transcode) {
        Err(DimseError::NoAcceptablePresentationContext { .. }) if never_transcode => {
            return Err(Unready::Behind(Outcome::NotSent(format!(
                "the file was not sent: the receiver did not accept its transfer syntax ({}), and \
                 with never-transcode it is not converted to another one",
                file.transfer_syntax_uid
            ))));
        }
        Err(DimseError::NoAcceptablePresentationContext { .. })
            if is_mpeg_transfer_syntax(&file.transfer_syntax_uid) =>
        {
            // Only this file stays behind: the others may have contexts.
            return Err(behind(Stays::NoContext));
        }
        selected => selected?,
    };
    let ready = |dataset| Prepared { pc, ts, dataset };

    if ts.uid() == file.transfer_syntax_uid && file.raw_part10_passthrough_ok {
        // Exact transfer syntax match on a strict Part 10 file: open once, structurally validate
        // the full dataset (skipping PixelData in O(1) RAM) and re-verify SOP UIDs + transfer
        // syntax on this open descriptor before sending C-STORE-RQ, then stream the raw dataset
        // bytes straight from this same handle to PDataWriter.
        let mut raw_file = std::fs::File::open(&file.path)?;
        let file_len = raw_file.metadata()?.len();
        let invalid = |e: &dyn std::fmt::Display| {
            DimseError::Io(std::io::Error::other(format!(
                "validating {} before C-STORE send: {e}",
                file.path.display()
            )))
        };
        let validated = OpenFileOptions::new()
            .read_preamble(ReadPreamble::Always)
            .from_reader_deferring(
                std::io::BufReader::new(&mut raw_file),
                Some(file_len),
                &|h| {
                    h.tag != tags::SOP_CLASS_UID
                        && h.tag != tags::SOP_INSTANCE_UID
                        && h.tag != tags::SPECIFIC_CHARACTER_SET
                },
                true,
                false,
            )
            .map_err(|e| invalid(&e))?;
        let Some((validated_obj, _)) = validated else {
            // Either a dataset-compressed (deflated) file or a deferred element extending past
            // EOF: re-parse from this same open descriptor so truncated files error out before
            // C-STORE-RQ and deflated replacements still respect the negotiated transfer syntax.
            raw_file.seek(SeekFrom::Start(0))?;
            let object = OpenFileOptions::new()
                .read_preamble(ReadPreamble::Always)
                .from_reader(std::io::BufReader::new(&mut raw_file))
                .map_err(|e| invalid(&e))?;
            verify_store_object_matches_probed(&object, file)?;
            return Ok(ready(Dataset::Object(object)));
        };
        verify_store_object_matches_probed(&validated_obj, file)?;

        raw_file.seek(SeekFrom::Start(0))?;
        let mut buf_reader = std::io::BufReader::new(raw_file);
        let Some(_meta) = FileMetaTable::read_from(&mut buf_reader)? else {
            return Err(DimseError::Io(std::io::Error::other(format!(
                "file {} lost Part 10 File Meta Information before C-STORE send",
                file.path.display()
            )))
            .into());
        };
        let dataset_offset = buf_reader.stream_position()?;
        let length = file_len.saturating_sub(dataset_offset);
        let mut raw_file = buf_reader.into_inner();
        raw_file.seek(SeekFrom::Start(dataset_offset))?;
        return Ok(ready(Dataset::Raw {
            file: raw_file,
            length,
        }));
    }
    if ts.uid() == file.transfer_syntax_uid {
        // File required flexible recovery (e.g. Implicit-VR dataset mislabeled Explicit VR in
        // Group 0002, or meta-less dump): serialize it cleanly in the negotiated transfer syntax.
        let object = read_dicom_file(&file.path)?;
        verify_store_object_matches_probed(&object, file)?;
        return Ok(ready(Dataset::Object(object)));
    }
    if let Some(prepared) = prepare_streaming_dataset_for_dimse(&file.path, ts.uid())? {
        // Streaming fallback transcode (e.g. compressed file -> Explicit/Implicit VR LE):
        // validates identity on the open handle before sending C-STORE-RQ, then streams decoded
        // frames directly into PDataWriter with bounded memory and no temp file.
        verify_store_object_matches_probed(prepared.object(), file)?;
        return Ok(ready(Dataset::Streamed(Box::new(prepared))));
    }

    // Non-streamable fallback (e.g. deflated/MPEG/meta-less): transcode owned (no extra
    // deep clone) and stream the serialized dataset directly into PDataWriter instead of
    // allocating a full-dataset Vec<u8> copy.
    let object = read_dicom_file(&file.path)?;
    verify_store_object_matches_probed(&object, file)?;
    let other = if ts.is_encapsulated_pixel_data() {
        None
    } else {
        context_for_long_video(&object, file, negotiated).map_err(Unready::Behind)?
    };
    if let Some((_, ts)) = other {
        log_event(logger, || {
            format!(
                "{}: too long to send uncompressed, so the transfer syntax is {}",
                file.sop_instance_uid,
                ts.uid()
            )
        });
    }
    let (pc, ts) = other.unwrap_or((pc, ts));
    let claim = VideoFrameClaim::of(&object);
    let is_video = is_mpeg_transfer_syntax(&file.transfer_syntax_uid);
    let object = match transcode_dcmnorm_object_owned(object, ts.uid()) {
        Ok(object) => object,
        // Damage, or a kind of video that isn't read: this video stays behind, the others still go.
        Err(error) if is_video => {
            let reason = format!("converting it to {} failed: {error}", ts.uid());
            return Err(behind(Stays::Unsendable(&reason)));
        }
        Err(error) => return Err(DimseError::from(error).into()),
    };
    if let Some(note) = claim.and_then(|claim| claim.note_after(&object)) {
        log_event(logger, || {
            format!("warning: {}: {note}", file.sop_instance_uid)
        });
    }
    // Before the request goes out, rather than in the middle of the data set.
    if let Err(error) = object.check_value_lengths() {
        return Err(Unready::Error(error.into()));
    }
    check_send_limits(deadline, cancel)?;
    Ok(Prepared {
        pc,
        ts,
        dataset: Dataset::Object(object),
    })
}

/// Sends a file that is ready, and returns the answer. From the request on, every error ends the
/// association.
fn send_prepared(
    assoc: &mut ClientAssociation<TcpStream>,
    file: &StoreFile,
    prepared: Prepared<'_>,
    message_id: u16,
    deadline: Option<Instant>,
    cancel: Option<&CancelSignal>,
    logger: Option<&dyn DimseLogger>,
) -> Result<Outcome, DimseError> {
    use std::io::Read;

    let Prepared { pc, ts, dataset } = prepared;
    let command = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, &file.sop_class_uid),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0001])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [message_id])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0x0000])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0000]),
        ),
        DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, &file.sop_instance_uid),
        ),
    ]);

    log_event(logger, || {
        format!(
            "sending C-STORE-RQ #{message_id}: SOP instance {} (class {}, transfer syntax {})",
            file.sop_instance_uid,
            file.sop_class_uid,
            ts.uid()
        )
    });

    check_send_limits(deadline, cancel)?;

    match dataset {
        Dataset::Raw {
            file: mut raw_file,
            length: dataset_len,
        } => {
            // Cap the combined single-PDU fast path at 64 KiB so a peer advertising unlimited
            // max PDU (0 -> u32::MAX) or a file growing concurrently never buffers a huge dataset.
            let single_pdu_limit = assoc
                .acceptor_max_pdu_length()
                .min(65_536)
                .saturating_sub(256) as u64;
            if dataset_len < single_pdu_limit {
                let mut data = Vec::with_capacity(dataset_len as usize);
                raw_file.by_ref().take(dataset_len).read_to_end(&mut data)?;
                if data.len() as u64 != dataset_len {
                    return Err(DimseError::Io(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        format!(
                            "file {} shrank before C-STORE send (expected {dataset_len} dataset bytes, read {})",
                            file.path.display(),
                            data.len()
                        ),
                    )));
                }
                send_command_with_data(assoc, pc.id, &command, data)?;
            } else {
                send_command(assoc, pc.id, &command)?;
                let mut writer = assoc.send_pdata(pc.id);
                let mut bounded = BoundedSendWriter::new(&mut writer, deadline, cancel);
                let copied =
                    match std::io::copy(&mut raw_file.by_ref().take(dataset_len), &mut bounded) {
                        Ok(n) => n,
                        Err(err) => {
                            if let Some(interrupted) = bounded.take_interrupted() {
                                return Err(interrupted);
                            }
                            return Err(err.into());
                        }
                    };
                if copied != dataset_len {
                    return Err(DimseError::Io(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        format!(
                            "file {} shrank during C-STORE send (expected {dataset_len} dataset bytes, sent {copied})",
                            file.path.display()
                        ),
                    )));
                }
                writer.finish()?;
            }
        }
        Dataset::Object(object) => {
            send_command(assoc, pc.id, &command)?;
            let mut writer = assoc.send_pdata(pc.id);
            let mut bounded = BoundedSendWriter::new(&mut writer, deadline, cancel);
            if let Err(err) = object.write_dataset_with_ts(&mut bounded, ts) {
                if let Some(interrupted) = bounded.take_interrupted() {
                    return Err(interrupted);
                }
                return Err(err.into());
            }
            writer.finish()?;
        }
        Dataset::Streamed(streamed) => {
            send_command(assoc, pc.id, &command)?;
            let mut writer = assoc.send_pdata(pc.id);
            let mut bounded = BoundedSendWriter::new(&mut writer, deadline, cancel);
            if let Err(err) = streamed.write_to(&mut bounded) {
                if let Some(interrupted) = bounded.take_interrupted() {
                    return Err(interrupted);
                }
                return Err(err.into());
            }
            writer.finish()?;
        }
    }

    let response = poll_bounded(assoc, deadline, None, cancel, receive_command)?;
    let status = command_status(&response)?;
    log_event(logger, || {
        let comment = command_str_value(&response, tags::ERROR_COMMENT)
            .map(|comment| format!(" ({comment})"))
            .unwrap_or_default();
        format!("received C-STORE-RSP #{message_id}: status=0x{status:04X}{comment}")
    });
    Ok(Outcome::Status(status))
}

// ---------------------------------------------------------------------------------------------
// C-FIND
// ---------------------------------------------------------------------------------------------

pub struct FindScuOptions {
    pub calling_ae_title: String,
    pub called_ae_title: Option<String>,
    pub max_pdu_length: u32,
    /// Absolute ceiling for the whole call - connect through release - not reset by activity
    /// (see `poll_bounded`).
    pub timeout: Option<Duration>,
    pub on_log: Option<Box<dyn DimseLogger>>,
    /// Lets an external caller interrupt an in-progress query - see `MoveScuOptions.cancel` for
    /// the general shape. Unlike move, there's no "we already know the outcome" success case
    /// here: a cancelled query is just `Err(DimseError::Cancelled(_))`, same as any other failure.
    pub cancel: Option<Arc<CancelSignal>>,
    /// Options to propose to the peer (SOP Class Extended Negotiation, PS3.4 C.5.1.1), such as combined date and time
    /// ranges. A peer that doesn't do one ignores it or refuses it, and the query is sent all the same: `on_warning` is
    /// told which ones it didn't agree to. Only for Study Root and Patient Root. Default: none proposed.
    pub negotiation: FindNegotiation,
    /// Told, in a sentence, what may make the result other than what was asked for: the peer did not support some of the
    /// keys (0xFF01, PS3.4 C.4.1.1.4), or did not agree to an option of `negotiation`. `on_log` gets the same.
    pub on_warning: Option<Box<dyn DimseLogger>>,
}

impl Default for FindScuOptions {
    fn default() -> Self {
        Self {
            calling_ae_title: "DCMNORM".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: None,
            on_log: None,
            cancel: None,
            negotiation: FindNegotiation::default(),
            on_warning: None,
        }
    }
}

fn put_query_attribute(
    identifier: &mut InMemDicomObject,
    key: &str,
    value: &str,
) -> Result<(), DimseError> {
    let tag = StandardDataDictionary
        .parse_tag(key)
        .ok_or_else(|| DimseError::InvalidQueryKey(key.to_owned()))?;
    let vr = StandardDataDictionary
        .by_tag(tag)
        .map(|entry| entry.vr().relaxed())
        .ok_or_else(|| DimseError::InvalidQueryKey(key.to_owned()))?;
    let value = super::find_matching::query_value(vr, value)
        .map_err(|problem| DimseError::InvalidQueryValue(format!("{key}: {problem}")))?;
    identifier.put(DataElement::new(tag, vr, value));
    Ok(())
}

/// Builds a C-FIND/C-MOVE Identifier dataset from `query` (tag keyword/hex -> value; an empty
/// value is a universal-match "return key", mirroring findscu's bare `-k TAG` vs `-k TAG=value`).
/// `QueryRetrieveLevel` defaults to `"STUDY"` when not present in `query`.
fn build_identifier(query: &HashMap<String, String>) -> Result<InMemDicomObject, DimseError> {
    let mut identifier = InMemDicomObject::new_empty();
    for (key, value) in query {
        put_query_attribute(&mut identifier, key, value)?;
    }
    if identifier.element(tags::QUERY_RETRIEVE_LEVEL).is_err() {
        put_query_attribute(&mut identifier, "QueryRetrieveLevel", "STUDY")?;
    }
    Ok(identifier)
}

/// Performs a C-FIND (Study Root Query/Retrieve) against `destination`, returning each matched
/// Identifier as flat/hex-keyed DICOM JSON (same shape as [`super::read_json`]'s default).
pub fn find_scu(
    destination: &str,
    query: &HashMap<String, String>,
    options: FindScuOptions,
) -> Result<Vec<String>, DimseError> {
    let identifier = build_identifier(query)?;
    let mut keys: Vec<String> = query.keys().cloned().collect();
    keys.sort_unstable();
    run_find(
        destination,
        uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND,
        &identifier,
        &keys,
        DicomJsonFormat::Flat,
        options,
    )
}

/// The C-FIND information model [`find_scu_dataset`] queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FindInformationModel {
    /// Study Root Query/Retrieve - FIND (`1.2.840.10008.5.1.4.1.2.2.1`).
    #[default]
    StudyRoot,
    /// Patient Root Query/Retrieve - FIND (`1.2.840.10008.5.1.4.1.2.1.1`).
    PatientRoot,
    /// Modality Worklist - FIND (`1.2.840.10008.5.1.4.31`).
    ModalityWorklist,
}

impl FindInformationModel {
    /// The model's FIND SOP class UID.
    pub fn sop_class_uid(self) -> &'static str {
        match self {
            Self::StudyRoot => uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND,
            Self::PatientRoot => uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND,
            Self::ModalityWorklist => uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND,
        }
    }
}

impl std::str::FromStr for FindInformationModel {
    type Err = String;

    /// `study`, `patient` or `worklist` (also `mwl`), case-insensitively.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.to_ascii_lowercase().as_str() {
            "study" | "studyroot" | "study-root" => Ok(Self::StudyRoot),
            "patient" | "patientroot" | "patient-root" => Ok(Self::PatientRoot),
            "worklist" | "mwl" | "modality-worklist" => Ok(Self::ModalityWorklist),
            _ => Err(format!(
                "unknown C-FIND information model {value:?} (expected study, patient or worklist)"
            )),
        }
    }
}

/// Performs a C-FIND with a whole Identifier data set - sequence keys allowed, as a Modality
/// Worklist query needs (`ScheduledProcedureStepSequence` > `Modality`, ...) - against
/// `destination` in the given information model, returning each match as standard (PS3.18 F.2)
/// DICOM JSON with hex keys, so sequences come back intact. Nothing is added to the Identifier: a
/// Query/Retrieve model needs its own `QueryRetrieveLevel`, and an MWL query has none.
pub fn find_scu_dataset(
    destination: &str,
    identifier: &InMemDicomObject,
    information_model: FindInformationModel,
    options: FindScuOptions,
) -> Result<Vec<String>, DimseError> {
    let keys = super::find_matching::find_query_key_paths(identifier);
    run_find(
        destination,
        information_model.sop_class_uid(),
        identifier,
        &keys,
        DicomJsonFormat::Standard,
        options,
    )
}

/// Tears down a C-FIND the caller cancelled, per the requested `mode`: `Release` sends A-RELEASE-RQ
/// and waits for A-RELEASE-RP for at most the time left before the deadline (see
/// `release_within_deadline`); `Abort` sends A-ABORT. Either way the query's
/// result is the `Cancelled` error, never a (partial) success.
fn end_cancelled_find(
    assoc: ClientAssociation<TcpStream>,
    deadline: Option<Instant>,
    logger: Option<&dyn DimseLogger>,
    mode: CancelMode,
) -> DimseError {
    match mode {
        CancelMode::Release => {
            log_event(logger, || {
                "cancelled by caller - releasing association".to_owned()
            });
            // The query's result is `Cancelled` whatever the release does; the deadline only
            // bounds how long the teardown may take.
            let _ = release_within_deadline(assoc, deadline, logger, || {
                "association released after cancellation".to_owned()
            });
        }
        CancelMode::Abort => {
            log_event(logger, || {
                "cancelled by caller - aborting association".to_owned()
            });
            let _ = assoc.abort();
        }
    }
    DimseError::Cancelled(mode)
}

/// One C-FIND exchange: associate, send `identifier` under `abstract_syntax`, collect every
/// pending match as DICOM JSON in `format` (hex keys), release. `keys` are logged (names only).
fn run_find(
    destination: &str,
    abstract_syntax: &str,
    identifier: &InMemDicomObject,
    keys: &[String],
    format: DicomJsonFormat,
    options: FindScuOptions,
) -> Result<Vec<String>, DimseError> {
    let logger = options.on_log.as_deref();
    let deadline = options.timeout.map(|timeout| Instant::now() + timeout);
    let cancel = options.cancel.as_deref();

    let warn = |message: String| {
        log_event(logger, || message.clone());
        log_event(options.on_warning.as_deref(), || message);
    };
    // The options are the Query/Retrieve models' own; a worklist's sub-item has others (PS3.4 K.5).
    let proposal = (options.negotiation != FindNegotiation::default()
        && abstract_syntax != uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND)
        .then(|| ExtendedNegotiation {
            sop_class_uid: abstract_syntax.to_owned(),
            application_info: options.negotiation.to_bytes().to_vec(),
        });
    let proposed = proposal.is_some();

    let mut assoc = establish_with_role(
        destination,
        &options.calling_ae_title,
        options.called_ae_title.as_deref(),
        options.max_pdu_length,
        &[(abstract_syntax.to_owned(), default_transfer_syntaxes())],
        None,
        proposal,
        options.timeout,
        logger,
    )?;
    if proposed {
        let agreed = assoc
            .extended_negotiations()
            .iter()
            .find(|answer| answer.sop_class_uid == abstract_syntax)
            .map(|answer| FindNegotiation::from_bytes(&answer.application_info).names(false))
            .unwrap_or_default();
        let refused: Vec<&str> = options
            .negotiation
            .names(false)
            .into_iter()
            .filter(|name| !agreed.contains(name))
            .collect();
        log_event(logger, || {
            format!(
                "extended negotiation: the peer agreed to [{}]",
                agreed.join(", ")
            )
        });
        if !refused.is_empty() {
            warn(format!(
                "the peer did not agree to {}; the query is matched without",
                refused.join(", ")
            ));
        }
    }

    let pc = assoc
        .presentation_contexts()
        .first()
        .cloned()
        .ok_or(DimseError::NoAcceptedPresentationContext)?;
    let ts = transfer_syntax(&pc.transfer_syntax)?;

    let mut identifier_data = Vec::with_capacity(128);
    identifier.write_dataset_with_ts(&mut identifier_data, ts)?;

    let command = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, abstract_syntax.to_owned()),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0020])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [1])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0x0000])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0001]),
        ),
    ]);

    // Logs query key names only, not values - an Identifier commonly carries PHI (PatientName,
    // PatientID) that a debug log shouldn't echo even at the debug tier.
    log_event(logger, || {
        format!(
            "sending C-FIND-RQ (message id 1); query key(s): [{}]",
            keys.join(", ")
        )
    });

    if let Err(error) = send_command_with_data(&mut assoc, pc.id, &command, identifier_data) {
        log_event(logger, || {
            format!("aborting association after error: {error}")
        });
        let _ = assoc.abort();
        return Err(error);
    }

    let mut matches = Vec::new();
    let mut warned = false;
    loop {
        let response = match poll_bounded(&mut assoc, deadline, None, cancel, receive_command) {
            Ok(response) => response,
            Err(DimseError::Cancelled(mode)) => {
                return Err(end_cancelled_find(assoc, deadline, logger, mode))
            }
            Err(error) => {
                log_event(logger, || {
                    format!("aborting association after error: {error}")
                });
                let _ = assoc.abort();
                return Err(error);
            }
        };
        let status = match command_status(&response) {
            Ok(status) => status,
            Err(error) => {
                log_event(logger, || {
                    format!("aborting association after error: {error}")
                });
                let _ = assoc.abort();
                return Err(error);
            }
        };

        log_event(logger, || {
            format!("received C-FIND-RSP: status=0x{status:04X}")
        });

        if status == 0x0000 {
            break;
        }
        if !is_pending_status(status) {
            log_event(logger, || {
                format!("aborting association: C-FIND-RSP failed with status 0x{status:04X}")
            });
            let _ = assoc.abort();
            return Err(DimseError::Protocol(format!(
                "C-FIND-RSP failed with status {status:#06X}"
            )));
        }

        if status == 0xFF01 && !warned {
            warned = true;
            warn(
                "the peer did not support every key of the query (status 0xFF01): the matches may be more than was \
                 asked for"
                    .to_owned(),
            );
        }

        let bytes = match poll_bounded(&mut assoc, deadline, None, cancel, read_pdata_to_end) {
            Ok(bytes) => bytes,
            Err(DimseError::Cancelled(mode)) => {
                return Err(end_cancelled_find(assoc, deadline, logger, mode))
            }
            Err(error) => {
                log_event(logger, || {
                    format!("aborting association after error: {error}")
                });
                let _ = assoc.abort();
                return Err(error);
            }
        };
        let matched = InMemDicomObject::read_dataset_with_ts(bytes.as_slice(), ts)?;
        let json = if format == DicomJsonFormat::Standard {
            super::find_matching::dataset_to_standard_json(&matched).map_err(|message| {
                DimseError::from(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    message,
                ))
            })?
        } else {
            write_dataset_as_dicom_json_with_options(
                matched,
                ts.uid(),
                DicomJsonWriteOptions {
                    key_style: DicomJsonKeyStyle::Hex,
                    format,
                    ..Default::default()
                },
            )?
        };
        matches.push(json);
    }

    let count = matches.len();
    release_within_deadline(assoc, deadline, logger, || {
        format!("association released ({count} match(es))")
    })?;
    Ok(matches)
}

/// Releases the association of a C-FIND or C-STORE within what is left of the call's absolute
/// `deadline`: the A-RELEASE-RQ write and the A-RELEASE-RP read each get the remaining time as their socket
/// timeout, so a peer that never answers the release can't hold the call past its deadline. With
/// no deadline this is `release_and_log`. A peer that acknowledges in time, or that closes or
/// misbehaves before the deadline, leaves the operation's result as it was (logged, as
/// `release_and_log` does). A release still unacknowledged when the deadline passes is
/// `AbsoluteTimeout`, which a query returns, as one that ran out of time before its final response,
/// since the caller asked for the whole exchange to finish by then. `store_scu` keeps its results:
/// they say what the peer has stored.
fn release_within_deadline(
    assoc: ClientAssociation<TcpStream>,
    deadline: Option<Instant>,
    logger: Option<&dyn DimseLogger>,
    on_success: impl FnOnce() -> String,
) -> Result<(), DimseError> {
    let Some(deadline) = deadline else {
        release_and_log(assoc, logger, on_success);
        return Ok(());
    };
    let mut assoc = assoc;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        log_event(logger, || {
            "aborting association: no time left before the deadline to release it".to_owned()
        });
        let _ = assoc.abort();
        return Err(DimseError::AbsoluteTimeout);
    }
    let stream = assoc.inner_stream();
    let timeouts = stream
        .set_read_timeout(Some(remaining))
        .and_then(|()| stream.set_write_timeout(Some(remaining)));
    if let Err(error) = timeouts {
        log_event(logger, || {
            format!("aborting association after error: {error}")
        });
        let _ = assoc.abort();
        return Err(DimseError::Io(error));
    }
    // The socket timeouts bound each read, not the release as a whole (a peer can trickle its A-RELEASE-RP a byte
    // at a time), so a watchdog shuts the socket down at the deadline; the release then fails and is reported as
    // timed out.
    let (stop_watchdog, watchdog_stop) = std::sync::mpsc::channel::<()>();
    let watchdog = stream.try_clone().ok().and_then(|socket| {
        std::thread::Builder::new()
            .name("dimse-release-deadline".to_owned())
            .spawn(move || {
                if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
                    watchdog_stop.recv_timeout(remaining)
                {
                    let _ = socket.shutdown(std::net::Shutdown::Both);
                }
            })
            .ok()
    });
    let released = assoc.release();
    drop(stop_watchdog);
    if let Some(watchdog) = watchdog {
        let _ = watchdog.join();
    }
    match released {
        Ok(()) if Instant::now() <= deadline => {
            log_event(logger, on_success);
            Ok(())
        }
        Ok(()) => {
            log_event(logger, || {
                "association release acknowledged only after the deadline".to_owned()
            });
            Err(DimseError::AbsoluteTimeout)
        }
        Err(error) if Instant::now() >= deadline => {
            log_event(logger, || {
                format!(
                    "association release not acknowledged before the deadline: {}",
                    DimseError::from(error)
                )
            });
            Err(DimseError::AbsoluteTimeout)
        }
        Err(error) => {
            log_event(logger, || {
                format!(
                    "association release failed (peer did not send a clean A-RELEASE-RP), but the \
                     operation's own result was already determined and is not affected by this: {}",
                    DimseError::from(error)
                )
            });
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------------------------
// C-MOVE
// ---------------------------------------------------------------------------------------------

/// The level a C-MOVE retrieves at (PS3.4 C.4.2.1.4, Study Root model): the whole study, one
/// series of it, or a list of instances in one series. Parses from/prints as the DICOM
/// `QueryRetrieveLevel` code string (`"STUDY"`, `"SERIES"`, `"IMAGE"`), case-insensitively.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum QueryRetrieveLevel {
    #[default]
    Study,
    Series,
    Image,
}

impl QueryRetrieveLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Study => "STUDY",
            Self::Series => "SERIES",
            Self::Image => "IMAGE",
        }
    }
}

impl fmt::Display for QueryRetrieveLevel {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl std::str::FromStr for QueryRetrieveLevel {
    type Err = DimseError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.trim().to_ascii_uppercase().as_str() {
            "STUDY" => Ok(Self::Study),
            "SERIES" => Ok(Self::Series),
            "IMAGE" => Ok(Self::Image),
            _ => Err(DimseError::InvalidMoveIdentifier(format!(
                "unknown QueryRetrieveLevel '{value}' (expected STUDY, SERIES or IMAGE)"
            ))),
        }
    }
}

pub struct MoveScuOptions {
    pub calling_ae_title: String,
    pub called_ae_title: Option<String>,
    pub max_pdu_length: u32,
    /// Absolute ceiling for the whole call - connect through release - not reset by activity
    /// (see `poll_bounded`). A peer that keeps the association alive with periodic pending
    /// C-MOVE-RSPs but never actually finishes still gets cut off once this elapses.
    pub timeout: Option<Duration>,
    /// Directory to watch for local write progress (see `StaleDataWatch`) - typically this
    /// retrieve's own cache destination (`<cachepath>/S_<studyInstanceUid>`). Both this and
    /// `stale_data_timeout` must be set for the watch to run; `None` disables it.
    pub stale_data_path: Option<PathBuf>,
    /// How long `stale_data_path` may go without a new/modified file before the connection is
    /// considered stale and aborted - independent of, and typically much shorter than, `timeout`.
    pub stale_data_timeout: Option<Duration>,
    pub on_log: Option<Box<dyn DimseLogger>>,
    /// Lets an external caller interrupt an in-progress retrieve once it's independently
    /// confirmed the study already arrived (e.g. a source PACS that pushes the instances over
    /// their own C-STORE association but never sends a terminal C-MOVE-RSP nor releases this
    /// one) - checked each `poll_bounded` tick alongside `timeout`/`stale_data_timeout`. Setting
    /// it produces a successful, `cancelled: true` result (see `move_scu`), not an error, since
    /// cancellation only happens when the data is already known to be in hand.
    pub cancel: Option<Arc<CancelSignal>>,
    /// What to retrieve: `None`/`Study` moves the whole study (the Identifier is exactly
    /// `QueryRetrieveLevel=STUDY` + `StudyInstanceUID`, as before these options existed);
    /// `Series` adds `series_instance_uid`; `Image` adds it plus `sop_instance_uids`.
    pub query_retrieve_level: Option<QueryRetrieveLevel>,
    /// Required for `Series`/`Image` retrieves; ignored for `Study`.
    pub series_instance_uid: Option<String>,
    /// Required (non-empty) for `Image` retrieves, sent as one multi-valued `SOPInstanceUID`
    /// (PS3.4 C.4.2.2.1.2, List of UID Matching); ignored otherwise.
    pub sop_instance_uids: Vec<String>,
}

/// Loose UID syntax check for retrieve keys: 1-64 characters, digits and dots only. Deliberately
/// laxer than `consistency::is_valid_uid` (no leading-zero/empty-component rule) - the UIDs come
/// from the source PACS's own C-FIND answers, and refusing a slightly non-conformant one there
/// would make that series/instance unretrievable at all. What it does catch is what would corrupt
/// the Identifier: an empty value, a `\` (which would split one UID into several), padding or
/// any other stray character.
fn check_retrieve_uid(key: &str, uid: &str) -> Result<(), DimseError> {
    let well_formed = !uid.is_empty()
        && uid.len() <= 64
        && uid
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.');
    if well_formed {
        Ok(())
    } else {
        Err(DimseError::InvalidMoveIdentifier(format!(
            "{key} '{uid}' is not a valid UID"
        )))
    }
}

/// Builds the C-MOVE Identifier for `move_scu`. A `Study` retrieve's Identifier is byte-for-byte
/// what `move_scu` always sent (its UID isn't validated, as before); `Series`/`Image` add the
/// lower-level unique keys PS3.4 C.4.2.2.1 requires at that level, validated up front so a bad
/// option fails before any association is opened.
pub(super) fn build_move_identifier(
    study_instance_uid: &str,
    level: QueryRetrieveLevel,
    series_instance_uid: Option<&str>,
    sop_instance_uids: &[String],
) -> Result<InMemDicomObject, DimseError> {
    let mut identifier = InMemDicomObject::new_empty();
    put_query_attribute(&mut identifier, "QueryRetrieveLevel", level.as_str())?;
    put_query_attribute(&mut identifier, "StudyInstanceUID", study_instance_uid)?;
    if level == QueryRetrieveLevel::Study {
        return Ok(identifier);
    }

    check_retrieve_uid("StudyInstanceUID", study_instance_uid)?;
    let series_instance_uid = series_instance_uid
        .filter(|uid| !uid.is_empty())
        .ok_or_else(|| {
            DimseError::InvalidMoveIdentifier(format!(
                "a {level}-level retrieve needs a SeriesInstanceUID"
            ))
        })?;
    check_retrieve_uid("SeriesInstanceUID", series_instance_uid)?;
    put_query_attribute(&mut identifier, "SeriesInstanceUID", series_instance_uid)?;
    if level == QueryRetrieveLevel::Series {
        return Ok(identifier);
    }

    if sop_instance_uids.is_empty() {
        return Err(DimseError::InvalidMoveIdentifier(
            "an IMAGE-level retrieve needs at least one SOPInstanceUID".to_owned(),
        ));
    }
    for uid in sop_instance_uids {
        check_retrieve_uid("SOPInstanceUID", uid)?;
    }
    identifier.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::Strs(sop_instance_uids.iter().cloned().collect()),
    ));
    Ok(identifier)
}

#[derive(Clone, Debug, Default)]
pub struct MoveScuResult {
    pub status: u16,
    pub completed: u16,
    pub failed: u16,
    pub warning: u16,
    pub remaining: u16,
    /// True when this result was produced by `options.cancel` firing rather than a terminal
    /// C-MOVE-RSP from the peer - the sub-operation counts above reflect the last pending
    /// response seen before cancellation, not a real terminal count.
    pub cancelled: bool,
    /// Which teardown verb actually produced `cancelled: true` - `None` when `cancelled` is
    /// `false` (a real terminal C-MOVE-RSP). Lets a caller/log line distinguish a graceful
    /// release from a hard abort instead of just seeing `cancelled: true` either way.
    pub cancelled_via: Option<CancelMode>,
}

/// Tears down `assoc` per the requested `mode` and builds the resulting `cancelled: true`
/// `MoveScuResult` - the shared tail of both `Cancelled` arms in `move_scu`'s response loop.
/// `Release` matches a normal successful terminal response's own teardown (a real A-RELEASE-RQ,
/// log-only on failure - see `release_and_log`). `Abort` sends A-ABORT and returns immediately
/// without waiting on the peer at all, for a caller that needs to be assured the association is
/// over as fast as possible rather than giving the peer a chance to ACK a clean release.
fn handle_move_cancelled(
    assoc: ClientAssociation<TcpStream>,
    logger: Option<&dyn DimseLogger>,
    mode: CancelMode,
    last_result: MoveScuResult,
) -> MoveScuResult {
    match mode {
        CancelMode::Release => {
            log_event(logger, || {
                "cancelled by caller - releasing association".to_owned()
            });
            release_and_log(assoc, logger, || {
                "association released after cancellation".to_owned()
            });
        }
        CancelMode::Abort => {
            log_event(logger, || {
                "cancelled by caller - aborting association".to_owned()
            });
            let _ = assoc.abort();
        }
    }
    MoveScuResult {
        cancelled: true,
        cancelled_via: Some(mode),
        status: 0,
        ..last_result
    }
}

/// Performs a C-MOVE (Study Root Query/Retrieve), asking `destination` to push
/// `study_instance_uid` - or, per `options.query_retrieve_level`, one series of it or a list of
/// its instances - to `move_destination_ae` (an AE title `destination` already knows how to
/// reach - not a socket address). Blocks until the move reaches a terminal status; returns the
/// terminal [`MoveScuResult`] regardless of whether it was success/warning/failure so the caller
/// can decide what's retryable, mirroring [`store_scu`]'s "return data, don't decide policy" shape.
pub fn move_scu(
    destination: &str,
    move_destination_ae: &str,
    study_instance_uid: &str,
    options: MoveScuOptions,
) -> Result<MoveScuResult, DimseError> {
    let level = options.query_retrieve_level.unwrap_or_default();
    let identifier = build_move_identifier(
        study_instance_uid,
        level,
        options.series_instance_uid.as_deref(),
        &options.sop_instance_uids,
    )?;
    let logger = options.on_log.as_deref();
    let deadline = options.timeout.map(|timeout| Instant::now() + timeout);
    let mut stale_watch = match (options.stale_data_path, options.stale_data_timeout) {
        (Some(path), Some(stale_after)) => Some(StaleDataWatch::new(path, stale_after)),
        _ => None,
    };
    let cancel = options.cancel.as_deref();
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;

    let mut assoc = establish(
        destination,
        &options.calling_ae_title,
        options.called_ae_title.as_deref(),
        options.max_pdu_length,
        &[(abstract_syntax.to_owned(), default_transfer_syntaxes())],
        options.timeout,
        logger,
    )?;

    let pc = assoc
        .presentation_contexts()
        .first()
        .cloned()
        .ok_or(DimseError::NoAcceptedPresentationContext)?;
    let ts = transfer_syntax(&pc.transfer_syntax)?;

    let mut identifier_data = Vec::with_capacity(128);
    identifier.write_dataset_with_ts(&mut identifier_data, ts)?;

    let command = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, abstract_syntax),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0021])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [1])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0x0000])),
        DataElement::new(
            tags::MOVE_DESTINATION,
            VR::AE,
            dicom_value!(Str, move_destination_ae),
        ),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0001]),
        ),
    ]);

    log_event(logger, || {
        match level {
        QueryRetrieveLevel::Study => {
            format!("sending C-MOVE-RQ: study {study_instance_uid} -> move destination AE {move_destination_ae}")
        }
        QueryRetrieveLevel::Series => format!(
            "sending C-MOVE-RQ: study {study_instance_uid} series {} -> move destination AE {move_destination_ae}",
            options.series_instance_uid.as_deref().unwrap_or_default()
        ),
        QueryRetrieveLevel::Image => format!(
            "sending C-MOVE-RQ: study {study_instance_uid} series {} ({} instance(s)) -> move destination AE {move_destination_ae}",
            options.series_instance_uid.as_deref().unwrap_or_default(),
            options.sop_instance_uids.len()
        ),
    }
    });

    if let Err(error) = send_command_with_data(&mut assoc, pc.id, &command, identifier_data) {
        log_event(logger, || {
            format!("aborting association after error: {error}")
        });
        let _ = assoc.abort();
        return Err(error);
    }

    // Tracks the most recent pending C-MOVE-RSP's sub-operation counts so a cancellation (which,
    // unlike every other exit from this loop, isn't triggered by anything the peer sent) can
    // still report a meaningful `MoveScuResult` instead of an all-zero default.
    let mut last_result = MoveScuResult::default();

    loop {
        let response = match poll_bounded(
            &mut assoc,
            deadline,
            stale_watch.as_mut(),
            cancel,
            receive_command,
        ) {
            Ok(response) => response,
            Err(DimseError::Cancelled(mode)) => {
                return Ok(handle_move_cancelled(assoc, logger, mode, last_result));
            }
            Err(error) => {
                log_event(logger, || {
                    format!("aborting association after error: {error}")
                });
                let _ = assoc.abort();
                return Err(error);
            }
        };
        let status = match command_status(&response) {
            Ok(status) => status,
            Err(error) => {
                log_event(logger, || {
                    format!("aborting association after error: {error}")
                });
                let _ = assoc.abort();
                return Err(error);
            }
        };

        // PS3.7 Table 9.3-5: a C-MOVE-RSP with Failure/Warning/Cancel status may carry a Type 1C
        // Identifier (Failed SOP Instance UID List) as its own P-DATA-TF following the command -
        // some SCPs (e.g. RamSoft) send this even for a Failure that fails the whole study. If we
        // don't drain it here it's still sitting on the wire when `release()` next calls
        // `receive()` expecting A-RELEASE-RP, which dcmnorm-dimse then rejects as an unexpected PDU.
        if command_has_dataset(&response) {
            match poll_bounded(
                &mut assoc,
                deadline,
                stale_watch.as_mut(),
                cancel,
                read_pdata_to_end,
            ) {
                Ok(_) => {}
                Err(DimseError::Cancelled(mode)) => {
                    return Ok(handle_move_cancelled(assoc, logger, mode, last_result));
                }
                Err(error) => {
                    log_event(logger, || {
                        format!("aborting association after error: {error}")
                    });
                    let _ = assoc.abort();
                    return Err(error);
                }
            }
        }

        let result = MoveScuResult {
            status,
            completed: command_u16(&response, tags::NUMBER_OF_COMPLETED_SUBOPERATIONS),
            failed: command_u16(&response, tags::NUMBER_OF_FAILED_SUBOPERATIONS),
            warning: command_u16(&response, tags::NUMBER_OF_WARNING_SUBOPERATIONS),
            remaining: command_u16(&response, tags::NUMBER_OF_REMAINING_SUBOPERATIONS),
            cancelled: false,
            cancelled_via: None,
        };

        log_event(logger, || {
            format!(
                "received C-MOVE-RSP: status=0x{status:04X} completed={} failed={} warning={} remaining={}",
                result.completed, result.failed, result.warning, result.remaining
            )
        });

        last_result = result.clone();

        if is_pending_status(status) {
            continue;
        }

        release_and_log(assoc, logger, || "association released".to_owned());
        return Ok(result);
    }
}

// ---------------------------------------------------------------------------------------------
// DIMSE-N: N-CREATE / N-SET / N-ACTION / N-EVENT-REPORT
// ---------------------------------------------------------------------------------------------

/// The DIMSE-N operations dcmnorm sends ([`normalized_scu`]) and answers (the SCP's
/// `ScpOptions::normalized_sop_classes`): N-CREATE and N-SET (PS3.7 10.1.5, 10.1.3), as used by
/// Modality Performed Procedure Step (PS3.4 F.7), and N-ACTION and N-EVENT-REPORT (10.1.4,
/// 10.1.1), as used by Storage Commitment (PS3.4 J.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NormalizedCommand {
    /// N-CREATE: creates an SOP instance (an MPPS in progress, for example).
    Create,
    /// N-SET: modifies an SOP instance (an MPPS completed or discontinued, for example).
    Set,
    /// N-ACTION: asks for an action on an SOP instance (a storage commitment request, for example).
    Action,
    /// N-EVENT-REPORT: tells the SCU of an event (a storage commitment result, for example). The
    /// one operation that the SCP of the SOP class sends and its SCU answers.
    EventReport,
}

impl NormalizedCommand {
    /// `"N-CREATE"`, `"N-SET"`, `"N-ACTION"` or `"N-EVENT-REPORT"`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Create => "N-CREATE",
            Self::Set => "N-SET",
            Self::Action => "N-ACTION",
            Self::EventReport => "N-EVENT-REPORT",
        }
    }

    /// The request's Command Field (0x0140 N-CREATE-RQ, 0x0120 N-SET-RQ, 0x0130 N-ACTION-RQ,
    /// 0x0100 N-EVENT-REPORT-RQ).
    pub fn request_field(self) -> u16 {
        match self {
            Self::Create => 0x0140,
            Self::Set => 0x0120,
            Self::Action => 0x0130,
            Self::EventReport => 0x0100,
        }
    }

    /// The response's Command Field: the request's with the high bit set (0x8140 N-CREATE-RSP).
    pub fn response_field(self) -> u16 {
        self.request_field() | 0x8000
    }

    /// The command for a request Command Field, if it is one of these four.
    pub fn from_request_field(field: u16) -> Option<Self> {
        match field {
            0x0140 => Some(Self::Create),
            0x0120 => Some(Self::Set),
            0x0130 => Some(Self::Action),
            0x0100 => Some(Self::EventReport),
            _ => None,
        }
    }

    /// The command elements that name the SOP class and instance: the Affected ones for N-CREATE
    /// and N-EVENT-REPORT, the Requested ones for N-SET and N-ACTION.
    pub(super) fn subject_tags(self) -> (dcmnorm_core::Tag, dcmnorm_core::Tag) {
        match self {
            Self::Create | Self::EventReport => (
                tags::AFFECTED_SOP_CLASS_UID,
                tags::AFFECTED_SOP_INSTANCE_UID,
            ),
            Self::Set | Self::Action => (
                tags::REQUESTED_SOP_CLASS_UID,
                tags::REQUESTED_SOP_INSTANCE_UID,
            ),
        }
    }

    /// The command element of the operation's type, and its name: Action Type ID (0000,1008) or
    /// Event Type ID (0000,1002). `None` for N-CREATE and N-SET, which have no type.
    pub(super) fn type_tag(self) -> Option<(dcmnorm_core::Tag, &'static str)> {
        match self {
            Self::Create | Self::Set => None,
            Self::Action => Some((tags::ACTION_TYPE_ID, "Action Type ID")),
            Self::EventReport => Some((tags::EVENT_TYPE_ID, "Event Type ID")),
        }
    }

    /// The type's key in the bindings' JSON.
    pub(super) fn type_key(self, snake_case: bool) -> Option<&'static str> {
        match (self, snake_case) {
            (Self::Create | Self::Set, _) => None,
            (Self::Action, false) => Some("actionTypeId"),
            (Self::Action, true) => Some("action_type_id"),
            (Self::EventReport, false) => Some("eventTypeId"),
            (Self::EventReport, true) => Some("event_type_id"),
        }
    }
}

impl std::str::FromStr for NormalizedCommand {
    type Err = String;

    /// `N-CREATE`, `N-SET`, `N-ACTION` or `N-EVENT-REPORT` (also without the `N` or the hyphens),
    /// case-insensitively.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.to_ascii_uppercase().replace(['-', '_'], "").as_str() {
            "NCREATE" | "CREATE" => Ok(Self::Create),
            "NSET" | "SET" => Ok(Self::Set),
            "NACTION" | "ACTION" => Ok(Self::Action),
            "NEVENTREPORT" | "EVENTREPORT" => Ok(Self::EventReport),
            _ => Err(format!(
                "unknown DIMSE-N command {value:?} (expected N-CREATE, N-SET, N-ACTION or N-EVENT-REPORT)"
            )),
        }
    }
}

/// One DIMSE-N request for [`normalized_scu`].
#[derive(Debug, Clone)]
pub struct NormalizedScuRequest {
    pub command: NormalizedCommand,
    /// Affected (N-CREATE, N-EVENT-REPORT) or Requested (N-SET, N-ACTION) SOP Class UID, e.g.
    /// Modality Performed Procedure Step `1.2.840.10008.3.1.2.3.3` or Storage Commitment Push Model
    /// `1.2.840.10008.1.20.1`. Also the presentation context's abstract syntax.
    pub sop_class_uid: String,
    /// Affected or Requested SOP Instance UID. An N-CREATE may leave it out, and the SCP then
    /// assigns one (returned in [`NormalizedScuResponse::sop_instance_uid`]); the others must name
    /// it (storage commitment has one instance for all, `1.2.840.10008.1.20.1.1`).
    pub sop_instance_uid: Option<String>,
    /// The Action Type ID of an N-ACTION or the Event Type ID of an N-EVENT-REPORT, which need it.
    /// Not used for N-CREATE and N-SET.
    pub type_id: Option<u16>,
    /// The N-CREATE Attribute List, N-SET Modification List, N-ACTION Action Information or
    /// N-EVENT-REPORT Event Information; `None` sends no data set.
    pub dataset: Option<InMemDicomObject>,
}

/// The SCP's answer to a [`NormalizedScuRequest`]: every status is a result, not an error.
#[derive(Debug, Clone)]
pub struct NormalizedScuResponse {
    /// The response's Status (0x0000 success; warnings 0x0001, 0x0107, 0x0116, 0xBxxx; anything
    /// else a failure).
    pub status: u16,
    /// The response's Affected SOP Instance UID, or the request's when the response leaves it out (an N-SET-RSP may).
    /// Checked against the request: a response about another instance, or a successful N-CREATE-RSP that names no
    /// instance when the request named none, is an error (see [`normalized_scu`]).
    pub sop_instance_uid: Option<String>,
    /// The response's data set (the attributes the SCP chose to return), if it had one.
    pub dataset: Option<InMemDicomObject>,
    /// The response's Error Comment (0000,0902), if it had one.
    pub error_comment: Option<String>,
}

pub struct NormalizedScuOptions {
    pub calling_ae_title: String,
    pub called_ae_title: Option<String>,
    pub max_pdu_length: u32,
    /// Absolute ceiling for the whole call - connect through release - not reset by activity
    /// (see `poll_bounded`).
    pub timeout: Option<Duration>,
    pub on_log: Option<Box<dyn DimseLogger>>,
    /// Lets an external caller interrupt the exchange; it then ends with
    /// `Err(DimseError::Cancelled(_))`.
    pub cancel: Option<Arc<CancelSignal>>,
    /// Transfer syntaxes proposed for the request's presentation context, in order of
    /// preference; empty proposes Explicit VR Little Endian and Implicit VR Little Endian.
    pub transfer_syntaxes: Vec<String>,
}

impl Default for NormalizedScuOptions {
    fn default() -> Self {
        Self {
            calling_ae_title: "DCMNORM".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: None,
            on_log: None,
            cancel: None,
            transfer_syntaxes: Vec::new(),
        }
    }
}

fn command_str_value(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<String> {
    command
        .element(tag)
        .ok()
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim_end_matches(['\0', ' ']).trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Sends one N-CREATE-RQ, N-SET-RQ, N-ACTION-RQ or N-EVENT-REPORT-RQ to `destination`
/// ("host:port") on an association of its own, and returns the SCP's response: its Status (a failure status is a result here, not an
/// error), Affected SOP Instance UID, data set and Error Comment. Errors are for the exchange
/// itself: no association, no accepted presentation context for the SOP class, a response that
/// isn't the matching response to this request (another command, message id, SOP class or
/// SOP instance, or a successful N-CREATE-RSP without the UID the SCP assigned), a timeout or a
/// cancel before the response. Once the response is in, a release that is late or fails is only
/// logged: the response is returned, as the peer has already acted on the request. A cancel or
/// deadline that has passed before anything is sent sends nothing.
///
/// An N-EVENT-REPORT comes from the SCP of its SOP class, so its association proposes that role for
/// this side (SCU role 0, SCP role 1; PS3.7 D.3.3.4). A peer that turns the role down is an error.
/// One that accepts the presentation context but doesn't answer the proposal still gets the request,
/// and that is logged: by the standard the role is then not agreed, but such peers do take the report.
pub fn normalized_scu(
    destination: &str,
    request: &NormalizedScuRequest,
    options: NormalizedScuOptions,
) -> Result<NormalizedScuResponse, DimseError> {
    let command_name = request.command.name();
    let sop_instance_uid = request
        .sop_instance_uid
        .as_deref()
        .map(str::trim)
        .filter(|uid| !uid.is_empty());
    if request.command != NormalizedCommand::Create && sop_instance_uid.is_none() {
        let kind = match request.command {
            NormalizedCommand::EventReport => "Affected",
            _ => "Requested",
        };
        return Err(DimseError::Protocol(format!(
            "an {command_name}-RQ needs the {kind} SOP Instance UID"
        )));
    }
    let type_element = match (request.command.type_tag(), request.type_id) {
        (None, _) => None,
        (Some((tag, name)), Some(id)) => Some((tag, name, id)),
        (Some((_, name)), None) => {
            return Err(DimseError::Protocol(format!(
                "an {command_name}-RQ needs the {name}"
            )))
        }
    };
    let logger = options.on_log.as_deref();
    let deadline = options.timeout.map(|timeout| Instant::now() + timeout);
    let cancel = options.cancel.as_deref();
    let transfer_syntaxes = if options.transfer_syntaxes.is_empty() {
        default_transfer_syntaxes()
    } else {
        options.transfer_syntaxes.clone()
    };

    let role = (request.command == NormalizedCommand::EventReport).then(|| RoleSelection {
        sop_class_uid: request.sop_class_uid.clone(),
        scu_role: false,
        scp_role: true,
    });
    let mut assoc = establish_with_role(
        destination,
        &options.calling_ae_title,
        options.called_ae_title.as_deref(),
        options.max_pdu_length,
        &[(request.sop_class_uid.clone(), transfer_syntaxes)],
        role,
        None,
        options.timeout,
        logger,
    )?;

    let result = (|| -> Result<NormalizedScuResponse, DimseError> {
        let pc = assoc
            .presentation_contexts()
            .first()
            .cloned()
            .ok_or(DimseError::NoAcceptedPresentationContext)?;
        let ts = transfer_syntax(&pc.transfer_syntax)?;

        if request.command == NormalizedCommand::EventReport {
            match assoc
                .role_selections()
                .iter()
                .find(|role| role.sop_class_uid == request.sop_class_uid)
            {
                Some(role) if role.scp_role => {}
                Some(_) => {
                    return Err(DimseError::Protocol(format!(
                    "the peer refused the SCP role for SOP class {}, which an {command_name} needs",
                    request.sop_class_uid
                )))
                }
                None => log_event(logger, || {
                    format!(
                        "the peer did not answer the proposed SCP role for SOP class {}; sending the {command_name} anyway",
                        request.sop_class_uid
                    )
                }),
            }
        }

        let (class_tag, instance_tag) = request.command.subject_tags();
        let mut elements = vec![
            DataElement::new(
                class_tag,
                VR::UI,
                dicom_value!(Str, request.sop_class_uid.clone()),
            ),
            DataElement::new(
                tags::COMMAND_FIELD,
                VR::US,
                dicom_value!(U16, [request.command.request_field()]),
            ),
            DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [1])),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(
                    U16,
                    [if request.dataset.is_some() {
                        0x0000
                    } else {
                        0x0101
                    }]
                ),
            ),
        ];
        if let Some(uid) = sop_instance_uid {
            elements.push(DataElement::new(
                instance_tag,
                VR::UI,
                dicom_value!(Str, uid.to_owned()),
            ));
        }
        if let Some((tag, _, id)) = type_element {
            elements.push(DataElement::new(tag, VR::US, dicom_value!(U16, [id])));
        }
        let command = InMemDicomObject::command_from_element_iter(elements);

        log_event(logger, || {
            format!(
                "sending {command_name}-RQ (message id 1): SOP class {}, SOP instance {}{}",
                request.sop_class_uid,
                sop_instance_uid.unwrap_or("<to be assigned>"),
                type_element
                    .map(|(_, name, id)| format!(", {name} {id}"))
                    .unwrap_or_default()
            )
        });
        // Nothing is sent once the caller cancelled or the deadline passed: the peer must not act on a request whose
        // answer the caller would never see.
        check_send_limits(deadline, cancel)?;
        match &request.dataset {
            Some(dataset) => {
                let mut data = Vec::with_capacity(512);
                dataset.write_dataset_with_ts(&mut data, ts)?;
                check_send_limits(deadline, cancel)?;
                send_command_with_data(&mut assoc, pc.id, &command, data)?;
            }
            None => send_command(&mut assoc, pc.id, &command)?,
        }

        let response = poll_bounded(&mut assoc, deadline, None, cancel, receive_command)?;
        let field = command_u16(&response, tags::COMMAND_FIELD);
        if field != request.command.response_field() {
            return Err(DimseError::Protocol(format!(
                "expected {command_name}-RSP (0x{:04X}), received command field 0x{field:04X}",
                request.command.response_field()
            )));
        }
        let responded_to = command_u16(&response, tags::MESSAGE_ID_BEING_RESPONDED_TO);
        if responded_to != 1 {
            return Err(DimseError::Protocol(format!(
                "{command_name}-RSP answers message id {responded_to}, not 1"
            )));
        }
        let status = command_status(&response)?;
        let dataset = if command_has_dataset(&response) {
            let bytes = poll_bounded(&mut assoc, deadline, None, cancel, read_pdata_to_end)?;
            Some(InMemDicomObject::read_dataset_with_ts(
                bytes.as_slice(),
                ts,
            )?)
        } else {
            None
        };
        log_event(logger, || {
            format!("received {command_name}-RSP: status=0x{status:04X}")
        });
        let response_instance_uid = command_str_value(&response, tags::AFFECTED_SOP_INSTANCE_UID);
        check_normalized_response_subject(
            request.command,
            &request.sop_class_uid,
            sop_instance_uid,
            status,
            command_str_value(&response, tags::AFFECTED_SOP_CLASS_UID).as_deref(),
            response_instance_uid.as_deref(),
        )?;
        Ok(NormalizedScuResponse {
            status,
            sop_instance_uid: response_instance_uid.or_else(|| sop_instance_uid.map(str::to_owned)),
            dataset,
            error_comment: command_str_value(&response, tags::ERROR_COMMENT),
        })
    })();

    match result {
        Ok(response) => {
            // The peer has acted on the request: its answer (an assigned UID above all) is returned even if the release
            // is late or fails, as in `store_scu`; the caller could not get it back any other way.
            let _ = release_within_deadline(assoc, deadline, logger, || {
                "association released".to_owned()
            });
            Ok(response)
        }
        Err(DimseError::Cancelled(mode)) => Err(end_cancelled_find(assoc, deadline, logger, mode)),
        Err(error) => {
            log_event(logger, || {
                format!("aborting association after error: {error}")
            });
            let _ = assoc.abort();
            Err(error)
        }
    }
}

/// Whether a success or warning status (PS3.7 C.4, 10.1): anything but a failure.
fn is_normalized_success_or_warning(status: u16) -> bool {
    matches!(status, 0x0000 | 0x0001 | 0x0107 | 0x0116 | 0xB000..=0xBFFF)
}

/// Checks that a DIMSE-N response is about the request's SOP instance (PS3.7 10.1.5.1, 10.1.3.1): its Affected
/// SOP Class UID, when present, is the request's; its Affected SOP Instance UID, when present, is the one the request
/// named; and a successful N-CREATE without an instance UID of the request's own names the one the SCP assigned (the
/// response must carry it then, and without it the instance could never be set). A response that fails these is a
/// protocol error rather than a result.
fn check_normalized_response_subject(
    command: NormalizedCommand,
    request_class: &str,
    request_instance: Option<&str>,
    status: u16,
    response_class: Option<&str>,
    response_instance: Option<&str>,
) -> Result<(), DimseError> {
    let name = command.name();
    if let Some(class) = response_class {
        if class != request_class {
            return Err(DimseError::Protocol(format!(
                "{name}-RSP names SOP class {class}, not the requested {request_class}"
            )));
        }
    }
    match (request_instance, response_instance) {
        (Some(requested), Some(answered)) if requested != answered => {
            Err(DimseError::Protocol(format!(
                "{name}-RSP names SOP instance {answered}, not the requested {requested}"
            )))
        }
        (None, None)
            if command == NormalizedCommand::Create
                && is_normalized_success_or_warning(status) =>
        {
            Err(DimseError::Protocol(format!(
                "{name}-RSP status 0x{status:04X} names no Affected SOP Instance UID for the instance the SCP created"
            )))
        }
        _ => Ok(()),
    }
}

/// Parses a binding's DIMSE-N SCU request JSON: `{"command":"N-CREATE"|"N-SET"|"N-ACTION"|
/// "N-EVENT-REPORT","sopClassUid":...,"sopInstanceUid"?:...,"actionTypeId"?:1,"eventTypeId"?:1,
/// "dataset"?:{standard DICOM JSON}}` (Python's `sop_class_uid`, `sop_instance_uid`,
/// `action_type_id` and `event_type_id` are read too). An N-ACTION needs `actionTypeId`, an
/// N-EVENT-REPORT `eventTypeId`; either is an error with another command. A `dataset` that is absent or `null` sends no data set; `{}`
/// sends an empty one.
pub fn normalized_scu_request_from_json(json: &str) -> Result<NormalizedScuRequest, String> {
    let value = super::json::parse_json(json)
        .map_err(|e| format!("the request must be a JSON object: {e}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "the request must be a JSON object".to_owned())?;
    let field = |camel: &str, snake: &str| {
        object
            .get(camel)
            .filter(|value| !value.is_null())
            .or_else(|| object.get(snake).filter(|value| !value.is_null()))
    };
    let text = |camel: &str, snake: &str| -> Result<Option<String>, String> {
        match field(camel, snake) {
            None => Ok(None),
            Some(serde_json::Value::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(format!("{camel} must be a string")),
        }
    };
    let command = text("command", "command")?
        .ok_or_else(|| {
            "the request needs a command (N-CREATE, N-SET, N-ACTION or N-EVENT-REPORT)".to_owned()
        })?
        .parse::<NormalizedCommand>()?;
    let sop_class_uid = text("sopClassUid", "sop_class_uid")?
        .filter(|uid| !uid.trim().is_empty())
        .ok_or_else(|| "the request needs a sopClassUid".to_owned())?;
    let sop_instance_uid =
        text("sopInstanceUid", "sop_instance_uid")?.filter(|uid| !uid.trim().is_empty());
    let mut type_id = None;
    for of in [NormalizedCommand::Action, NormalizedCommand::EventReport] {
        let (Some(camel), Some(snake)) = (of.type_key(false), of.type_key(true)) else {
            continue;
        };
        match field(camel, snake) {
            None if of == command => return Err(format!("an {} needs {camel}", of.name())),
            None => {}
            Some(_) if of != command => {
                return Err(format!(
                    "{camel} is for {}, not {}",
                    of.name(),
                    command.name()
                ))
            }
            Some(value) => {
                type_id = Some(
                    value
                        .as_u64()
                        .and_then(|id| u16::try_from(id).ok())
                        .ok_or_else(|| format!("{camel} must be a 16-bit number"))?,
                )
            }
        }
    }
    let dataset = match field("dataset", "dataset") {
        None => None,
        Some(value @ serde_json::Value::Object(_)) => Some(
            super::find_matching::dataset_from_standard_json(&value.to_string())
                .map_err(|e| format!("dataset: {e}"))?,
        ),
        Some(_) => return Err("dataset must be a DICOM JSON object".to_owned()),
    };
    Ok(NormalizedScuRequest {
        command,
        sop_class_uid: sop_class_uid.trim().to_owned(),
        sop_instance_uid: sop_instance_uid.map(|uid| uid.trim().to_owned()),
        type_id,
        dataset,
    })
}

/// A [`NormalizedScuResponse`] as a JSON object for a binding: `status`, `sopInstanceUid` (or
/// `null`), `dataset` (standard DICOM JSON, `{}` when the response had none) and `errorComment`
/// (or `null`); snake_case keys for Python.
pub fn normalized_scu_response_json(
    response: &NormalizedScuResponse,
    snake_case: bool,
) -> Result<String, String> {
    let dataset = match &response.dataset {
        Some(dataset) => {
            super::json::parse_json(&super::find_matching::dataset_to_standard_json(dataset)?)
                .map_err(|e| e.to_string())?
        }
        None => serde_json::Value::Object(serde_json::Map::new()),
    };
    let (instance_key, comment_key) = if snake_case {
        ("sop_instance_uid", "error_comment")
    } else {
        ("sopInstanceUid", "errorComment")
    };
    let mut object = serde_json::Map::new();
    object.insert("status".to_owned(), response.status.into());
    object.insert(
        instance_key.to_owned(),
        response.sop_instance_uid.clone().into(),
    );
    object.insert("dataset".to_owned(), dataset);
    object.insert(
        comment_key.to_owned(),
        response.error_comment.clone().into(),
    );
    serde_json::to_string(&serde_json::Value::Object(object)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use dcmnorm_dimse::pdu::PresentationContextResultReason;

    const US_MULTI_FRAME: &str = "1.2.840.10008.5.1.4.1.1.3.1";
    const JPEG_2000: &str = "1.2.840.10008.1.2.4.90";
    const MPEG_2: &str = "1.2.840.10008.1.2.4.100";
    const H264: &str = "1.2.840.10008.1.2.4.102";
    const HTJ2K: &str = "1.2.840.10008.1.2.4.201";
    #[cfg(feature = "video-codec")]
    const HEVC: &str = "1.2.840.10008.1.2.4.107";

    #[test]
    fn a_query_value_is_read_by_vr() {
        let query = |key: &str, value: &str| {
            build_identifier(&HashMap::from([(key.to_owned(), value.to_owned())]))
        };
        let value = |object: &InMemDicomObject, tag| {
            object
                .element(tag)
                .unwrap()
                .value()
                .primitive()
                .unwrap()
                .clone()
        };
        let rows = query("Rows", "512").unwrap();
        assert_eq!(value(&rows, tags::ROWS), PrimitiveValue::from(512_u16));
        let any = query("Rows", "").unwrap();
        assert_eq!(value(&any, tags::ROWS), PrimitiveValue::Empty);
        let name = query("PatientName", "A*").unwrap();
        assert_eq!(value(&name, tags::PATIENT_NAME), PrimitiveValue::from("A*"));
        assert!(query("ReferencedStudySequence", "").is_ok());
        for (key, text) in [("Rows", "abc"), ("ReferencedStudySequence", "1")] {
            let error = query(key, text).unwrap_err();
            assert!(matches!(error, DimseError::InvalidQueryValue(_)), "{error}");
            assert!(error.to_string().contains(key), "{error}");
        }
    }

    fn store_file(uid: &str) -> StoreFile {
        StoreFile {
            path: PathBuf::new(),
            sop_class_uid: US_MULTI_FRAME.to_owned(),
            sop_instance_uid: "1.2.3".to_owned(),
            transfer_syntax_uid: uid.to_owned(),
            raw_part10_passthrough_ok: true,
        }
    }

    fn contexts(accepted: &[&str]) -> Vec<PresentationContextNegotiated> {
        accepted
            .iter()
            .enumerate()
            .map(|(n, uid)| PresentationContextNegotiated {
                id: 2 * n as u8 + 1,
                reason: PresentationContextResultReason::Acceptance,
                transfer_syntax: (*uid).to_owned(),
                abstract_syntax: US_MULTI_FRAME.to_owned(),
            })
            .collect()
    }

    fn chosen(file: &str, accepted: &[&str]) -> Option<String> {
        let negotiated = contexts(accepted);
        let (pc, _) =
            select_store_presentation_context(&store_file(file), &negotiated, false).ok()?;
        Some(pc.transfer_syntax.clone())
    }

    /// Another file's video context is no place for an image: it would become lossy, or be refused
    /// and take the association with it.
    #[test]
    fn a_file_is_never_turned_into_video() {
        let (explicit, implicit) = (
            uids::EXPLICIT_VR_LITTLE_ENDIAN,
            uids::IMPLICIT_VR_LITTLE_ENDIAN,
        );
        for file in [JPEG_2000, H264] {
            for video in [MPEG_2, "1.2.840.10008.1.2.4.101"] {
                assert_eq!(chosen(file, &[video, implicit]).unwrap(), implicit);
                assert_eq!(chosen(file, &[video]), None);
            }
        }
        // Uncompressed goes before what is only encodable, and what keeps the pixels before JPEG.
        let jpeg = "1.2.840.10008.1.2.4.50";
        assert_eq!(chosen(JPEG_2000, &[jpeg, HTJ2K]).unwrap(), HTJ2K);
        assert_eq!(
            chosen(JPEG_2000, &[jpeg, HTJ2K, explicit]).unwrap(),
            explicit
        );
        // A video never loses any more on its way.
        for video in [MPEG_2, H264, "1.2.840.10008.1.2.4.107"] {
            assert_eq!(chosen(video, &[jpeg, HTJ2K]).unwrap(), HTJ2K);
            assert_eq!(chosen(video, &[jpeg]), None);
        }
        assert_eq!(chosen(MPEG_2, &[jpeg, explicit]).unwrap(), explicit);
        assert_eq!(chosen(JPEG_2000, &[MPEG_2, jpeg]).unwrap(), jpeg);
        // A video goes as it is where it can.
        assert_eq!(chosen(MPEG_2, &[explicit, MPEG_2]).unwrap(), MPEG_2);
        assert_eq!(chosen(H264, &[explicit, H264]).unwrap(), H264);
    }

    /// Whatever the peer accepted for other files of the same SOP class.
    #[test]
    fn with_never_transcode_only_the_own_transfer_syntax_will_do() {
        let (explicit, implicit) = (
            uids::EXPLICIT_VR_LITTLE_ENDIAN,
            uids::IMPLICIT_VR_LITTLE_ENDIAN,
        );
        let chosen = |file: &str, accepted: &[&str]| {
            let negotiated = contexts(accepted);
            select_store_presentation_context(&store_file(file), &negotiated, true)
                .ok()
                .map(|(pc, _)| pc.transfer_syntax.clone())
        };
        for file in [explicit, JPEG_2000, H264] {
            assert_eq!(chosen(file, &[implicit, HTJ2K]), None);
            assert_eq!(chosen(file, &[implicit, file]).unwrap(), file);
        }
    }

    /// NumberOfFrames is only what the file claims, and the index of the stream knows it. What cannot
    /// be read is no long video.
    #[cfg(feature = "video-codec")]
    #[test]
    fn a_claimed_length_never_refuses_a_video() {
        let read = |name: &str| {
            let files = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("test/files/video");
            read_dicom_file(files.join(name)).unwrap()
        };
        let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
        let instead = |object: &_, file: &str, accepted: &[&str]| {
            let negotiated = contexts(accepted);
            match context_for_long_video(object, &store_file(file), &negotiated) {
                Ok(context) => context.map(|(_, ts)| ts.uid()),
                Err(_) => panic!("refused"),
            }
        };
        let both = [explicit, HTJ2K];
        let mut videos = vec![("mpeg2/ipb_closed.dcm", MPEG_2)];
        if cfg!(feature = "video-h264") {
            videos.push(("h264/h264_small.dcm", H264));
        }
        if cfg!(feature = "video-hevc") {
            videos.push(("hevc/hevc_small.dcm", HEVC));
        }
        for (name, uid) in videos {
            let mut video = read(name);
            video.put_str(tags::NUMBER_OF_FRAMES, VR::IS, "99999999");
            assert_eq!(
                instead(&video, uid, &both),
                None,
                "{name}: the stream knows better"
            );
        }
        let mut broken = read("mpeg2/ipb_closed.dcm");
        broken.put_str(tags::NUMBER_OF_FRAMES, VR::IS, "99999999");
        broken.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            dcmnorm_core::value::PixelFragmentSequence::new(Vec::<u32>::new(), vec![vec![7u8; 64]]),
        ));
        assert_eq!(instead(&broken, MPEG_2, &both), None);
    }
}
