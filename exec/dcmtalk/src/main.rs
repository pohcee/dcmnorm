use std::collections::HashMap;
use std::io::{self};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use clap::{ArgAction, Args, CommandFactory, FromArgMatches, Parser, Subcommand};
use dcmnorm::dicom_io::{
    dataset_from_standard_json, echo_scu, find_scu, find_scu_dataset, identifier_from_query_keys,
    move_scu, normalized_scu, normalized_scu_response_json, start_scp, store_scu, DimseLogger,
    EchoScuOptions, FindInformationModel, FindNegotiation, FindScuOptions, MoveScuOptions,
    MoveScuResult, NormalizedCommand, NormalizedScuOptions, NormalizedScuRequest,
    QueryRetrieveLevel, ScpHandlers, ScpOptions, StoreRefusal, StoreScuOptions, StoreScuResult,
};
use sha2::{Digest, Sha256};

/// Classic DICOM default proposed/accepted PDU length, matching dcmtk's SCU tools' own default.
const DEFAULT_SCU_MAX_PDU: u32 = 16_384;
/// Matches `ScpOptions::default()`'s own max PDU length.
const DEFAULT_SCP_MAX_PDU: u32 = 262_144;
const DEFAULT_SCP_IDLE_TIMEOUT_SECS: u64 = 300;
const DEFAULT_AE_TITLE: &str = "DCMTALK";

#[derive(Parser)]
#[command(name = "dcmtalk")]
#[command(
    about = "DICOM network (DIMSE) client/server: verify, send, query, retrieve, and receive"
)]
#[command(
    long_about = "A DIMSE command-line tool covering the same ground as dcmtk's echoscu/storescu/findscu/movescu/storescp, built on dcmnorm's native (non-dcmtk) DICOM Upper Layer implementation. Every subcommand accepts --verbose to log association negotiation, presentation contexts, and each DIMSE command/response exchanged."
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// C-ECHO SCU: verify connectivity to a DICOM peer
    Echoscu(EchoscuArgs),
    /// C-STORE SCU: send DICOM file(s)/director(ies) to a peer
    Storescu(StorescuArgs),
    /// C-FIND SCU: query a peer's studies (Study Root Query/Retrieve)
    Findscu(FindscuArgs),
    /// C-MOVE SCU: ask a peer to push a study to another AE title it knows
    Movescu(MovescuArgs),
    /// N-CREATE SCU: create a SOP instance, e.g. a Modality Performed Procedure Step IN PROGRESS
    Ncreatescu(NormalizedArgs),
    /// N-SET SCU: modify a SOP instance, e.g. set a Modality Performed Procedure Step COMPLETED
    Nsetscu(NormalizedArgs),
    /// DICOM storage SCP: accept associations and receive C-STORE'd instances
    Storescp(StorescpArgs),
}

/// Modality Performed Procedure Step SOP Class.
const MPPS_SOP_CLASS: &str = "1.2.840.10008.3.1.2.3.3";

#[derive(Args)]
struct NormalizedArgs {
    #[command(flatten)]
    common: ScuCommonArgs,

    /// SOP Class UID (Affected for N-CREATE, Requested for N-SET); default Modality Performed
    /// Procedure Step
    #[arg(long = "sop-class", value_name = "UID", default_value = MPPS_SOP_CLASS)]
    sop_class: String,

    /// SOP Instance UID (Affected for N-CREATE, Requested for N-SET). An N-CREATE without one lets
    /// the peer assign it; an N-SET needs it.
    #[arg(long = "sop-instance", value_name = "UID")]
    sop_instance: Option<String>,

    /// The Attribute List (N-CREATE) or Modification List (N-SET) as a standard DICOM JSON file
    /// (`-` reads standard input); without it no data set is sent
    #[arg(long = "dataset", value_name = "FILE")]
    dataset: Option<PathBuf>,

    /// Transfer syntax UID to propose for the data set (repeatable, in order of preference);
    /// default Explicit VR Little Endian then Implicit VR Little Endian
    #[arg(long = "transfer-syntax", value_name = "UID", action = ArgAction::Append)]
    transfer_syntaxes: Vec<String>,

    /// Our advertised max PDU length
    #[arg(long = "max-pdu", default_value_t = DEFAULT_SCU_MAX_PDU)]
    max_pdu: u32,
}

#[derive(Args)]
struct ScuCommonArgs {
    /// Peer address as HOST:PORT
    destination: String,

    /// Our AE title (Calling AE)
    #[arg(long = "calling-aet", short = 'a', default_value = DEFAULT_AE_TITLE)]
    calling_ae: String,

    /// Peer's AE title (Called AE), if it requires one to match
    #[arg(long = "called-aet", short = 'c')]
    called_ae: Option<String>,

    /// Absolute timeout in seconds for the whole operation (connect through release)
    #[arg(long)]
    timeout: Option<u64>,

    /// Log association negotiation, presentation contexts, and each DIMSE command/response to stderr
    #[arg(long, short = 'v', action = ArgAction::SetTrue)]
    verbose: bool,
}

#[derive(Args)]
struct EchoscuArgs {
    #[command(flatten)]
    common: ScuCommonArgs,
}

#[derive(Args)]
struct StorescuArgs {
    #[command(flatten)]
    common: ScuCommonArgs,

    /// DICOM file(s) or director(ies) to send (directories are scanned recursively)
    #[arg(required = true, num_args = 1..)]
    files: Vec<PathBuf>,

    /// Our advertised max PDU length
    #[arg(long = "max-pdu", default_value_t = DEFAULT_SCU_MAX_PDU)]
    max_pdu: u32,

    /// Send each file only in its own transfer syntax; one that the peer doesn't accept in it is
    /// reported as failed, and the others are still sent
    #[arg(long, action = ArgAction::SetTrue)]
    never_transcode: bool,
}

#[derive(Args)]
struct FindscuArgs {
    #[command(flatten)]
    common: ScuCommonArgs,

    /// Query key as KEY=VALUE (match) or bare KEY (return key, universal match). Repeatable. A value can have
    /// wildcards (PatientName=SMI*), be a list (ModalitiesInStudy=CT\\PT) or a date or time range
    /// (StudyDate=20261201-20261203, 20261201-, -20261203).
    /// With --worklist a key can reach into a sequence: ScheduledProcedureStepSequence>Modality=CT,
    /// or dcmtk's (0040,0100)[0].(0008,0060)=CT.
    #[arg(short = 'k', long = "key", action = ArgAction::Append, value_name = "KEY[=VALUE]")]
    keys: Vec<String>,

    /// Query a Modality Worklist (1.2.840.10008.5.1.4.31) instead of Study Root; each match prints as
    /// standard DICOM JSON, sequences included
    #[arg(short = 'W', long = "worklist", conflicts_with = "model")]
    worklist: bool,

    /// Information model to query: study (Study Root), patient (Patient Root; also has the PATIENT level) or worklist
    /// (as -W). Other levels: -k QueryRetrieveLevel=SERIES. patient and worklist print standard DICOM JSON
    #[arg(
        long = "model",
        value_name = "study|patient|worklist",
        default_value = "study"
    )]
    model: FindInformationModel,

    /// Propose an option of the query to the peer, with a warning if it doesn't agree (repeatable):
    /// combined-date-time (StudyDate and StudyTime ranges are one range), relational, fuzzy-names, timezone,
    /// enhanced-multi-frame, empty-value, multiple-value
    #[arg(long = "negotiate", value_name = "OPTION", action = ArgAction::Append)]
    negotiate: Vec<String>,

    /// Our advertised max PDU length
    #[arg(long = "max-pdu", default_value_t = DEFAULT_SCU_MAX_PDU)]
    max_pdu: u32,
}

#[derive(Args)]
struct MovescuArgs {
    #[command(flatten)]
    common: ScuCommonArgs,

    /// AE title to move the study to (must already be known to the peer)
    move_destination_ae: String,

    /// StudyInstanceUID to retrieve
    study_instance_uid: String,

    /// QueryRetrieveLevel: STUDY (the whole study), SERIES (needs --series-uid) or IMAGE (needs
    /// --series-uid and at least one --sop-uid)
    #[arg(
        long = "level",
        default_value = "STUDY",
        value_name = "STUDY|SERIES|IMAGE"
    )]
    level: String,

    /// SeriesInstanceUID to retrieve (SERIES/IMAGE level)
    #[arg(long = "series-uid", value_name = "UID")]
    series_uid: Option<String>,

    /// SOPInstanceUID to retrieve (IMAGE level). Repeatable; all are sent as one UID list.
    #[arg(long = "sop-uid", action = ArgAction::Append, value_name = "UID")]
    sop_uids: Vec<String>,

    /// Our advertised max PDU length
    #[arg(long = "max-pdu", default_value_t = DEFAULT_SCU_MAX_PDU)]
    max_pdu: u32,
}

#[derive(Args)]
struct StorescpArgs {
    /// Port to listen on (0 picks an ephemeral port)
    port: u16,

    /// Our AE title
    #[arg(long = "ae-title", short = 'a', default_value = DEFAULT_AE_TITLE)]
    ae_title: String,

    /// Directory to write received instances under (as S_<StudyInstanceUID>/<Modality>_<SOPInstanceUID>.dcm;
    /// characters that aren't file-name safe become `_`, a changed UID gets a short hash suffix)
    #[arg(long = "cache-path", default_value = ".")]
    cache_path: PathBuf,

    /// Our advertised max PDU length
    #[arg(long = "max-pdu", default_value_t = DEFAULT_SCP_MAX_PDU)]
    max_pdu: u32,

    /// How long (seconds) an established association may sit idle before being dropped
    #[arg(long = "idle-timeout", default_value_t = DEFAULT_SCP_IDLE_TIMEOUT_SECS)]
    idle_timeout: u64,

    /// Optional target transfer syntax UID for on-the-fly streaming transcoding of received images
    /// directly to disk (e.g. 1.2.840.10008.1.2.4.201 for HTJ2K Lossless)
    #[arg(long = "transfer-syntax", value_name = "UID")]
    transfer_syntax: Option<String>,

    /// Attributes that a received instance must have, by DICOM keyword, comma-separated; one that lacks any is refused
    /// (status 0xC000). `none` stores whatever comes. Default: StudyInstanceUID,SeriesInstanceUID,SOPInstanceUID, but only
    /// SOPInstanceUID for objects that belong to no patient (hanging protocols, color palettes, ...)
    #[arg(long = "required-attributes", value_name = "KEYWORDS")]
    required_attributes: Option<String>,

    /// Log association negotiation, presentation contexts, and each DIMSE command/response to stderr
    #[arg(long, short = 'v', action = ArgAction::SetTrue)]
    verbose: bool,
}

struct StderrLogger;

impl DimseLogger for StderrLogger {
    fn log(&self, message: String) {
        eprintln!("[dcmtalk] {message}");
    }
}

/// What may make a result other than what was asked for: shown without `--verbose` too.
struct WarningLogger;

impl DimseLogger for WarningLogger {
    fn log(&self, message: String) {
        eprintln!("warning: {message}");
    }
}

fn logger_box(verbose: bool) -> Option<Box<dyn DimseLogger>> {
    if verbose {
        Some(Box::new(StderrLogger))
    } else {
        None
    }
}

fn logger_arc(verbose: bool) -> Option<Arc<dyn DimseLogger>> {
    if verbose {
        Some(Arc::new(StderrLogger))
    } else {
        None
    }
}

fn main() {
    let version_with_hash = cli_version_with_binary_hash();
    let version_static: &'static str = Box::leak(version_with_hash.into_boxed_str());
    let matches = Cli::command().version(version_static).get_matches();
    let cli = Cli::from_arg_matches(&matches).expect("clap generated invalid matches");

    if let Err(error) = run(cli.command) {
        eprintln!("dcmtalk: {error}");
        std::process::exit(1);
    }
}

fn cli_version_with_binary_hash() -> String {
    let base_version = env!("CARGO_PKG_VERSION");
    match running_binary_sha256_prefix(12) {
        Some(hash_prefix) => format!("{base_version}-{hash_prefix}"),
        None => base_version.to_string(),
    }
}

fn running_binary_sha256_prefix(prefix_len: usize) -> Option<String> {
    let exe_path = std::env::current_exe().ok()?;
    let exe_bytes = std::fs::read(exe_path).ok()?;

    let mut hasher = Sha256::new();
    hasher.update(&exe_bytes);
    let digest = hasher.finalize();

    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        write!(&mut hex, "{byte:02x}").ok()?;
    }

    Some(hex.chars().take(prefix_len).collect())
}

fn run(command: Command) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        Command::Echoscu(args) => run_echoscu(args),
        Command::Storescu(args) => run_storescu(args),
        Command::Findscu(args) => run_findscu(args),
        Command::Movescu(args) => run_movescu(args),
        Command::Ncreatescu(args) => run_normalized(NormalizedCommand::Create, args),
        Command::Nsetscu(args) => run_normalized(NormalizedCommand::Set, args),
        Command::Storescp(args) => run_storescp(args),
    }
}

/// PS3.7 Annex C status codes worth naming for a human reading CLI output; anything else is just
/// shown as hex. Not exhaustive - every peer's specific failure statuses aren't worth enumerating
/// here when the hex code plus the peer's own log is what actually diagnoses it.
fn status_description(status: u16) -> &'static str {
    match status {
        0x0000 => "Success",
        0xFF00 | 0xFF01 => "Pending",
        0xFE00 => "Cancel",
        0xA701 | 0xA702 => "Refused: Out of Resources",
        0xA801 => "Move Destination Unknown",
        0xA900 => "Identifier Does Not Match SOP Class",
        0xC000..=0xCFFF => "Unable to Process",
        0xB000..=0xBFFF => "Warning",
        _ => "Failure",
    }
}

fn other_error(message: impl Into<String>) -> Box<dyn std::error::Error> {
    io::Error::other(message.into()).into()
}

fn run_echoscu(args: EchoscuArgs) -> Result<(), Box<dyn std::error::Error>> {
    let common = args.common;
    let options = EchoScuOptions {
        calling_ae_title: common.calling_ae,
        called_ae_title: common.called_ae,
        timeout: common.timeout.map(Duration::from_secs),
        on_log: logger_box(common.verbose),
        cancel: None,
    };

    let status = echo_scu(&common.destination, options)?;
    println!(
        "C-ECHO status=0x{status:04X} ({})",
        status_description(status)
    );
    if status != 0x0000 {
        return Err(other_error(format!(
            "C-ECHO failed with status 0x{status:04X}"
        )));
    }
    Ok(())
}

fn collect_dicom_files(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for path in paths {
        collect_dicom_files_from(path, &mut files);
    }
    files
}

fn collect_dicom_files_from(path: &Path, files: &mut Vec<PathBuf>) {
    if path.is_dir() {
        let Ok(entries) = std::fs::read_dir(path) else {
            return;
        };
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            collect_dicom_files_from(&entry.path(), files);
        }
    } else if path.is_file() {
        files.push(path.to_owned());
    }
}

fn run_storescu(args: StorescuArgs) -> Result<(), Box<dyn std::error::Error>> {
    let common = args.common;
    let files = collect_dicom_files(&args.files);
    if files.is_empty() {
        return Err(other_error("no files found under the given path(s)"));
    }

    let options = StoreScuOptions {
        calling_ae_title: common.calling_ae,
        called_ae_title: common.called_ae,
        max_pdu_length: args.max_pdu,
        never_transcode: args.never_transcode,
        timeout: common.timeout.map(Duration::from_secs),
        on_log: logger_box(common.verbose),
        cancel: None,
    };

    let results: Vec<StoreScuResult> = store_scu(&common.destination, &files, options)?;

    let mut failures = 0usize;
    for result in &results {
        if result.status != 0x0000 {
            failures += 1;
        }
        println!(
            "{} status=0x{:04X} ({})",
            result.sop_instance_uid,
            result.status,
            result
                .error
                .as_deref()
                .unwrap_or(status_description(result.status))
        );
    }
    let sent = results.iter().filter(|r| r.error.is_none()).count();
    println!("{sent} instance(s) sent, {failures} failed");

    if failures > 0 {
        return Err(other_error(format!(
            "{failures} of {} instance(s) failed",
            results.len()
        )));
    }
    Ok(())
}

fn parse_query_keys(keys: &[String]) -> HashMap<String, String> {
    let mut query = HashMap::new();
    for raw in keys {
        match raw.split_once('=') {
            Some((key, value)) => {
                query.insert(key.trim().to_owned(), value.to_owned());
            }
            None => {
                query.insert(raw.trim().to_owned(), String::new());
            }
        }
    }
    query
}

fn run_findscu(args: FindscuArgs) -> Result<(), Box<dyn std::error::Error>> {
    let common = args.common;
    let options = FindScuOptions {
        calling_ae_title: common.calling_ae,
        called_ae_title: common.called_ae,
        max_pdu_length: args.max_pdu,
        timeout: common.timeout.map(Duration::from_secs),
        on_log: logger_box(common.verbose),
        cancel: None,
        negotiation: FindNegotiation::from_names(&args.negotiate).map_err(other_error)?,
        on_warning: Some(Box::new(WarningLogger)),
    };

    let model = if args.worklist {
        FindInformationModel::ModalityWorklist
    } else {
        args.model
    };
    let matches = if model != FindInformationModel::StudyRoot {
        let mut keys = args.keys;
        let has_level = keys.iter().any(|key| {
            let name = key.split('=').next().unwrap_or_default();
            let name = name.replace(['(', ')', ',', ' '], "");
            name == "QueryRetrieveLevel" || name == "00080052"
        });
        if model == FindInformationModel::PatientRoot && !has_level {
            keys.push("QueryRetrieveLevel=STUDY".to_owned());
        }
        let identifier = identifier_from_query_keys(&keys)?;
        find_scu_dataset(&common.destination, &identifier, model, options)?
    } else {
        find_scu(&common.destination, &parse_query_keys(&args.keys), options)?
    };
    for json in &matches {
        println!("{json}");
    }
    eprintln!("{} match(es)", matches.len());
    Ok(())
}

fn run_movescu(args: MovescuArgs) -> Result<(), Box<dyn std::error::Error>> {
    let common = args.common;
    let level: QueryRetrieveLevel = args.level.parse()?;
    let options = MoveScuOptions {
        calling_ae_title: common.calling_ae,
        called_ae_title: common.called_ae,
        max_pdu_length: args.max_pdu,
        timeout: common.timeout.map(Duration::from_secs),
        stale_data_path: None,
        stale_data_timeout: None,
        on_log: logger_box(common.verbose),
        cancel: None,
        query_retrieve_level: Some(level),
        series_instance_uid: args.series_uid,
        sop_instance_uids: args.sop_uids,
    };

    let result: MoveScuResult = move_scu(
        &common.destination,
        &args.move_destination_ae,
        &args.study_instance_uid,
        options,
    )?;

    println!(
        "C-MOVE status=0x{:04X} ({}) completed={} failed={} warning={} remaining={}{}",
        result.status,
        status_description(result.status),
        result.completed,
        result.failed,
        result.warning,
        result.remaining,
        if result.cancelled { " (cancelled)" } else { "" }
    );

    if !result.cancelled && result.status != 0x0000 {
        return Err(other_error(format!(
            "C-MOVE failed with status 0x{:04X}",
            result.status
        )));
    }
    Ok(())
}

/// Whether a DIMSE-N response status is a success or a warning (PS3.7 C.4 / 10.1): 0x0000, 0x0001,
/// 0x0107, 0x0116 and 0xBxxx.
fn normalized_status_ok(status: u16) -> bool {
    matches!(status, 0x0000 | 0x0001 | 0x0107 | 0x0116 | 0xB000..=0xBFFF)
}

fn run_normalized(
    command: NormalizedCommand,
    args: NormalizedArgs,
) -> Result<(), Box<dyn std::error::Error>> {
    let common = args.common;
    let dataset = match &args.dataset {
        None => None,
        Some(path) => {
            let json = if path.as_os_str() == "-" {
                io::read_to_string(io::stdin())?
            } else {
                std::fs::read_to_string(path)?
            };
            Some(
                dataset_from_standard_json(&json)
                    .map_err(|e| other_error(format!("{}: {e}", path.display())))?,
            )
        }
    };
    let request = NormalizedScuRequest {
        command,
        sop_class_uid: args.sop_class,
        sop_instance_uid: args.sop_instance,
        type_id: None,
        dataset,
    };
    let response = normalized_scu(
        &common.destination,
        &request,
        NormalizedScuOptions {
            calling_ae_title: common.calling_ae,
            called_ae_title: common.called_ae,
            max_pdu_length: args.max_pdu,
            timeout: common.timeout.map(Duration::from_secs),
            on_log: logger_box(common.verbose),
            cancel: None,
            transfer_syntaxes: args.transfer_syntaxes,
        },
    )?;
    println!(
        "{}",
        normalized_scu_response_json(&response, false).map_err(other_error)?
    );
    let status = response.status;
    eprintln!(
        "{} status=0x{status:04X}{}",
        command.name(),
        response
            .error_comment
            .as_deref()
            .map(|comment| format!(" ({comment})"))
            .unwrap_or_default()
    );
    if !normalized_status_ok(status) {
        return Err(other_error(format!(
            "{} failed with status 0x{status:04X}",
            command.name()
        )));
    }
    Ok(())
}

/// Minimal `ScpHandlers`: C-STORE is handled entirely by the library (this is what a standalone
/// receiver needs); C-FIND/C-MOVE have no backing query index or retrieve queue to serve from
/// here, so they're answered "unable to process" rather than pretending to support them.
struct StandaloneScpHandlers;

impl ScpHandlers for StandaloneScpHandlers {
    fn on_find(
        &self,
        _filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String> {
        Err("C-FIND is not supported by dcmtalk storescp".to_owned())
    }

    fn on_move(
        &self,
        _study_instance_uid: &str,
        _move_destination_ae: &str,
    ) -> Result<bool, String> {
        Err("C-MOVE is not supported by dcmtalk storescp".to_owned())
    }

    fn on_association_complete(&self, stored_instances_by_study: &HashMap<String, Vec<String>>) {
        for (study_instance_uid, paths) in stored_instances_by_study {
            println!(
                "stored study {study_instance_uid}: {} instance(s)",
                paths.len()
            );
            for path in paths {
                println!("  {path}");
            }
        }
    }

    fn on_store_refused(&self, refusal: &StoreRefusal<'_>) {
        eprintln!(
            "refused SOP instance {} from {} ({}): {}",
            refusal.sop_instance_uid,
            refusal.association.calling_ae_title,
            refusal.association.peer,
            refusal.error
        );
    }
}

/// `--required-attributes`: `none` is an empty list.
fn required_attributes(list: &str) -> Vec<String> {
    if list.trim().eq_ignore_ascii_case("none") {
        return Vec::new();
    }
    list.split(',').map(|name| name.trim().to_owned()).collect()
}

fn run_storescp(args: StorescpArgs) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::create_dir_all(&args.cache_path)?;

    let options = ScpOptions {
        ae_title: args.ae_title.clone(),
        max_pdu_length: args.max_pdu,
        idle_timeout: Duration::from_secs(args.idle_timeout),
        on_log: logger_arc(args.verbose),
        storage_transfer_syntax: args.transfer_syntax.clone(),
        required_store_attributes: args.required_attributes.as_deref().map(required_attributes),
        ..Default::default()
    };

    let scp = start_scp(
        args.port,
        args.cache_path.clone(),
        Arc::new(StandaloneScpHandlers),
        options,
    )?;

    println!(
        "dcmtalk storescp listening on port {} (AE title {:?}, cache {}). Press Ctrl+C to stop.",
        scp.local_port(),
        args.ae_title,
        args.cache_path.display()
    );

    loop {
        std::thread::park();
    }
}
