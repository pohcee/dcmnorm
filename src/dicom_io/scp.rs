//! Native DICOM Upper Layer / DIMSE service class **provider** (SCP): a listener accepting
//! inbound associations and answering C-ECHO, C-STORE, C-FIND, and C-MOVE requests. Handles
//! association negotiation and C-ECHO/C-STORE entirely in Rust; C-FIND and C-MOVE (which need
//! to query/queue against the host application's own HTTP API) and "association complete" (which needs to
//! POST the studies just stored) are delegated to a caller-supplied [`ScpHandlers`]
//! implementation, kept deliberately free of any napi/JS awareness here - the node bindings
//! crate is what adapts a JS callback into this trait.
//!
//! One OS thread per accepted connection (matching the fully-synchronous style the rest of this
//! crate's DIMSE code already uses - see `dimse.rs`'s SCU functions and their mock-SCP tests).

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry};
use dcmnorm_core::header::{HasLength, Header};
use dcmnorm_core::{dicom_value, DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids, StandardDataDictionary};
use dcmnorm_dimse::{
    association::server::ServerAssociationOptions,
    pdu::{PDataValue, PDataValueType, Pdu, PresentationContextResultReason},
    Incoming, ServerAssociation,
};
use dcmnorm_encoding::transfer_syntax::Codec;
use dcmnorm_encoding::TransferSyntax;
use dcmnorm_object::{FileMetaTableBuilder, InMemDicomObject, OpenFileOptions, ReadPreamble};

use super::dimse::{implicit_vr_le, log_event, transfer_syntax, DimseLogger, NormalizedCommand};
use super::find_keys::{
    find_keys, find_keys_value, is_context_key, key_value, FindKey, FindKeyMatch, FindNegotiation,
};
use super::io::normalize_transfer_syntax_uid;
use super::streaming_transcode::receive_and_transcode_stream_to_file;

static SCP_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Business logic an embedding application supplies for the DIMSE operations that need it - the
/// SCP itself only owns protocol/association mechanics and (for C-STORE) writing the received
/// file to disk. Implementations must be safe to call concurrently from multiple connection
/// threads at once.
pub trait ScpHandlers: Send + Sync {
    /// A study-level C-FIND. `filter` has every key of the request's Identifier that has a value, by its DICOM keyword
    /// (`(gggg,eeee)` for a private or unknown tag), the value as it was sent: `StudyDate` may be `20261201-`,
    /// `PatientName` `SMI*` and `ModalitiesInStudy` `CT\PT` (see [`super::find_keys`], and [`Self::on_find_page`],
    /// which gets the keys taken apart). A key that the implementation doesn't know should not be ignored in silence:
    /// the answer then has more than was asked for. Not in `filter`: sequences, and what is no key (Query/Retrieve
    /// Level, Specific Character Set, Timezone Offset From UTC).
    ///
    /// Returns the matched studies, each a map from DICOM keyword to value with whatever attributes it has. Of these
    /// StudyInstanceUID, AccessionNumber, PatientID, IssuerOfPatientID, PatientName, PatientBirthDate, StudyDate,
    /// StudyTime, StudyDescription, ModalitiesInStudy, NumberOfStudyRelatedSeries and NumberOfStudyRelatedInstances are
    /// always sent, and any other one (StudyID, PatientSex, ...) if the request asks for it. The SCP adds the
    /// Query/Retrieve Level and its Retrieve AE Title if the map has none.
    fn on_find(
        &self,
        filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String>;

    /// What [`Self::on_find_from`] calls by default: as [`Self::on_find`], plus the request's Affected SOP Class UID (one of
    /// [`ScpOptions::find_sop_classes`]: Study Root or Patient Root FIND by default). The default ignores the SOP class
    /// and calls `on_find`, so an implementation that only knows `on_find` keeps working unchanged.
    fn on_find_with_sop_class(
        &self,
        _sop_class_uid: &str,
        filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String> {
        self.on_find(filter)
    }

    /// A C-FIND whose Affected SOP Class UID is in [`ScpOptions::dataset_find_sop_classes`] (for example Modality
    /// Worklist, `1.2.840.10008.5.1.4.31`): the whole Identifier, sequences and return keys included, plus who asked.
    /// Answer with [`FindOutcome::Matches`] (each match a full data set, written as one Pending response) or
    /// [`FindOutcome::Failed`]. An `Err` is answered 0xC000 and logged. The default refuses (0xC000), so an
    /// implementation that lists no dataset SOP classes never needs it.
    ///
    /// It runs on a thread of its own while the connection keeps watching the association: a C-CANCEL-RQ that
    /// arrives meanwhile ends the request with 0xFE00 at once, and a call that takes longer than
    /// [`ScpOptions::idle_timeout`] is answered 0xC000. Either way its eventual answer is discarded.
    fn on_find_dataset(&self, _request: &FindRequest<'_>) -> Result<FindOutcome, String> {
        Err("dataset C-FIND not supported".to_owned())
    }

    /// An N-CREATE, N-SET, N-ACTION or N-EVENT-REPORT whose SOP class is in [`ScpOptions::normalized_sop_classes`] (for example Modality
    /// Performed Procedure Step, `1.2.840.10008.3.1.2.3.3`): the request's UIDs, its data set and who sent it.
    /// Answer with a [`NormalizedOutcome`]; an `Err` (or a panic) is answered 0x0110 (processing failure) and logged.
    /// The default refuses (0x0110), so an implementation that lists no normalized SOP classes never needs it.
    ///
    /// It runs on a thread of its own; a call that takes longer than [`ScpOptions::idle_timeout`] is answered 0x0110
    /// and its eventual answer discarded.
    fn on_normalized(&self, _request: &NormalizedRequest<'_>) -> Result<NormalizedOutcome, String> {
        Err("DIMSE-N not supported".to_owned())
    }

    /// Returns `Ok(true)` if the move was successfully queued - mirrors a "fire and forget"
    /// C-MOVE that delegates the actual transfer elsewhere and only reports whether it was
    /// accepted for processing, not whether the transfer itself later succeeds.
    fn on_move(&self, study_instance_uid: &str, move_destination_ae: &str) -> Result<bool, String>;

    /// Called once per association, when it ends (cleanly or otherwise), if any C-STORE
    /// happened during it - maps each StudyInstanceUID (as received, not the possibly sanitized
    /// directory name) to the on-disk paths of every instance stored for it during this
    /// association.
    fn on_association_complete(&self, stored_instances_by_study: &HashMap<String, Vec<String>>);

    /// What [`Self::on_find_page`] calls by default: as [`Self::on_find_with_sop_class`], plus the association
    /// the request came on, so an application can log which association a request came from. The default ignores the
    /// association and calls `on_find_with_sop_class`, so an implementation that doesn't know this keeps working
    /// unchanged.
    fn on_find_from(
        &self,
        _association: &AssociationInfo<'_>,
        sop_class_uid: &str,
        filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String> {
        self.on_find_with_sop_class(sop_class_uid, filter)
    }

    /// One page of the answer to a study-level C-FIND: what the SCP actually calls. The page's matches are sent to the
    /// requestor as soon as this returns; while a page says there is a [`FindPage::next`] one, the SCP calls this again
    /// with it as [`FindPageRequest::cursor`]. A search that matches a great many studies thus starts answering at once
    /// (a requestor may give up on one that stays silent), and holds only one page in memory. The requestor cancelling
    /// or leaving is noticed between matches, and no further page is asked for. An `Err` is answered 0xC000 and logged,
    /// also after earlier pages were sent.
    ///
    /// [`FindPageRequest::keys`] says for each key which type of matching it asks for, and
    /// [`FindPage::unsupported_keys`] tells the requestor which ones were not matched.
    ///
    /// The default answers with everything [`Self::on_find_from`] returns as one page, so an implementation that
    /// doesn't know pages keeps working unchanged.
    fn on_find_page(&self, request: &FindPageRequest<'_>) -> Result<FindPage, String> {
        self.on_find_from(request.association, request.sop_class_uid, request.filter)
            .map(|matches| FindPage {
                matches,
                ..FindPage::default()
            })
    }

    /// What the SCP actually calls for a C-MOVE: as [`Self::on_move`], plus the association the request came on. The
    /// default ignores the association and calls `on_move`.
    fn on_move_from(
        &self,
        _association: &AssociationInfo<'_>,
        study_instance_uid: &str,
        move_destination_ae: &str,
    ) -> Result<bool, String> {
        self.on_move(study_instance_uid, move_destination_ae)
    }

    /// What the SCP actually calls when an association that stored something ends: as
    /// [`Self::on_association_complete`], plus that association. The default ignores the association and calls
    /// `on_association_complete`.
    fn on_association_complete_from(
        &self,
        _association: &AssociationInfo<'_>,
        stored_instances_by_study: &HashMap<String, Vec<String>>,
    ) {
        self.on_association_complete(stored_instances_by_study)
    }

    /// A C-STORE that was answered with a failure, so an application can show it: the data set lacks an attribute that
    /// [`ScpOptions::required_store_attributes`] asks for, disagrees with its request, can't be read, or couldn't be
    /// written. Nothing of it was kept. The answer has gone out by then, so this can neither delay nor change it, but
    /// the association's next message waits for it. It always comes before the association's closing log line and
    /// [`Self::on_association_complete_from`]. Not called when the association broke off during the data set, as there
    /// is no answer then. The default does nothing.
    fn on_store_refused(&self, _refusal: &StoreRefusal<'_>) {}
}

/// What [`ScpHandlers::on_store_refused`] is told of a C-STORE that failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreRefusal<'a> {
    /// The association the request came on.
    pub association: &'a AssociationInfo<'a>,
    /// The request's Affected SOP Class UID.
    pub sop_class_uid: &'a str,
    /// The request's Affected SOP Instance UID.
    pub sop_instance_uid: &'a str,
    /// The data set's Study Instance UID; `None` if it has none or wasn't read that far.
    pub study_instance_uid: Option<&'a str>,
    /// The data set's Series Instance UID; `None` if it has none or wasn't read that far.
    pub series_instance_uid: Option<&'a str>,
    /// The status of the answer (0xC000).
    pub status: u16,
    /// Why, such as `missing attribute: StudyInstanceUID`. Names attributes and technical causes, never a value of the
    /// data set, which could be a patient's; [`ScpOptions::on_log`] has more detail.
    pub error: &'a str,
    /// The required attributes that the data set lacks, by keyword (`(gggg,eeee)` for one without). Empty when the
    /// C-STORE failed for another reason.
    pub missing_attributes: &'a [String],
}

/// A [`StoreRefusal`] as a JSON object for a binding's callback: `status`, `error`, `missingAttributes`, `sopClassUid`,
/// `sopInstanceUid`, `studyInstanceUid` and `seriesInstanceUid` (null if unknown), both AE titles and the peer.
pub fn store_refusal_json(refusal: &StoreRefusal<'_>, naming: FindJsonNaming) -> String {
    let [missing, sop_class, sop_instance, study, series, calling, called] = match naming {
        FindJsonNaming::CamelCase => [
            "missingAttributes",
            "sopClassUid",
            "sopInstanceUid",
            "studyInstanceUid",
            "seriesInstanceUid",
            "callingAeTitle",
            "calledAeTitle",
        ],
        FindJsonNaming::SnakeCase => [
            "missing_attributes",
            "sop_class_uid",
            "sop_instance_uid",
            "study_instance_uid",
            "series_instance_uid",
            "calling_ae_title",
            "called_ae_title",
        ],
    };
    serde_json::json!({
        "status": refusal.status,
        "error": refusal.error,
        missing: refusal.missing_attributes,
        sop_class: refusal.sop_class_uid,
        sop_instance: refusal.sop_instance_uid,
        study: refusal.study_instance_uid,
        series: refusal.series_instance_uid,
        calling: refusal.association.calling_ae_title,
        called: refusal.association.called_ae_title,
        "peer": refusal.association.peer,
    })
    .to_string()
}

/// The Non-Patient Object Storage SOP classes (PS3.4 GG.3): hanging protocols, color palettes, implant templates and
/// the like. Their objects belong to no patient, so they have no Study or Series Instance UID.
pub const NON_PATIENT_STORAGE_SOP_CLASSES: &[&str] = &[
    uids::HANGING_PROTOCOL_STORAGE,
    uids::COLOR_PALETTE_STORAGE,
    uids::GENERIC_IMPLANT_TEMPLATE_STORAGE,
    uids::IMPLANT_ASSEMBLY_TEMPLATE_STORAGE,
    uids::IMPLANT_TEMPLATE_GROUP_STORAGE,
    uids::CT_DEFINED_PROCEDURE_PROTOCOL_STORAGE,
    uids::PROTOCOL_APPROVAL_STORAGE,
    uids::XA_DEFINED_PROCEDURE_PROTOCOL_STORAGE,
    uids::INVENTORY_STORAGE,
];

/// [`ScpOptions::required_store_attributes`], looked up: `None` for what the SOP class asks for.
struct StoreRequirements(Option<Vec<dcmnorm_core::Tag>>);

impl StoreRequirements {
    fn new(names: Option<&[String]>) -> Result<Self, String> {
        let Some(names) = names else {
            return Ok(Self(None));
        };
        let mut required = Vec::with_capacity(names.len());
        for name in names {
            let tag = StandardDataDictionary
                .parse_tag(name.trim())
                .ok_or_else(|| {
                    format!("required store attribute {name:?} is no DICOM keyword or tag")
                })?;
            // The command set and the File Meta Information aren't in a received data set, and it is checked before its
            // Pixel Data.
            if tag.group() < 0x0008 || tag.group() >= 0x7FE0 {
                return Err(format!(
                    "required store attribute {name:?} must be one of the data set, before its Pixel Data"
                ));
            }
            if !required.contains(&tag) {
                required.push(tag);
            }
        }
        Ok(Self(Some(required)))
    }

    /// The required attributes that the data set of a C-STORE doesn't have, or has without a value.
    fn missing(&self, sop_class_uid: &str, dataset: &InMemDicomObject) -> Vec<dcmnorm_core::Tag> {
        let required: &[dcmnorm_core::Tag] = match &self.0 {
            Some(required) => required,
            None if NON_PATIENT_STORAGE_SOP_CLASSES
                .contains(&sop_class_uid.trim_end_matches(['\0', ' '])) =>
            {
                &[tags::SOP_INSTANCE_UID]
            }
            None => &[
                tags::STUDY_INSTANCE_UID,
                tags::SERIES_INSTANCE_UID,
                tags::SOP_INSTANCE_UID,
            ],
        };
        required
            .iter()
            .copied()
            .filter(|tag| !has_value(dataset, *tag))
            .collect()
    }
}

/// Whether the attribute is there with a value; padding alone is none.
fn has_value(dataset: &InMemDicomObject, tag: dcmnorm_core::Tag) -> bool {
    let Some(element) = dataset.get(tag) else {
        return false;
    };
    if let Some(items) = element.items() {
        return !items.is_empty();
    }
    match element.to_str() {
        Ok(text) => text
            .chars()
            .any(|c| !(c.is_whitespace() || c == '\0' || c == '\\')),
        Err(_) => !element.is_empty(),
    }
}

fn attribute_name(tag: dcmnorm_core::Tag) -> String {
    StandardDataDictionary
        .by_tag(tag)
        .map(|entry| entry.alias().to_owned())
        .unwrap_or_else(|| tag.to_string())
}

/// What is known of a received data set, for the answer to a C-STORE that fails.
#[derive(Default)]
struct StoreFacts {
    study_instance_uid: Option<String>,
    series_instance_uid: Option<String>,
    missing: Vec<dcmnorm_core::Tag>,
}

impl StoreFacts {
    /// Notes the data set's UIDs, and refuses it if a required attribute is missing, or if its SOP Class or Instance UID
    /// isn't the C-STORE-RQ's: a mismatched data set must not replace another stored instance.
    fn check(
        &mut self,
        requirements: &StoreRequirements,
        sop_class_uid: &str,
        sop_instance_uid: &str,
        dataset: &InMemDicomObject,
    ) -> Result<(), StoreFailure> {
        let trimmed = |uid: &str| {
            uid.trim_matches(|c: char| c.is_whitespace() || c == '\0')
                .to_owned()
        };
        let uid = |tag| {
            element_str(dataset, tag)
                .map(|uid| trimmed(&uid))
                .filter(|uid| !uid.is_empty())
        };
        self.study_instance_uid = uid(tags::STUDY_INSTANCE_UID);
        self.series_instance_uid = uid(tags::SERIES_INSTANCE_UID);
        self.missing = requirements.missing(sop_class_uid, dataset);
        if !self.missing.is_empty() {
            return Err(StoreFailure::new(format!(
                "missing attribute: {}",
                self.missing_names().join(", ")
            )));
        }
        for (tag, name, requested) in [
            (tags::SOP_CLASS_UID, "SOPClassUID", sop_class_uid),
            (tags::SOP_INSTANCE_UID, "SOPInstanceUID", sop_instance_uid),
        ] {
            if let Some(found) = uid(tag).filter(|found| *found != trimmed(requested)) {
                return Err(StoreFailure::with_detail(
                    format!("dataset {name} does not match C-STORE-RQ Affected{name}"),
                    format!("{found} is not {requested}"),
                ));
            }
        }
        Ok(())
    }

    fn missing_names(&self) -> Vec<String> {
        self.missing.iter().copied().map(attribute_name).collect()
    }
}

/// The association a request came on, as [`ScpHandlers::on_find_from`], [`ScpHandlers::on_move_from`] and
/// [`ScpHandlers::on_association_complete_from`] are given it: lets an application log which association a request
/// came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AssociationInfo<'a> {
    /// The requestor's AE title, from its A-ASSOCIATE-RQ (trimmed).
    pub calling_ae_title: &'a str,
    /// The AE title that the requestor called, from its A-ASSOCIATE-RQ (trimmed). This SCP accepts any, so it can differ
    /// from [`ScpOptions::ae_title`], which this is if the requestor left it blank.
    pub called_ae_title: &'a str,
    /// The requestor's address, `ip:port`.
    pub peer: &'a str,
}

/// What [`ScpHandlers::on_find_page`] is given: a study-level C-FIND and which page of its answer is wanted.
#[derive(Debug, Clone, Copy)]
pub struct FindPageRequest<'a> {
    /// The association the request came on.
    pub association: &'a AssociationInfo<'a>,
    /// Affected SOP Class UID of the C-FIND-RQ (one of [`ScpOptions::find_sop_classes`]).
    pub sop_class_uid: &'a str,
    /// Query/Retrieve Level (0008,0052) of the request's Identifier, in capitals (`PATIENT`, `STUDY`, ...); empty when
    /// the requestor sent none. Whatever it is, a handler may return studies: at PATIENT level the SCP makes one
    /// response per patient of them (see [`FindPage::matches`] and [`FindPage::as_given`]).
    pub level: &'a str,
    /// The request's Identifier, as [`ScpHandlers::on_find`] gets it. The same for every page.
    pub filter: &'a HashMap<String, String>,
    /// Every key of the request's Identifier taken apart (see [`find_keys`]), also the ones without a value, which ask
    /// for the attribute, and sequences.
    pub keys: &'a [FindKey],
    /// What was agreed on in association negotiation, of [`ScpOptions::find_negotiation`].
    pub negotiated: FindNegotiation,
    /// The Identifier's Timezone Offset From UTC (0008,0201), such as `-0600`, if it has one. The times in the request
    /// are in it if `negotiated.timezone`.
    pub timezone_offset: Option<&'a str>,
    /// `None` for the first page, then the previous page's [`FindPage::next`].
    pub cursor: Option<&'a str>,
}

/// One page of matches from [`ScpHandlers::on_find_page`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FindPage {
    /// The matched studies, as [`ScpHandlers::on_find`] returns them, sent in this order. May be empty while there is a
    /// next page.
    ///
    /// A Patient Root C-FIND at PATIENT level asks for patients, and gets one response for each (PS3.4 C.4.1.3.1): of
    /// the studies with the same Patient ID, the level's unique key, only the first is sent, with its patient attributes
    /// alone, however many studies and pages the patient is in. A match may have an `IssuerOfPatientID`: the same
    /// Patient ID from two issuers is two patients. Studies without a Patient ID are sent one by one, as nothing says
    /// whose they are.
    pub matches: Vec<HashMap<String, String>>,
    /// Where the next page starts, in whatever form the handler likes (an offset, a key); `None` on the last page.
    /// The same value as the page's own cursor is refused (0xC000), as it would never end.
    pub next: Option<String>,
    /// Send this page's matches as they are, also at PATIENT level: for a handler that decides itself what is one
    /// patient and which attributes a response has. Such a match should say its level itself, with a
    /// `QueryRetrieveLevel` of `PATIENT`.
    pub as_given: bool,
    /// The keys that this page's matches were not matched on, or that the handler doesn't have at all: DICOM keywords
    /// ([`FindKey::keyword`]) or tags (`(0009,1001)`, `00091001`), and `Sequence>Keyword` for one in a sequence. If the
    /// request has any of them its matches are sent with status 0xFF01 rather than 0xFF00, which tells the requestor
    /// that they may be more than it asked for (PS3.4 C.4.1.1.4); the ones it doesn't have are of no account. `None`:
    /// the handler doesn't say, and the log names the keys that it may have missed.
    pub unsupported_keys: Option<Vec<String>>,
    /// End the C-FIND with this failure. The page's matches are not sent, the ones of earlier pages were.
    pub failure: Option<FindFailure>,
}

/// A failure that [`ScpHandlers::on_find_page`] ends a C-FIND with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindFailure {
    /// 0xA700 out of resources, 0xA900 identifier does not match SOP class (such as a key that is
    /// [`FindKeyMatch::Invalid`]), 0xC000 to 0xCFFF unable to process. A success or pending status is sent as 0xC000.
    pub status: u16,
    /// Error Comment (0000,0902), cut to 64 characters.
    pub error_comment: Option<String>,
}

/// A [`FindPageRequest`] as a JSON object for a binding's callback: `level`, `filter`, `keys` ([`find_keys_value`]),
/// `negotiated`, `timezoneOffset`, `cursor`, the SOP class and the association. In camelCase `filter` also has the SOP
/// class, as `AffectedSOPClassUID`, which the Node `onFind` has always got there.
pub fn find_page_request_json(request: &FindPageRequest<'_>, naming: FindJsonNaming) -> String {
    let snake_case = naming == FindJsonNaming::SnakeCase;
    let mut filter = request.filter.clone();
    let [sop_class, calling, called, timezone] = if snake_case {
        [
            "sop_class_uid",
            "calling_ae_title",
            "called_ae_title",
            "timezone_offset",
        ]
    } else {
        filter.insert(
            "AffectedSOPClassUID".to_owned(),
            request.sop_class_uid.to_owned(),
        );
        [
            "sopClassUid",
            "callingAeTitle",
            "calledAeTitle",
            "timezoneOffset",
        ]
    };
    serde_json::json!({
        sop_class: request.sop_class_uid,
        calling: request.association.calling_ae_title,
        called: request.association.called_ae_title,
        "peer": request.association.peer,
        "level": request.level,
        "filter": filter,
        "keys": find_keys_value(request.keys),
        "negotiated": request.negotiated.to_json(snake_case),
        timezone: request.timezone_offset,
        "cursor": request.cursor,
    })
    .to_string()
}

/// Parses a binding callback's answer to a [`FindPageRequest`]: `{"matches":[{...}],"next"?:"...","asGiven"?:true,
/// "unsupportedKeys"?:["..."]}` or, for a failure, `{"status":43264,"errorComment"?:"..."}` (status 0 or none is no
/// failure). The snake_case names are read too. Error messages start with `callback_name`.
pub fn find_page_from_json(response: &str, callback_name: &str) -> Result<FindPage, String> {
    fn field<T: serde::de::DeserializeOwned>(
        page: &serde_json::Map<String, serde_json::Value>,
        camel: &str,
        snake: &str,
        callback_name: &str,
    ) -> Result<Option<T>, String> {
        page.get(camel)
            .or_else(|| page.get(snake))
            .filter(|value| !value.is_null())
            .map(|value| {
                T::deserialize(value).map_err(|e| format!("{callback_name}: {camel}: {e}"))
            })
            .transpose()
    }
    let page = super::json::parse_json(response)
        .map_err(|e| format!("{callback_name} must resolve to a JSON object string: {e}"))?;
    let page = page
        .as_object()
        .ok_or_else(|| format!("{callback_name} must resolve to a JSON object string"))?;
    let status: Option<u16> = field(page, "status", "status", callback_name)?;
    if let Some(status) = status.filter(|status| *status != 0) {
        return Ok(FindPage {
            failure: Some(FindFailure {
                status,
                error_comment: field(page, "errorComment", "error_comment", callback_name)?,
            }),
            ..FindPage::default()
        });
    }
    Ok(FindPage {
        matches: field(page, "matches", "matches", callback_name)?
            .ok_or_else(|| format!("{callback_name}: the page must have a matches array"))?,
        next: field(page, "next", "next", callback_name)?,
        as_given: field(page, "asGiven", "as_given", callback_name)?.unwrap_or(false),
        unsupported_keys: field(page, "unsupportedKeys", "unsupported_keys", callback_name)?,
        failure: None,
    })
}

/// An [`AssociationInfo`] as a JSON object for a binding's callback: `{"callingAeTitle","calledAeTitle","peer"}`
/// ([`FindJsonNaming::CamelCase`]) or `{"calling_ae_title","called_ae_title","peer"}` ([`FindJsonNaming::SnakeCase`]),
/// the same keys [`find_request_json`] uses for them.
pub fn association_info_json(association: &AssociationInfo<'_>, naming: FindJsonNaming) -> String {
    let (calling, called) = match naming {
        FindJsonNaming::CamelCase => ("callingAeTitle", "calledAeTitle"),
        FindJsonNaming::SnakeCase => ("calling_ae_title", "called_ae_title"),
    };
    let mut object = serde_json::Map::new();
    object.insert(calling.to_owned(), association.calling_ae_title.into());
    object.insert(called.to_owned(), association.called_ae_title.into());
    object.insert("peer".to_owned(), association.peer.into());
    serde_json::Value::Object(object).to_string()
}

/// Tells a [`ScpHandlers::on_find_dataset`] call that its C-FIND has ended without waiting for it: the requestor
/// cancelled it, or the SCP gave up on the handler after the idle timeout, or the association went away. Whatever
/// the handler answers after that is discarded, so a handler that waits on something else (a Promise, a network
/// call) can stop waiting.
#[derive(Debug, Clone, Default)]
pub struct FindRequestEnded(Arc<std::sync::atomic::AtomicBool>);

impl FindRequestEnded {
    /// Whether the C-FIND has ended without the handler's answer.
    pub fn is_ended(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::Acquire)
    }

    fn mark(&self) {
        self.0.store(true, std::sync::atomic::Ordering::Release);
    }
}

/// What [`ScpHandlers::on_find_dataset`] is given for one C-FIND-RQ.
#[derive(Debug)]
pub struct FindRequest<'a> {
    /// Affected SOP Class UID of the C-FIND-RQ (one of [`ScpOptions::dataset_find_sop_classes`]).
    pub sop_class_uid: &'a str,
    /// The requestor's AE title, from its A-ASSOCIATE-RQ.
    pub calling_ae_title: &'a str,
    /// The AE title that the requestor called, from its A-ASSOCIATE-RQ (trimmed). This SCP accepts any, so it can differ
    /// from [`ScpOptions::ae_title`], which this is if the requestor left it blank.
    pub called_ae_title: &'a str,
    /// The requestor's address, `ip:port`.
    pub peer: &'a str,
    /// The whole Identifier as received: matching keys with values, return keys empty, sequences included.
    pub identifier: &'a InMemDicomObject,
    /// What was agreed on in association negotiation, of [`ScpOptions::find_negotiation`].
    pub negotiated: FindNegotiation,
    /// Set once the C-FIND has ended without waiting for this call's answer (see [`FindRequestEnded`]).
    pub ended: &'a FindRequestEnded,
}

/// How [`ScpHandlers::on_find_dataset`] answers a C-FIND.
#[derive(Debug, Clone)]
pub enum FindOutcome {
    /// Each match is sent as one Pending response with `pending_status` (0xFF00, or 0xFF01 when some optional keys
    /// were not supported, PS3.4 C.4.1.1.4), then a final Success (0x0000) - or 0xFE00 if the requestor sent a
    /// C-CANCEL-RQ meanwhile. A match without a SpecificCharacterSet is sent with `ISO_IR 192`; one that fails to
    /// encode is logged and skipped.
    Matches {
        matches: Vec<InMemDicomObject>,
        pending_status: u16,
    },
    /// A final status without matches (0xA700 out of resources, 0xA900 identifier does not match SOP class, 0xC000
    /// unable to process, ...), with an optional Error Comment (0000,0902), cut to 64 characters.
    Failed {
        status: u16,
        error_comment: Option<String>,
    },
}

/// Key names for [`find_request_json`]: the bindings hand the request to their callback with their own
/// language's conventions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FindJsonNaming {
    /// `sopClassUid`, `callingAeTitle`, `calledAeTitle`, `pendingStatus`, `errorComment` (Node, Java).
    CamelCase,
    /// `sop_class_uid`, `calling_ae_title`, `called_ae_title`, `pending_status`, `error_comment` (Python).
    SnakeCase,
}

/// A [`FindRequest`] as a JSON object for a binding's callback: the SOP class, both AE titles, the peer and
/// `identifier`, the request's Identifier as standard DICOM JSON (hex keys, sequences included), and `negotiated`.
pub fn find_request_json(
    request: &FindRequest<'_>,
    naming: FindJsonNaming,
) -> Result<String, String> {
    let identifier = super::find_matching::dataset_to_standard_json(request.identifier)?;
    let identifier = super::json::parse_json(&identifier).map_err(|e| e.to_string())?;
    let (sop_class, calling, called) = match naming {
        FindJsonNaming::CamelCase => ("sopClassUid", "callingAeTitle", "calledAeTitle"),
        FindJsonNaming::SnakeCase => ("sop_class_uid", "calling_ae_title", "called_ae_title"),
    };
    let mut object = serde_json::Map::new();
    object.insert(sop_class.to_owned(), request.sop_class_uid.into());
    object.insert(calling.to_owned(), request.calling_ae_title.into());
    object.insert(called.to_owned(), request.called_ae_title.into());
    object.insert("peer".to_owned(), request.peer.into());
    object.insert("identifier".to_owned(), identifier);
    object.insert(
        "negotiated".to_owned(),
        request
            .negotiated
            .to_json(naming == FindJsonNaming::SnakeCase),
    );
    serde_json::to_string(&serde_json::Value::Object(object)).map_err(|e| e.to_string())
}

/// Parses a binding callback's answer to a dataset C-FIND into a [`FindOutcome`]:
/// `{"status":0,"matches":[...],"pendingStatus"?:65281}` (each match standard DICOM JSON, already matched and
/// pruned) or `{"status":49152,"errorComment"?:"..."}` for a failure status; Python's `pending_status` and
/// `error_comment` are read too. `status` and, for status 0, `matches` are required, so an empty object is an
/// error and never a successful empty answer. Error messages start with `callback_name`.
pub fn find_outcome_from_json(response: &str, callback_name: &str) -> Result<FindOutcome, String> {
    let outcome = super::json::parse_json(response)
        .map_err(|e| format!("{callback_name} must resolve to a JSON object string: {e}"))?;
    let outcome = outcome
        .as_object()
        .ok_or_else(|| format!("{callback_name} must resolve to a JSON object string"))?;
    let field = |camel: &str, snake: &str| {
        outcome
            .get(camel)
            .filter(|value| !value.is_null())
            .or_else(|| outcome.get(snake).filter(|value| !value.is_null()))
    };
    let status_field = |camel: &str, snake: &str| -> Result<Option<u16>, String> {
        match field(camel, snake) {
            None => Ok(None),
            Some(value) => value
                .as_u64()
                .and_then(|v| u16::try_from(v).ok())
                .map(Some)
                .ok_or_else(|| format!("{callback_name}: {camel} must be a 16-bit status number")),
        }
    };
    let status = status_field("status", "status")?
        .ok_or_else(|| format!("{callback_name}: the result must have a numeric status"))?;
    if status != 0 {
        return Ok(FindOutcome::Failed {
            status,
            error_comment: field("errorComment", "error_comment")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
        });
    }
    let pending_status = status_field("pendingStatus", "pending_status")?;
    let matches = match field("matches", "matches") {
        None => {
            return Err(format!(
                "{callback_name}: a status 0 result must have a matches array (empty for none)"
            ))
        }
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(index, item)| {
                super::find_matching::dataset_from_standard_json(&item.to_string())
                    .map_err(|e| format!("{callback_name} match {index}: {e}"))
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(format!("{callback_name}: matches must be an array")),
    };
    Ok(FindOutcome::Matches {
        matches,
        pending_status: pending_status.unwrap_or(0xFF00),
    })
}

impl FindOutcome {
    /// Matches sent with 0xFF00.
    pub fn matches(matches: Vec<InMemDicomObject>) -> Self {
        Self::Matches {
            matches,
            pending_status: 0xFF00,
        }
    }
}

/// What [`ScpHandlers::on_normalized`] is given for one N-CREATE-RQ, N-SET-RQ, N-ACTION-RQ or N-EVENT-REPORT-RQ
/// (PS3.7 10.1), such as a Modality Performed Procedure Step created IN PROGRESS and later set COMPLETED or
/// DISCONTINUED (PS3.4 F.7), or a storage commitment request (N-ACTION) or result (N-EVENT-REPORT, PS3.4 J.3). The SCP
/// keeps no state between requests: an N-SET may arrive on another association than its N-CREATE, so the handler owns
/// whatever it records.
#[derive(Debug)]
pub struct NormalizedRequest<'a> {
    pub command: NormalizedCommand,
    /// Affected (N-CREATE, N-EVENT-REPORT) or Requested (N-SET, N-ACTION) SOP Class UID, one of
    /// [`ScpOptions::normalized_sop_classes`].
    pub sop_class_uid: &'a str,
    /// The Action Type ID (0000,1008) of an N-ACTION or the Event Type ID (0000,1002) of an N-EVENT-REPORT; `None` for
    /// N-CREATE and N-SET.
    pub type_id: Option<u16>,
    /// Affected or Requested SOP Instance UID, as for the SOP class. For an N-CREATE that had none, a UID the SCP
    /// generated (`2.25.<UUID as a decimal number>`), see [`Self::sop_instance_uid_generated`].
    pub sop_instance_uid: &'a str,
    /// Whether [`Self::sop_instance_uid`] was generated by the SCP (an N-CREATE without an Affected SOP Instance
    /// UID). Only then may the outcome name another UID for the response.
    pub sop_instance_uid_generated: bool,
    /// The requestor's AE title, from its A-ASSOCIATE-RQ.
    pub calling_ae_title: &'a str,
    /// The AE title that the requestor called, from its A-ASSOCIATE-RQ (trimmed). This SCP accepts any, so it can differ
    /// from [`ScpOptions::ae_title`], which this is if the requestor left it blank.
    pub called_ae_title: &'a str,
    /// The requestor's address, `ip:port`.
    pub peer: &'a str,
    /// The N-CREATE Attribute List, N-SET Modification List, N-ACTION Action Information or N-EVENT-REPORT Event
    /// Information, decoded in the presentation context's transfer syntax; empty when the request had no data set.
    pub dataset: &'a InMemDicomObject,
    /// Set once the SCP has stopped waiting for this call's answer (it took longer than
    /// [`ScpOptions::idle_timeout`]); the request was answered 0x0110 and a later answer is discarded.
    pub ended: &'a FindRequestEnded,
}

/// How [`ScpHandlers::on_normalized`] answers a [`NormalizedRequest`].
#[derive(Debug, Clone, Default)]
pub struct NormalizedOutcome {
    /// The response's Status: 0x0000 success, a warning (0x0001, 0x0107, 0x0116, 0xBxxx) or a failure (0x0106
    /// invalid attribute value, 0x0110 processing failure, 0x0111 duplicate SOP instance, 0x0112 no such SOP
    /// instance, 0x0120 missing attribute, 0xC310 for an MPPS no longer IN PROGRESS, ...). A pending status (0xFF00,
    /// 0xFF01) has no meaning for DIMSE-N and is sent as 0x0110.
    pub status: u16,
    /// The response's Affected SOP Instance UID when the SCP generated the request's (see
    /// [`NormalizedRequest::sop_instance_uid_generated`]); otherwise ignored, as the response must name the
    /// instance the request named.
    pub sop_instance_uid: Option<String>,
    /// A data set to return in the response (the attributes the SCP chose to send back), encoded in the
    /// presentation context's transfer syntax; one without a SpecificCharacterSet is sent with `ISO_IR 192`.
    pub dataset: Option<InMemDicomObject>,
    /// The response's Error Comment (0000,0902), cut to 64 characters of the default repertoire.
    pub error_comment: Option<String>,
}

impl NormalizedOutcome {
    /// Status 0x0000, no data set.
    pub fn success() -> Self {
        Self::default()
    }

    /// A failure `status` with an Error Comment.
    pub fn failed(status: u16, error_comment: impl Into<String>) -> Self {
        Self {
            status,
            error_comment: Some(error_comment.into()),
            ..Self::default()
        }
    }
}

/// A [`NormalizedRequest`] as a JSON object for a binding's callback: `command` (`"N-CREATE"`, `"N-SET"`, `"N-ACTION"`
/// or `"N-EVENT-REPORT"`), the SOP class and instance UIDs, both AE titles, the peer and `dataset` (standard DICOM JSON
/// with hex keys, `{}` when the request had none); an N-ACTION also has `actionTypeId`, an N-EVENT-REPORT `eventTypeId`.
pub fn normalized_request_json(
    request: &NormalizedRequest<'_>,
    naming: FindJsonNaming,
) -> Result<String, String> {
    let dataset = super::find_matching::dataset_to_standard_json(request.dataset)?;
    let dataset = super::json::parse_json(&dataset).map_err(|e| e.to_string())?;
    let (sop_class, sop_instance, calling, called) = match naming {
        FindJsonNaming::CamelCase => (
            "sopClassUid",
            "sopInstanceUid",
            "callingAeTitle",
            "calledAeTitle",
        ),
        FindJsonNaming::SnakeCase => (
            "sop_class_uid",
            "sop_instance_uid",
            "calling_ae_title",
            "called_ae_title",
        ),
    };
    let mut object = serde_json::Map::new();
    object.insert("command".to_owned(), request.command.name().into());
    object.insert(sop_class.to_owned(), request.sop_class_uid.into());
    object.insert(sop_instance.to_owned(), request.sop_instance_uid.into());
    let snake_case = matches!(naming, FindJsonNaming::SnakeCase);
    if let (Some(key), Some(id)) = (request.command.type_key(snake_case), request.type_id) {
        object.insert(key.to_owned(), id.into());
    }
    object.insert(calling.to_owned(), request.calling_ae_title.into());
    object.insert(called.to_owned(), request.called_ae_title.into());
    object.insert("peer".to_owned(), request.peer.into());
    object.insert("dataset".to_owned(), dataset);
    serde_json::to_string(&serde_json::Value::Object(object)).map_err(|e| e.to_string())
}

/// Parses a binding callback's answer to a [`NormalizedRequest`] into a [`NormalizedOutcome`]:
/// `{"status":0,"sopInstanceUid"?:"...","dataset"?:{standard DICOM JSON},"errorComment"?:"..."}`; Python's
/// `sop_instance_uid` and `error_comment` are read too. `status` is required. Error messages start with
/// `callback_name`.
pub fn normalized_outcome_from_json(
    response: &str,
    callback_name: &str,
) -> Result<NormalizedOutcome, String> {
    let outcome = super::json::parse_json(response)
        .map_err(|e| format!("{callback_name} must resolve to a JSON object string: {e}"))?;
    let outcome = outcome
        .as_object()
        .ok_or_else(|| format!("{callback_name} must resolve to a JSON object string"))?;
    let field = |camel: &str, snake: &str| {
        outcome
            .get(camel)
            .filter(|value| !value.is_null())
            .or_else(|| outcome.get(snake).filter(|value| !value.is_null()))
    };
    let text = |camel: &str, snake: &str| -> Result<Option<String>, String> {
        match field(camel, snake) {
            None => Ok(None),
            Some(serde_json::Value::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(format!("{callback_name}: {camel} must be a string")),
        }
    };
    let status = field("status", "status")
        .ok_or_else(|| format!("{callback_name}: the result must have a numeric status"))?
        .as_u64()
        .and_then(|value| u16::try_from(value).ok())
        .ok_or_else(|| format!("{callback_name}: status must be a 16-bit status number"))?;
    let dataset = match field("dataset", "dataset") {
        None => None,
        Some(value @ serde_json::Value::Object(_)) => Some(
            super::find_matching::dataset_from_standard_json(&value.to_string())
                .map_err(|e| format!("{callback_name} dataset: {e}"))?,
        ),
        Some(_) => {
            return Err(format!(
                "{callback_name}: dataset must be a DICOM JSON object"
            ))
        }
    };
    Ok(NormalizedOutcome {
        status,
        sop_instance_uid: text("sopInstanceUid", "sop_instance_uid")?
            .map(|uid| uid.trim().to_owned())
            .filter(|uid| !uid.is_empty()),
        dataset,
        error_comment: text("errorComment", "error_comment")?,
    })
}

#[derive(Clone)]
pub struct ScpOptions {
    pub ae_title: String,
    /// The acceptor's own advertised max PDU length (sent back in A-ASSOCIATE-AC's Maximum
    /// Length sub-item). dcmnorm-dimse's strict-mode reader also enforces this as a hard ceiling on
    /// every *incoming* PDU on this connection - including the initial A-ASSOCIATE-RQ itself,
    /// before we've parsed it - so this can't be chosen per-requestor; it has to be generous
    /// enough up front for whatever any requestor proposes (a request with many presentation
    /// contexts can itself exceed a small ceiling well before any C-STORE payload is involved).
    pub max_pdu_length: u32,
    /// Applied as both the read and write timeout on each connection's socket - matches
    /// dcmjs-dimse's `pduTimeout` option (how long an established association may sit idle
    /// between PDUs before being dropped).
    pub idle_timeout: Duration,
    /// Optional sink for the same association-negotiation/per-message/release debug detail
    /// `*ScuOptions::on_log` reports on the SCU side (see `DimseLogger`'s doc comment) - `Arc`
    /// rather than `Box` since `ScpOptions` is cloned once per accepted connection.
    pub on_log: Option<Arc<dyn DimseLogger>>,
    /// C-FIND SOP classes (Affected SOP Class UID of the C-FIND-RQ) answered through
    /// [`ScpHandlers::on_find_with_sop_class`] as a study-level search. Any other C-FIND (Modality Worklist, General
    /// Purpose Worklist, ...) is answered with status 0x0122 (SOP class not supported) and an Error Comment without
    /// calling the handler: the association itself still accepts every abstract syntax, so a modality that proposes
    /// MWL alongside Storage can still C-STORE. Default: Study Root and Patient Root Query/Retrieve FIND.
    pub find_sop_classes: Vec<String>,
    /// C-FIND SOP classes answered through [`ScpHandlers::on_find_dataset`] with the whole Identifier (sequences,
    /// return keys, the calling AE) and full data sets as matches - for information models whose keys and answers
    /// don't fit the flat study search, such as Modality Worklist (`1.2.840.10008.5.1.4.31`). Takes precedence over
    /// [`Self::find_sop_classes`] for a UID in both. Default: empty.
    pub dataset_find_sop_classes: Vec<String>,
    /// What the handler does of the options that a requestor can propose for a Study Root or Patient Root C-FIND (SOP
    /// Class Extended Negotiation, PS3.4 C.5.1.1), such as combined date and time ranges. The ones that are both
    /// proposed and set here are agreed on, and the handler is told ([`FindPageRequest::negotiated`],
    /// [`FindRequest::negotiated`]). Default: none, and a proposal is left unanswered.
    pub find_negotiation: FindNegotiation,
    /// SOP classes whose N-CREATE, N-SET, N-ACTION and N-EVENT-REPORT requests are answered through
    /// [`ScpHandlers::on_normalized`], for example Modality Performed Procedure Step (`1.2.840.10008.3.1.2.3.3`) or
    /// Storage Commitment Push Model (`1.2.840.10008.1.20.1`). For any other SOP class an N-CREATE/N-SET is answered
    /// 0x0122 (SOP class not supported) and an N-ACTION/N-EVENT-REPORT 0x0211 (unrecognized operation) without calling
    /// the handler. N-GET and N-DELETE are always answered 0x0211, and so is an operation that a listed SOP class
    /// doesn't have: N-ACTION and N-EVENT-REPORT for MPPS, N-CREATE and N-SET for storage commitment. The association
    /// stays usable after each. The MPPS SOP classes ([`MPPS_SOP_CLASSES`]) and Storage Commitment Push Model not
    /// listed here are refused at association negotiation, so a modality knows up front that this SCP doesn't take
    /// them. For a listed SOP class the SCP accepts the SCP/SCU roles a requestor proposes (PS3.7 D.3.3.4): a storage
    /// commitment provider that reports its result on an association of its own proposes the SCP role. Default: empty.
    pub normalized_sop_classes: Vec<String>,
    /// The largest request data set held in memory for [`ScpHandlers::on_normalized`]; a larger one (also
    /// one that is larger only once inflated, in a deflated transfer syntax) is read and
    /// dropped and the request answered 0x0213 (resource limitation), the association staying usable. Data sets of
    /// requests the handler won't get (an unlisted SOP class, N-GET, N-DELETE) are always dropped as they arrive. Default: [`DEFAULT_MAX_NORMALIZED_DATA_SET_BYTES`] (4 MiB).
    pub max_normalized_data_set_bytes: usize,
    /// Optional target transfer syntax UID for on-the-fly streaming transcode while receiving
    /// C-STORE instances to disk (for example `1.2.840.10008.1.2.4.201` to store incoming
    /// uncompressed or JPEG Lossless images directly as HTJ2K without writing the raw file first).
    /// Non-image SOP classes (SR, RTSTRUCT, ...) or instances ineligible for the target codec are
    /// stored verbatim in their negotiated transfer syntax. `None` (default) stores every instance
    /// verbatim as received.
    pub storage_transfer_syntax: Option<String>,
    /// The attributes that a C-STORE's data set must have, with a value, by DICOM keyword (or tag, `0020,000D`). One that
    /// lacks any is not stored but answered 0xC000 (cannot understand, PS3.4 B.2.3), with the missing ones as Offending
    /// Element and named in the Error Comment, and [`ScpHandlers::on_store_refused`] is told. A sender that hears
    /// success may delete its copy, so ask for everything here that the application can't do without.
    ///
    /// `None` (default) goes by the SOP class: Study, Series and SOP Instance UID, which every object of a patient has,
    /// but only the SOP Instance UID for [`NON_PATIENT_STORAGE_SOP_CLASSES`]. A list goes for every SOP class, those
    /// too, and an empty one stores whatever comes (without a Study Instance UID in `S_`). A name that is no attribute,
    /// or one from the Pixel Data on, fails [`start_scp`].
    pub required_store_attributes: Option<Vec<String>>,
}

impl Default for ScpOptions {
    fn default() -> Self {
        Self {
            ae_title: "ANY-SCP".to_owned(),
            // 256 KiB - matches dcmnorm-dimse's own internal LARGE_PDU_SIZE, so this doesn't cost any
            // extra buffer pre-allocation over what the crate already budgets for a "large" PDU.
            max_pdu_length: 262_144,
            idle_timeout: Duration::from_secs(300),
            on_log: None,
            find_sop_classes: vec![
                uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND.to_owned(),
                uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND.to_owned(),
            ],
            dataset_find_sop_classes: Vec::new(),
            find_negotiation: FindNegotiation::default(),
            normalized_sop_classes: Vec::new(),
            max_normalized_data_set_bytes: DEFAULT_MAX_NORMALIZED_DATA_SET_BYTES,
            storage_transfer_syntax: None,
            required_store_attributes: None,
        }
    }
}

#[derive(Debug)]
pub enum ScpError {
    Io(std::io::Error),
}

impl fmt::Display for ScpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "I/O error: {error}"),
        }
    }
}

impl std::error::Error for ScpError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
        }
    }
}

impl From<std::io::Error> for ScpError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

/// A running SCP. Dropping this without calling [`DicomScp::stop`] leaves the listener thread
/// running in the background (it is not tied to this handle's lifetime) - always call `stop()`
/// during shutdown.
pub struct DicomScp {
    stop_flag: Arc<AtomicBool>,
    local_addr: SocketAddr,
    accept_thread: Option<std::thread::JoinHandle<()>>,
}

impl DicomScp {
    pub fn local_port(&self) -> u16 {
        self.local_addr.port()
    }

    /// Stops accepting new associations and waits for the accept loop to exit. Associations
    /// already in progress on their own connection threads are not interrupted - each finishes
    /// (or times out via `idle_timeout`) independently.
    pub fn stop(mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        // Unblock the listener thread's blocking accept() call with a throwaway local
        // connection - it's dropped immediately once the accept loop observes the stop flag.
        let _ = TcpStream::connect(("127.0.0.1", self.local_addr.port()));
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
    }
}

/// Starts listening on `port` (0 binds an ephemeral port - see [`DicomScp::local_port`]),
/// accepting DICOM associations and dispatching C-ECHO/C-STORE/C-FIND/C-MOVE requests.
/// C-STORE'd instances are written under `cache_path` as
/// `S_<StudyInstanceUID>/<Modality>_<SOPInstanceUID>.dcm` (a missing or empty Modality is `UN`).
/// The data set is always stored as received; only the name is made file-name safe: characters
/// outside `[A-Za-z0-9._-]` become `_`, runs of `..` become `_`, each part is cut to 128
/// characters, and a UID that had to be changed gets `_<8 hex digits>` (FNV-1a of the original)
/// appended so different UIDs can't share a name (e.g. Modality `CT\PT` -> `CT_PT`, SOP Instance
/// UID `1.2..3` -> `1.2_3_<hash>`). One without a Study, Series or SOP Instance UID is refused (see
/// [`ScpOptions::required_store_attributes`]). Accepts every proposed presentation
/// context regardless of abstract syntax (`ServerAssociationOptions::promiscuous`), matching a
/// permissive "accept anything a real sender proposes" SCP rather than a curated allow-list; a
/// C-FIND whose SOP class is not in [`ScpOptions::find_sop_classes`] is refused per message
/// (0x0122) instead. A C-CANCEL-RQ during a C-FIND ends it with 0xFE00; one after the final
/// response is ignored.
pub fn start_scp(
    port: u16,
    cache_path: PathBuf,
    handlers: Arc<dyn ScpHandlers>,
    options: ScpOptions,
) -> Result<DicomScp, ScpError> {
    if let Some(ref ts_uid) = options.storage_transfer_syntax {
        super::streaming_transcode::validate_storage_transfer_syntax(ts_uid).map_err(|msg| {
            ScpError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))
        })?;
    }
    let requirements = StoreRequirements::new(options.required_store_attributes.as_deref())
        .map(Arc::new)
        .map_err(|msg| ScpError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, msg)))?;
    let listener = TcpListener::bind(("0.0.0.0", port))?;
    let local_addr = listener.local_addr()?;
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_flag_thread = stop_flag.clone();

    let accept_thread = std::thread::spawn(move || loop {
        let stream = match listener.accept() {
            Ok((stream, _peer)) => stream,
            Err(_) => break,
        };
        if stop_flag_thread.load(Ordering::SeqCst) {
            break;
        }

        let handlers = handlers.clone();
        let cache_path = cache_path.clone();
        let options = options.clone();
        let requirements = requirements.clone();
        std::thread::spawn(move || {
            handle_association(stream, &cache_path, &handlers, &options, &requirements);
        });
    });

    Ok(DicomScp {
        stop_flag,
        local_addr,
        accept_thread: Some(accept_thread),
    })
}

/// The AE title that the requestor called, or the SCP's own if it left it blank.
fn called_ae_title(association: &ServerAssociation<TcpStream>, options: &ScpOptions) -> String {
    match association.called_ae_title().trim() {
        "" => options.ae_title.clone(),
        called => called.to_owned(),
    }
}

fn handle_association(
    stream: TcpStream,
    cache_path: &Path,
    handlers: &Arc<dyn ScpHandlers>,
    options: &ScpOptions,
    requirements: &StoreRequirements,
) {
    let logger = options.on_log.as_deref();
    let peer = stream
        .peer_addr()
        .map(|addr| addr.to_string())
        .unwrap_or_else(|_| "<unknown>".to_owned());

    log_event(logger, || {
        format!(
            "accepting association from {peer} (AE title {:?}, max PDU {})",
            options.ae_title, options.max_pdu_length
        )
    });

    let mut association_options = ServerAssociationOptions::new()
        .ae_title(options.ae_title.clone())
        .promiscuous(true)
        .max_pdu_length(options.max_pdu_length)
        .read_timeout(options.idle_timeout)
        .write_timeout(options.idle_timeout);
    for sop_class in &options.normalized_sop_classes {
        association_options = association_options.accept_role_selection(sop_class);
    }
    if options.find_negotiation != FindNegotiation::default() {
        for sop_class in [
            uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND,
            uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND,
        ] {
            association_options = association_options
                .accept_extended_negotiation(sop_class, options.find_negotiation.to_bytes());
        }
    }
    for sop_class in MPPS_SOP_CLASSES
        .iter()
        .chain(&[uids::STORAGE_COMMITMENT_PUSH_MODEL])
    {
        if !options
            .normalized_sop_classes
            .iter()
            .any(|listed| listed == sop_class)
        {
            association_options = association_options.refuse_abstract_syntax(*sop_class);
        }
    }

    let mut association = match association_options.establish(stream) {
        Ok(association) => {
            log_event(logger, || {
                let contexts = association.presentation_contexts();
                // `promiscuous(true)` only bypasses the *abstract syntax* check - dcmnorm-dimse still
                // negotiates a transfer syntax per context against its own registry's supported
                // set, and a context whose only proposed transfer syntax isn't supported (e.g. a
                // JPEG variant this build's registry can't decode) comes back here with `reason
                // != Acceptance` and a bogus placeholder transfer_syntax - not actually usable by
                // the peer for that context, even though it's still present in this list. Every
                // context is logged with its real outcome so that's visible up front, instead of
                // silently hiding a failure mode: a peer proposing several presentation
                // contexts, releasing without ever sending a C-STORE, and this line alone
                // giving no hint that most of them may have actually been rejected.
                let accepted_count = contexts
                    .iter()
                    .filter(|pc| pc.reason == PresentationContextResultReason::Acceptance)
                    .count();
                let negotiated = contexts
                    .iter()
                    .map(|pc| {
                        format!(
                            "#{} {} / {} ({:?})",
                            pc.id, pc.abstract_syntax, pc.transfer_syntax, pc.reason
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                // The requestor's AE title too: lets a log reader tell which sender each association was from.
                let calling_ae_title = association.peer_ae_title().trim().replace('"', "'");
                format!(
                    "association with {peer} established; negotiated presentation context(s) \
                     ({accepted_count}/{} accepted): [{negotiated}]; calling AE title {calling_ae_title:?}",
                    contexts.len()
                )
            });
            for role in association.role_selections() {
                log_event(logger, || {
                    format!(
                        "association with {peer}: accepted the proposed roles for {}: requestor as SCU {}, as SCP {}",
                        role.sop_class_uid,
                        u8::from(role.scu_role),
                        u8::from(role.scp_role)
                    )
                });
            }
            for answer in association.extended_negotiations() {
                log_event(logger, || {
                    format!(
                        "association with {peer}: extended negotiation for {}: accepted [{}]",
                        answer.sop_class_uid,
                        FindNegotiation::from_bytes(&answer.application_info)
                            .names(false)
                            .join(", ")
                    )
                });
            }
            association
        }
        Err(error) => {
            log_event(logger, || {
                format!("association with {peer} rejected: {error}")
            });
            return;
        }
    };

    let calling_ae_title = association.peer_ae_title().trim().to_owned();
    let called_ae_title = called_ae_title(&association, options);
    let association_info = AssociationInfo {
        calling_ae_title: &calling_ae_title,
        called_ae_title: &called_ae_title,
        peer: &peer,
    };

    let mut stored_instances_by_study: HashMap<String, Vec<String>> = HashMap::new();
    // A message read while polling for a C-CANCEL-RQ during a C-FIND that turned out to be something else; handled next.
    let mut deferred: Option<Incoming> = None;

    loop {
        // Message-level (dcmnorm-dimse's `message.rs`): a sender may put the command and the first fragment of its data set
        // in one PDU and the rest in later ones (dcm4che does), so PDU boundaries are never used as message boundaries.
        let received = match deferred.take() {
            Some(incoming) => Ok(incoming),
            None => association.receive_command(),
        };
        let incoming = match received {
            Ok(incoming) => incoming,
            Err(error) => {
                log_event(logger, || {
                    format!("association with {peer} closed: {error}")
                });
                break;
            }
        };

        match incoming {
            Incoming::Pdu(Pdu::ReleaseRQ) => {
                // Logged before the reply is sent (matching every other log/act pairing in this
                // file) rather than after: `assoc.release()` on the SCU side returns as soon as
                // it reads A-RELEASE-RP off the wire, which races this thread's next instruction
                // otherwise - logging first guarantees a caller that just observed `*_scu` return
                // has also already observed this line.
                log_event(logger, || format!("association with {peer} released"));
                let _ = association.send(&Pdu::ReleaseRP);
                break;
            }
            Incoming::Pdu(Pdu::AbortRQ { .. }) => {
                log_event(logger, || {
                    format!("association with {peer} aborted by peer")
                });
                break;
            }
            Incoming::Command {
                presentation_context_id: pc_id,
                data: command_data,
            } => {
                let Ok(command) = InMemDicomObject::read_dataset_with_ts(
                    command_data.as_slice(),
                    implicit_vr_le(),
                ) else {
                    log_event(logger, || {
                        format!("association with {peer} closed: failed to parse DIMSE command")
                    });
                    break;
                };
                let Some(negotiated_ts) = negotiated_transfer_syntax(&association, pc_id) else {
                    log_event(logger, || {
                        format!("association with {peer} closed: no negotiated presentation context #{pc_id}")
                    });
                    break;
                };

                let command_field = command_u16(&command, tags::COMMAND_FIELD);
                // Why the association ends, when the operation can say more than that it failed.
                let mut close_reason: Option<String> = None;
                let outcome = match command_field {
                    0x0030 => handle_echo(&mut association, pc_id, &command, logger),
                    0x0001 => handle_store(
                        &mut association,
                        pc_id,
                        &command,
                        negotiated_ts,
                        options.storage_transfer_syntax.as_deref(),
                        cache_path,
                        requirements,
                        handlers.as_ref(),
                        &association_info,
                        &mut stored_instances_by_study,
                        logger,
                    ),
                    0x0020 => handle_find(
                        &mut association,
                        pc_id,
                        &command,
                        negotiated_ts,
                        handlers,
                        options,
                        &association_info,
                        &mut deferred,
                        &mut close_reason,
                        logger,
                    ),
                    0x0021 => handle_move(
                        &mut association,
                        pc_id,
                        &command,
                        negotiated_ts,
                        handlers.as_ref(),
                        &association_info,
                        logger,
                    ),
                    0x0100 | 0x0120 | 0x0130 | 0x0140
                        if takes_normalized(&command, &options.normalized_sop_classes) =>
                    {
                        handle_normalized(
                            &mut association,
                            pc_id,
                            &command,
                            negotiated_ts,
                            handlers,
                            options,
                            &peer,
                            logger,
                        )
                    }
                    // N-GET, N-DELETE and an operation the SOP class doesn't have here: answered, so the requestor
                    // isn't left waiting and the association stays usable.
                    0x0100 | 0x0110 | 0x0120 | 0x0130 | 0x0140 | 0x0150 => {
                        handle_unsupported_normalized(&mut association, pc_id, &command, logger)
                    }
                    // C-CANCEL-RQ with no C-FIND in progress (it arrived after the final response): nothing to cancel,
                    // and C-CANCEL has no response (PS3.7 9.3.2.3), so it is ignored rather than closing the association.
                    0x0FFF => {
                        let cancelled_id =
                            command_u16(&command, tags::MESSAGE_ID_BEING_RESPONDED_TO);
                        log_event(logger, || {
                            format!("received C-CANCEL-RQ (message id being responded to {cancelled_id}) with no C-FIND in progress; ignored")
                        });
                        Ok(())
                    }
                    _ => Err(()),
                };
                if outcome.is_err() {
                    log_event(logger, || {
                        let reason = close_reason.unwrap_or_else(|| {
                            format!("error handling command field 0x{command_field:04X}")
                        });
                        format!("association with {peer} closed: {reason}")
                    });
                    break;
                }
            }
            _ => {
                log_event(logger, || {
                    format!("association with {peer} closed: unexpected PDU")
                });
                break;
            }
        }
    }

    if stored_instances_by_study.is_empty() {
        // Deliberately explicit rather than just an absence of "received C-STORE-RQ" lines - an
        // association that connects, negotiates presentation contexts, and releases/aborts
        // without ever sending a C-STORE is easy to miss when scanning logs by eye, and looks
        // identical to a real C-STORE whose own logging got lost - this line rules that out.
        log_event(logger, || {
            format!("association with {peer} ended with no C-STORE received")
        });
    } else {
        log_event(logger, || {
            let total_instances: usize = stored_instances_by_study.values().map(Vec::len).sum();
            let study_count = stored_instances_by_study.len();
            format!(
                "association with {peer} stored {total_instances} instance(s) across {study_count} stud{} before ending",
                if study_count == 1 { "y" } else { "ies" }
            )
        });
        handlers.on_association_complete_from(&association_info, &stored_instances_by_study);
    }
}

fn negotiated_transfer_syntax(
    association: &ServerAssociation<TcpStream>,
    pc_id: u8,
) -> Option<&'static TransferSyntax> {
    let pc = association
        .presentation_contexts()
        .iter()
        .find(|pc| pc.id == pc_id)?;
    transfer_syntax(&pc.transfer_syntax).ok()
}

fn command_u16(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> u16 {
    command
        .element(tag)
        .ok()
        .and_then(|element| element.to_int::<u16>().ok())
        .unwrap_or(0)
}

fn command_str(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<String> {
    command
        .element(tag)
        .ok()
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim().to_owned())
}

fn element_str(object: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<String> {
    object
        .element(tag)
        .ok()
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim().to_owned())
}

fn send_command(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
) -> Result<(), ()> {
    let mut data = Vec::with_capacity(128);
    command
        .write_dataset_with_ts(&mut data, implicit_vr_le())
        .map_err(|_| ())?;
    association
        .send(&Pdu::PData {
            data: vec![PDataValue {
                presentation_context_id: pc_id,
                value_type: PDataValueType::Command,
                is_last: true,
                data,
            }],
        })
        .map_err(|_| ())
}

/// Sends a data set as one or more P-DATA-TF PDUs, each within the peer's negotiated maximum PDU
/// length (a C-FIND match with long sequences can exceed it).
fn send_data(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    data: Vec<u8>,
) -> Result<(), ()> {
    use std::io::Write as _;
    let mut writer = association.send_pdata(pc_id);
    writer.write_all(&data).map_err(|_| ())?;
    writer.finish().map_err(|_| ())
}

/// The data set that follows the request command just received, reassembled from however many PDVs/PDUs the sender used.
fn receive_data(
    association: &mut ServerAssociation<TcpStream>,
    logger: Option<&dyn DimseLogger>,
) -> Result<Vec<u8>, ()> {
    association.receive_data_set().map_err(|error| {
        log_event(logger, || {
            format!("failed to receive data set PDU(s): {error}")
        });
    })
}

fn handle_echo(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let message_id = command_u16(command, tags::MESSAGE_ID);
    log_event(logger, || {
        format!("received C-ECHO-RQ (message id {message_id})")
    });

    let response = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, uids::VERIFICATION),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8030])),
        DataElement::new(
            tags::MESSAGE_ID_BEING_RESPONDED_TO,
            VR::US,
            dicom_value!(U16, [message_id]),
        ),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0101]),
        ),
        DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
    ]);
    log_event(logger, || "sending C-ECHO-RSP: status=0x0000".to_owned());
    send_command(association, pc_id, &response)
}

#[allow(clippy::too_many_arguments)]
fn handle_store(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    negotiated_ts: &'static TransferSyntax,
    storage_transfer_syntax: Option<&str>,
    cache_path: &Path,
    requirements: &StoreRequirements,
    handlers: &dyn ScpHandlers,
    association_info: &AssociationInfo<'_>,
    stored_instances_by_study: &mut HashMap<String, Vec<String>>,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let message_id = command_u16(command, tags::MESSAGE_ID);
    let affected_sop_class_uid =
        command_str(command, tags::AFFECTED_SOP_CLASS_UID).unwrap_or_default();
    let affected_sop_instance_uid =
        command_str(command, tags::AFFECTED_SOP_INSTANCE_UID).unwrap_or_default();

    log_event(logger, || {
        format!("received C-STORE-RQ: SOP instance {affected_sop_instance_uid}")
    });

    let mut facts = StoreFacts::default();
    let mut refused: Option<String> = None;
    let status = match receive_and_store_dataset(
        association,
        pc_id,
        negotiated_ts,
        storage_transfer_syntax,
        &affected_sop_class_uid,
        &affected_sop_instance_uid,
        cache_path,
        requirements,
        &mut facts,
        stored_instances_by_study,
        logger,
    ) {
        Ok(status) => status,
        Err(StoreReceiveError::Transport(message)) => {
            log_event(logger, || {
                format!("failed to receive data set PDU(s): {message}")
            });
            return Err(());
        }
        Err(StoreReceiveError::Processing(error)) => {
            log_event(logger, || {
                format!("failed to store C-STORE dataset for SOP instance {affected_sop_instance_uid}: {error}")
            });
            // 0xC000: "Processing failure" (PS3.7 Annex C, generic non-specific failure) - matches
            // the Status this SCP's predecessor (dcmjs-dimse) used for any C-STORE write failure.
            refused = Some(error.error);
            0xC000
        }
    };

    log_event(logger, || {
        format!("sending C-STORE-RSP: status=0x{status:04X}")
    });

    let mut elements = vec![
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, &affected_sop_class_uid),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
        DataElement::new(
            tags::MESSAGE_ID_BEING_RESPONDED_TO,
            VR::US,
            dicom_value!(U16, [message_id]),
        ),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0101]),
        ),
        DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [status])),
        DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, &affected_sop_instance_uid),
        ),
    ];
    if !facts.missing.is_empty() {
        // Both go with 0xCxxx (PS3.4 B.2.3).
        let names = facts.missing_names().join(", ");
        let mut comment = format!("missing attribute: {names}");
        if comment.len() > 64 {
            comment = format!("missing {names}");
        }
        elements.push(DataElement::new(
            tags::OFFENDING_ELEMENT,
            VR::AT,
            PrimitiveValue::Tags(facts.missing.iter().copied().collect()),
        ));
        elements.push(DataElement::new(
            tags::ERROR_COMMENT,
            VR::LO,
            dicom_value!(Str, error_comment_lo(&comment)),
        ));
    }
    let response = InMemDicomObject::command_from_element_iter(elements);
    let sent = send_command(association, pc_id, &response);
    if let Some(error) = refused {
        handlers.on_store_refused(&StoreRefusal {
            association: association_info,
            sop_class_uid: &affected_sop_class_uid,
            sop_instance_uid: &affected_sop_instance_uid,
            study_instance_uid: facts.study_instance_uid.as_deref(),
            series_instance_uid: facts.series_instance_uid.as_deref(),
            status,
            error: &error,
            missing_attributes: &facts.missing_names(),
        });
    }
    sent
}

enum StoreReceiveError {
    /// Wire/PDU error — the association cannot continue cleanly.
    Transport(String),
    /// Dataset parse, encode, or filesystem error after the wire message was completely drained.
    Processing(StoreFailure),
}

/// Why a received data set wasn't stored.
#[derive(Debug, Clone)]
struct StoreFailure {
    /// For the application as well: no values of the data set.
    error: String,
    /// More for the log only, as it may have such values.
    detail: Option<String>,
}

impl StoreFailure {
    fn new(error: impl Into<String>) -> Self {
        Self {
            error: error.into(),
            detail: None,
        }
    }

    fn with_detail(error: impl Into<String>, detail: impl fmt::Display) -> Self {
        Self {
            error: error.into(),
            detail: Some(detail.to_string()),
        }
    }
}

impl fmt::Display for StoreFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.error)?;
        match &self.detail {
            Some(detail) => write!(formatter, ": {detail}"),
            None => Ok(()),
        }
    }
}

struct ScpTempFile {
    path: PathBuf,
    file: Option<File>,
    persisted: bool,
}

impl ScpTempFile {
    fn create_in(dir: &Path) -> Result<Self, std::io::Error> {
        std::fs::create_dir_all(dir)?;
        let pid = std::process::id();
        for _ in 0..64 {
            let seq = SCP_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = dir.join(format!(".dcmnorm-scp-{pid}-{seq}.tmp"));
            let mut opts = OpenOptions::new();
            opts.read(true).write(true).create_new(true);
            match opts.open(&candidate) {
                Ok(file) => {
                    return Ok(Self {
                        path: candidate,
                        file: Some(file),
                        persisted: false,
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not allocate unique SCP temp file",
        ))
    }

    fn file(&self) -> &File {
        self.file.as_ref().expect("temp file open")
    }

    fn file_mut(&mut self) -> &mut File {
        self.file.as_mut().expect("temp file open")
    }

    fn persist(mut self, target: &Path) -> Result<(), std::io::Error> {
        let temp_path = self.path.clone();
        self.persisted = true;
        drop(self.file.take());

        // Preserve existing destination permissions on overwrite (matching TempOutputFile::persist),
        // while avoiding granting group access if a setgid directory assigned a different GID.
        #[cfg(unix)]
        if let (Ok(existing_meta), Ok(temp_meta)) =
            (std::fs::metadata(target), std::fs::metadata(&temp_path))
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let mut mode = existing_meta.permissions().mode() & 0o777;
            if temp_meta.gid() != existing_meta.gid() {
                mode &= !0o070;
            }
            let _ = std::fs::set_permissions(&temp_path, std::fs::Permissions::from_mode(mode));
        }

        if let Err(err) = super::streaming_transcode::replace_file_atomically(&temp_path, target) {
            let _ = std::fs::remove_file(&temp_path);
            return Err(err);
        }
        Ok(())
    }
}

impl Drop for ScpTempFile {
    fn drop(&mut self) {
        if !self.persisted {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Longest a sanitized path component may be before the collision hash is appended.
const SCP_PATH_COMPONENT_MAX_LEN: usize = 128;
/// Longest the Modality part of a stored file name may be, so the whole name
/// (`<modality>_<sop>_<hash>.dcm`, at most 64 + 1 + 128 + 9 + 4 = 206 bytes) fits the usual
/// 255-byte file-name limit.
const SCP_MODALITY_NAME_MAX_LEN: usize = 64;

/// The file name of a stored instance from its received Modality and the already sanitized SOP
/// Instance UID: a missing or empty Modality is `UN`, a long one is cut to
/// [`SCP_MODALITY_NAME_MAX_LEN`].
fn scp_instance_file_name(modality: &str, sop_name: &str) -> String {
    let mut modality_name = scp_safe_path_component(modality, false);
    if modality_name.is_empty() {
        modality_name = "UN".to_owned();
    }
    // ASCII only by now, so cutting by bytes is cutting by characters; a cut can't leave "..":
    // the component has no dot runs and is followed by '_'.
    modality_name.truncate(SCP_MODALITY_NAME_MAX_LEN);
    format!("{modality_name}_{sop_name}.dcm")
}

/// 32-bit FNV-1a, used only to give a sanitized UID a short, stable disambiguating suffix.
fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// Turns a received value (Modality, StudyInstanceUID, SOPInstanceUID) into a file-name safe
/// path component. Only the name is affected: the stored data set keeps the value as received.
///
/// Leading/trailing whitespace and NUL padding are trimmed; every character outside
/// `[A-Za-z0-9._-]` becomes `_`; every run of two or more dots becomes `_` (so the result can
/// never be `.`, `..` or contain `..`); a lone `.` becomes `_`; the result is cut to
/// [`SCP_PATH_COMPONENT_MAX_LEN`] characters. When `hash_if_changed` is set and any of that
/// changed the (trimmed) value, `_` plus the first 8 hex digits of its FNV-1a hash are appended,
/// so two UIDs that differ only in unsafe characters cannot share a name. An empty (after
/// trimming) value yields an empty string; the caller decides what that means.
pub(super) fn scp_safe_path_component(value: &str, hash_if_changed: bool) -> String {
    let trimmed = value.trim_matches(|c: char| c.is_whitespace() || c == '\0');
    let mut out = String::with_capacity(trimmed.len().min(SCP_PATH_COMPONENT_MAX_LEN + 9));
    let mut dots = 0usize;
    let flush_dots = |out: &mut String, dots: usize| match dots {
        0 => {}
        1 => out.push('.'),
        _ => out.push('_'),
    };
    for c in trimmed.chars() {
        if c == '.' {
            dots += 1;
            continue;
        }
        flush_dots(&mut out, dots);
        dots = 0;
        out.push(if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
            c
        } else {
            '_'
        });
    }
    flush_dots(&mut out, dots);
    if out == "." {
        out = "_".to_owned();
    }
    // Every character is ASCII by now, so truncating by bytes is truncating by characters.
    out.truncate(SCP_PATH_COMPONENT_MAX_LEN);
    if hash_if_changed && out != trimmed {
        out.push_str(&format!("_{:08x}", fnv1a_32(trimmed.as_bytes())));
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn receive_and_store_dataset(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    negotiated_ts: &'static TransferSyntax,
    storage_transfer_syntax: Option<&str>,
    affected_sop_class_uid: &str,
    affected_sop_instance_uid: &str,
    cache_path: &Path,
    requirements: &StoreRequirements,
    facts: &mut StoreFacts,
    stored_instances_by_study: &mut HashMap<String, Vec<String>>,
    logger: Option<&dyn DimseLogger>,
) -> Result<u16, StoreReceiveError> {
    let mut temp = match ScpTempFile::create_in(cache_path) {
        Ok(temp) => temp,
        Err(err) => {
            // Drain the incoming dataset so the association stays aligned for C-STORE-RSP 0xC000.
            let mut reader = association.receive_data_set_reader(pc_id);
            reader
                .drain_to_end()
                .map_err(|e| StoreReceiveError::Transport(e.to_string()))?;
            return Err(StoreReceiveError::Processing(StoreFailure::new(format!(
                "creating temp file in {}: {err}",
                cache_path.display()
            ))));
        }
    };

    let want_on_the_fly_transcode = storage_transfer_syntax.filter(|uid| {
        let target = normalize_transfer_syntax_uid(uid);
        !target.is_empty()
            && target != normalize_transfer_syntax_uid(negotiated_ts.uid())
            && !matches!(negotiated_ts.codec(), Codec::Dataset(_))
    });

    let (study_instance_uid, modality) = if let Some(target_uid) = want_on_the_fly_transcode {
        let temp_path = temp.path.clone();
        let mut pdata = association.receive_data_set_reader(pc_id);
        let mut refused = None;
        match receive_and_transcode_stream_to_file(
            &mut pdata,
            negotiated_ts,
            target_uid,
            affected_sop_class_uid,
            affected_sop_instance_uid,
            &mut |dataset| {
                facts
                    .check(
                        requirements,
                        affected_sop_class_uid,
                        affected_sop_instance_uid,
                        dataset,
                    )
                    .map_err(|failure| refused.insert(failure).to_string())
            },
            temp.file_mut(),
            &temp_path,
        ) {
            Ok(pair) => {
                // Ensure any remaining unread bytes (e.g. trailing empty final PDV) are drained.
                pdata
                    .drain_to_end()
                    .map_err(|e| StoreReceiveError::Transport(e.to_string()))?;
                pair
            }
            Err(err) => {
                if let Some(wire_err) = pdata.wire_error() {
                    return Err(StoreReceiveError::Transport(wire_err.to_owned()));
                }
                pdata
                    .drain_to_end()
                    .map_err(|e| StoreReceiveError::Transport(e.to_string()))?;
                return Err(StoreReceiveError::Processing(refused.unwrap_or_else(
                    || {
                        StoreFailure::with_detail(
                            "reading or converting the received dataset failed",
                            err,
                        )
                    },
                )));
            }
        }
    } else {
        // Default passthrough streaming: write the ~200-byte Part 10 File Meta header directly,
        // stream incoming Data PDVs straight to disk via PDataReader (distinguishing wire errors
        // from disk-write errors so a disk failure drains the PDVs and returns 0xC000 instead of
        // dropping the association), then validate full element/PixelData structure in O(1) RAM
        // before publishing.
        let meta = FileMetaTableBuilder::new()
            .transfer_syntax(negotiated_ts.uid())
            .media_storage_sop_class_uid(affected_sop_class_uid)
            .media_storage_sop_instance_uid(affected_sop_instance_uid)
            .build()
            .map_err(|e| {
                StoreReceiveError::Processing(StoreFailure::new(format!(
                    "building file meta table: {e}"
                )))
            })?;
        {
            let mut pdata = association.receive_data_set_reader(pc_id);
            let mut writer = BufWriter::new(temp.file());
            if let Err(err) = meta.write_to(&mut writer) {
                pdata
                    .drain_to_end()
                    .map_err(|e| StoreReceiveError::Transport(e.to_string()))?;
                return Err(StoreReceiveError::Processing(StoreFailure::new(format!(
                    "writing Part 10 header: {err}"
                ))));
            }
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = std::io::Read::read(&mut pdata, &mut buf)
                    .map_err(|e| StoreReceiveError::Transport(e.to_string()))?;
                if n == 0 {
                    break;
                }
                if let Err(err) = writer.write_all(&buf[..n]) {
                    pdata
                        .drain_to_end()
                        .map_err(|e| StoreReceiveError::Transport(e.to_string()))?;
                    return Err(StoreReceiveError::Processing(StoreFailure::new(format!(
                        "writing received dataset to disk: {err}"
                    ))));
                }
            }
            if let Err(err) = writer.flush() {
                return Err(StoreReceiveError::Processing(StoreFailure::new(format!(
                    "flushing received dataset: {err}"
                ))));
            }
        }

        // Validate element headers, native PixelData length, and encapsulated sequence delimiter
        // (FFFE,E0DD) using O(1)-RAM seeking instead of loading PixelData into memory.
        let validated_obj = match OpenFileOptions::new()
            .read_preamble(ReadPreamble::Always)
            .open_file_deferring_pixel_data(&temp.path)
        {
            Ok(Some((obj, _, _))) => obj,
            Ok(None) => {
                // Dataset-level codec (e.g. Deflated Explicit VR LE): validate via full parse.
                super::io::read_dicom_file(&temp.path).map_err(|e| {
                    StoreReceiveError::Processing(StoreFailure::with_detail(
                        "validating deflated dataset failed",
                        e,
                    ))
                })?
            }
            Err(e) => {
                return Err(StoreReceiveError::Processing(StoreFailure::with_detail(
                    "validating received dataset failed",
                    e,
                )));
            }
        };
        facts
            .check(
                requirements,
                affected_sop_class_uid,
                affected_sop_instance_uid,
                &validated_obj,
            )
            .map_err(StoreReceiveError::Processing)?;
        let study_uid = element_str(&validated_obj, tags::STUDY_INSTANCE_UID).unwrap_or_default();
        let modality =
            element_str(&validated_obj, tags::MODALITY).unwrap_or_else(|| "UN".to_owned());
        (study_uid, modality)
    };

    log_event(logger, || {
        format!(
            "received C-STORE-RQ dataset: study {study_instance_uid}, SOP instance {affected_sop_instance_uid}"
        )
    });

    // The values only shape the file name; the data set was written as received. A value that
    // isn't file-name safe (multi-valued `CT\PT`, `SR DOC`, `1.2..3`, ...) is mapped to a safe
    // name instead of refusing the instance (see `scp_safe_path_component`).
    let sop_name = scp_safe_path_component(affected_sop_instance_uid, true);
    if sop_name.is_empty() {
        return Err(StoreReceiveError::Processing(StoreFailure::new(
            "empty AffectedSOPInstanceUID in C-STORE-RQ",
        )));
    }
    let study_name = scp_safe_path_component(&study_instance_uid, true);
    let file_name = scp_instance_file_name(&modality, &sop_name);

    let study_dir = cache_path.join(format!("S_{study_name}"));
    let file_path = study_dir.join(&file_name);
    if sop_name != affected_sop_instance_uid
        || study_name != study_instance_uid
        || file_name != format!("{modality}_{affected_sop_instance_uid}.dcm")
    {
        log_event(logger, || {
            format!(
                "SOP instance {affected_sop_instance_uid}: Modality/UID not file-name safe, storing as {}",
                file_path.display()
            )
        });
    }
    if study_dir.parent() != Some(cache_path) || file_path.parent() != Some(study_dir.as_path()) {
        return Err(StoreReceiveError::Processing(StoreFailure::new(
            "resolved storage path escapes cache directory",
        )));
    }

    std::fs::create_dir_all(&study_dir).map_err(|e| {
        StoreReceiveError::Processing(StoreFailure::new(format!("creating study directory: {e}")))
    })?;
    temp.persist(&file_path).map_err(|e| {
        StoreReceiveError::Processing(StoreFailure::new(format!(
            "persisting received DICOM file: {e}"
        )))
    })?;

    stored_instances_by_study
        .entry(study_instance_uid)
        .or_default()
        .push(file_path.to_string_lossy().into_owned());

    Ok(0x0000)
}

/// The keys that every handler has always got. One that doesn't say which keys it matched may know no others.
const FIND_BASIC_KEYS: &[dcmnorm_core::Tag] = &[
    tags::STUDY_INSTANCE_UID,
    tags::STUDY_DATE,
    tags::PATIENT_NAME,
    tags::PATIENT_ID,
];

/// The attributes of a match that are sent also when the request didn't ask for them.
const FIND_RESPONSE_FIELDS: &[(&str, dcmnorm_core::Tag, VR)] = &[
    ("QueryRetrieveLevel", tags::QUERY_RETRIEVE_LEVEL, VR::CS),
    ("StudyInstanceUID", tags::STUDY_INSTANCE_UID, VR::UI),
    ("AccessionNumber", tags::ACCESSION_NUMBER, VR::SH),
    ("PatientID", tags::PATIENT_ID, VR::LO),
    ("IssuerOfPatientID", tags::ISSUER_OF_PATIENT_ID, VR::LO),
    ("PatientName", tags::PATIENT_NAME, VR::PN),
    ("PatientBirthDate", tags::PATIENT_BIRTH_DATE, VR::DA),
    ("StudyDate", tags::STUDY_DATE, VR::DA),
    ("StudyTime", tags::STUDY_TIME, VR::TM),
    ("StudyDescription", tags::STUDY_DESCRIPTION, VR::LO),
    ("ModalitiesInStudy", tags::MODALITIES_IN_STUDY, VR::CS),
    (
        "NumberOfStudyRelatedSeries",
        tags::NUMBER_OF_STUDY_RELATED_SERIES,
        VR::IS,
    ),
    (
        "NumberOfStudyRelatedInstances",
        tags::NUMBER_OF_STUDY_RELATED_INSTANCES,
        VR::IS,
    ),
];

/// Error Comment (0000,0902, LO: at most 64 characters) for a C-FIND whose SOP class is not in `find_sop_classes`.
fn unsupported_find_error_comment(sop_class_uid: &str) -> String {
    let mut comment = format!("C-FIND SOP class {sop_class_uid} not supported");
    if comment.len() > 64 {
        comment = "C-FIND SOP class not supported".to_owned();
    }
    comment
}

/// 0xFF00 / 0xFF01: a match follows (PS3.4 C.4.1.1.4).
fn is_find_pending(status: u16) -> bool {
    status == 0xFF00 || status == 0xFF01
}

/// An Error Comment (0000,0902) is LO: at most 64 characters, and the command set has no
/// SpecificCharacterSet, so only the default repertoire (printable ASCII, no backslash) can be
/// encoded; anything else becomes `?` so the status it accompanies is still sent.
fn error_comment_lo(comment: &str) -> String {
    comment
        .chars()
        .take(64)
        .map(|c| {
            if (c.is_ascii_graphic() && c != '\\') || c == ' ' {
                c
            } else {
                '?'
            }
        })
        .collect()
}

fn find_response_command(
    sop_class_uid: &str,
    message_id: u16,
    status: u16,
    error_comment: Option<String>,
) -> InMemDicomObject {
    let mut elements = vec![
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, sop_class_uid.to_owned()),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8020])),
        DataElement::new(
            tags::MESSAGE_ID_BEING_RESPONDED_TO,
            VR::US,
            dicom_value!(U16, [message_id]),
        ),
        // 0x0001: an Identifier follows (a Pending response); 0x0101: none (the final response).
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(
                U16,
                [if is_find_pending(status) {
                    0x0001
                } else {
                    0x0101
                }]
            ),
        ),
        DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [status])),
    ];
    if let Some(comment) = error_comment {
        elements.push(DataElement::new(
            tags::ERROR_COMMENT,
            VR::LO,
            dicom_value!(Str, comment),
        ));
    }
    InMemDicomObject::command_from_element_iter(elements)
}

/// Whether the peer has sent a C-CANCEL-RQ for C-FIND `message_id` (PS3.7 9.1.2.1.6), checked without blocking between
/// responses. Anything else that arrived (a stray C-CANCEL for another message id is ignored) is kept in `deferred` for
/// the association loop, so polling never loses a message.
fn find_cancel_requested(
    association: &mut ServerAssociation<TcpStream>,
    message_id: u16,
    deferred: &mut Option<Incoming>,
    logger: Option<&dyn DimseLogger>,
) -> Result<bool, ()> {
    if deferred.is_some() {
        return Ok(false);
    }
    association
        .inner_stream()
        .set_nonblocking(true)
        .map_err(|_| ())?;
    let polled = association.receive_command();
    association
        .inner_stream()
        .set_nonblocking(false)
        .map_err(|_| ())?;
    match polled {
        // Nothing (or only part of a PDU, which the receiver keeps) has arrived.
        Err(dcmnorm_dimse::Error::Io(error))
            if matches!(
                error.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            Ok(false)
        }
        Err(error) => {
            log_event(logger, || {
                format!("failed to read from the association during C-FIND: {error}")
            });
            Err(())
        }
        Ok(Incoming::Command {
            presentation_context_id,
            data,
        }) => {
            let parsed =
                InMemDicomObject::read_dataset_with_ts(data.as_slice(), implicit_vr_le()).ok();
            if let Some(command) =
                parsed.filter(|command| command_u16(command, tags::COMMAND_FIELD) == 0x0FFF)
            {
                let cancelled_id = command_u16(&command, tags::MESSAGE_ID_BEING_RESPONDED_TO);
                if cancelled_id == message_id {
                    log_event(logger, || {
                        format!(
                            "received C-CANCEL-RQ (message id being responded to {cancelled_id})"
                        )
                    });
                    return Ok(true);
                }
                log_event(logger, || {
                    format!("received C-CANCEL-RQ (message id being responded to {cancelled_id}) for another message; ignored")
                });
                return Ok(false);
            }
            *deferred = Some(Incoming::Command {
                presentation_context_id,
                data,
            });
            Ok(false)
        }
        Ok(other) => {
            *deferred = Some(other);
            Ok(false)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_find(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    negotiated_ts: &TransferSyntax,
    handlers: &Arc<dyn ScpHandlers>,
    options: &ScpOptions,
    association_info: &AssociationInfo<'_>,
    deferred: &mut Option<Incoming>,
    close_reason: &mut Option<String>,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let peer = association_info.peer;
    let find_sop_classes = &options.find_sop_classes;
    let message_id = command_u16(command, tags::MESSAGE_ID);
    let affected_sop_class_uid =
        command_str(command, tags::AFFECTED_SOP_CLASS_UID).unwrap_or_default();

    let identifier_bytes = receive_data(association, logger)?;
    let identifier =
        InMemDicomObject::read_dataset_with_ts(identifier_bytes.as_slice(), negotiated_ts)
            .map_err(|_| ())?;

    let negotiated = association
        .extended_negotiations()
        .iter()
        .find(|answer| answer.sop_class_uid == affected_sop_class_uid)
        .map(|answer| FindNegotiation::from_bytes(&answer.application_info))
        .unwrap_or_default();

    if options
        .dataset_find_sop_classes
        .iter()
        .any(|sop_class| sop_class == &affected_sop_class_uid)
    {
        let calling_ae_title = association.peer_ae_title().trim().to_owned();
        let ended = FindRequestEnded::default();
        let request = FindRequest {
            negotiated,
            sop_class_uid: &affected_sop_class_uid,
            calling_ae_title: &calling_ae_title,
            called_ae_title: association_info.called_ae_title,
            peer,
            identifier: &identifier,
            ended: &ended,
        };
        return handle_find_dataset(
            association,
            pc_id,
            message_id,
            negotiated_ts,
            handlers,
            &request,
            options.idle_timeout,
            deferred,
            logger,
        );
    }

    // Only study-level searches go to the handler: answering a Modality Worklist (or any other) C-FIND as a study search
    // would hand archived studies to a device that asked for something else (an MWL query without PatientName/PatientID
    // would match every study).
    if !find_sop_classes
        .iter()
        .any(|sop_class| sop_class == &affected_sop_class_uid)
    {
        log_event(logger, || {
            format!("received C-FIND-RQ (message id {message_id}); SOP class {affected_sop_class_uid} not supported")
        });
        // 0x0122: "SOP class not supported" (PS3.7 Annex C, general status).
        log_event(logger, || {
            "sending C-FIND-RSP: 0 match(es), final status=0x0122".to_owned()
        });
        let error_comment = unsupported_find_error_comment(&affected_sop_class_uid);
        return send_command(
            association,
            pc_id,
            &find_response_command(
                &affected_sop_class_uid,
                message_id,
                0x0122,
                Some(error_comment),
            ),
        );
    }

    let filter: HashMap<String, String> = identifier
        .iter()
        .filter(|element| !is_context_key(element))
        .filter_map(|element| {
            key_value(element)
                .filter(|value| !value.is_empty())
                .map(|value| (super::find_matching::tag_keyword(element.tag()), value))
        })
        .collect();
    let keys = find_keys(&identifier, &negotiated);
    let timezone_offset = element_str(&identifier, tags::TIMEZONE_OFFSET_FROM_UTC);

    // Logs query key names only, not values - an Identifier commonly carries PHI (PatientName,
    // PatientID) that a debug log shouldn't echo even at the debug tier. Mirrors `find_scu`'s own
    // logging of the same request shape on the SCU side.
    log_event(logger, || {
        let mut keys: Vec<&str> = keys
            .iter()
            .filter(|key| key.matching != FindKeyMatch::Universal)
            .map(|key| key.keyword.as_str())
            .collect();
        keys.sort_unstable();
        format!(
            "received C-FIND-RQ (message id {message_id}); query key(s): [{}]; SOP class {affected_sop_class_uid}",
            keys.join(", ")
        )
    });

    let level = element_str(&identifier, tags::QUERY_RETRIEVE_LEVEL)
        .unwrap_or_default()
        .to_ascii_uppercase();
    let mut patients = (level == "PATIENT"
        && affected_sop_class_uid == uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND)
        .then(HashSet::new);
    let answer = FindAnswer::new(&identifier, &level, &options.ae_title, logger);
    let mut told_unsaid = false;
    let mut match_count = 0usize;
    let mut cursor: Option<String> = None;
    let mut error_comment = None;
    let final_status = 'pages: loop {
        let page = handlers
            .on_find_page(&FindPageRequest {
                association: association_info,
                sop_class_uid: &affected_sop_class_uid,
                level: &level,
                filter: &filter,
                keys: &keys,
                negotiated,
                timezone_offset: timezone_offset.as_deref(),
                cursor: cursor.as_deref(),
            })
            .and_then(|page| {
                if page.next.is_some() && page.next == cursor {
                    return Err("on_find_page returned its own cursor as the next one".to_owned());
                }
                Ok(page)
            });
        let page = match page {
            Ok(page) => page,
            // 0xC000: "Unable to process" (generic C-FIND failure). Logged, not just swallowed - the
            // handler's own error (e.g. a malformed match JS returned, an HTTP failure it hit) is the
            // only trace of *why* a C-FIND failed, since the DIMSE status code itself carries none of
            // that detail to the SCU.
            Err(error) => {
                eprintln!("[dicom-scp] C-FIND on_find handler failed: {error}");
                break 0xC000u16;
            }
        };
        if let Some(failure) = page.failure {
            error_comment = failure.error_comment.as_deref().map(error_comment_lo);
            break match failure.status {
                0x0000 => 0xC000,
                status if is_find_pending(status) => 0xC000,
                status => status,
            };
        }
        let unsupported = match &page.unsupported_keys {
            Some(names) => requested_keys(&identifier, names),
            None => {
                if !told_unsaid {
                    told_unsaid = true;
                    log_unsaid_keys(&keys, message_id, logger);
                }
                Vec::new()
            }
        };
        let pending_status = if unsupported.is_empty() {
            0xFF00
        } else {
            log_event(logger, || {
                format!(
                    "C-FIND (message id {message_id}): the handler does not support key(s) [{}]; matches are sent \
                     with status 0xFF01",
                    unsupported.join(", ")
                )
            });
            0xFF01
        };
        let by_patient = patients.is_some() && !page.as_given;
        for study in &page.matches {
            if by_patient
                && patients
                    .as_mut()
                    .is_some_and(|sent| !is_new_patient(study, sent))
            {
                continue;
            }
            // A C-CANCEL-RQ may arrive at any time before the final response (PS3.4 C.4.1.3.1): stop sending
            // matches and answer 0xFE00. Checked before each match (the handler may have taken a while).
            if find_interrupted(
                association,
                message_id,
                match_count,
                deferred,
                close_reason,
                logger,
            )? {
                break 'pages 0xFE00u16;
            }
            let match_bytes =
                answer.match_bytes(study, by_patient, &unsupported, negotiated_ts, logger)?;
            // Pending: another match follows, all keys supported (0xFF00) or not (0xFF01), PS3.4 C.4.1.1.4.
            send_command(
                association,
                pc_id,
                &find_response_command(&affected_sop_class_uid, message_id, pending_status, None),
            )
            .and_then(|()| send_data(association, pc_id, match_bytes))
            .map_err(|()| *close_reason = Some(find_connection_lost(match_count)))?;
            match_count += 1;
        }
        // Also before asking for the next page: nobody may be waiting for it any more.
        if find_interrupted(
            association,
            message_id,
            match_count,
            deferred,
            close_reason,
            logger,
        )? {
            // 0xFE00: "Matching terminated due to Cancel request" (PS3.4 C.4.1.1.4).
            break 0xFE00u16;
        }
        cursor = page.next;
        if cursor.is_none() {
            break 0x0000u16;
        }
    };

    log_event(logger, || {
        format!("sending C-FIND-RSP: {match_count} match(es), final status=0x{final_status:04X}")
    });

    send_command(
        association,
        pc_id,
        &find_response_command(
            &affected_sop_class_uid,
            message_id,
            final_status,
            error_comment,
        ),
    )
    .map_err(|()| *close_reason = Some(find_connection_lost(match_count)))
}

/// Why the association ended when its requestor went away in the middle of a C-FIND.
fn find_connection_lost(match_count: usize) -> String {
    format!("the requestor closed the connection during C-FIND, after {match_count} match(es) had been sent")
}

/// Whether to stop answering C-FIND `message_id`: `Ok(true)` when the requestor cancelled it (see
/// [`find_cancel_requested`]) or asked to release the association, `Err`, with `close_reason` set, when the requestor is gone.
fn find_interrupted(
    association: &mut ServerAssociation<TcpStream>,
    message_id: u16,
    match_count: usize,
    deferred: &mut Option<Incoming>,
    close_reason: &mut Option<String>,
    logger: Option<&dyn DimseLogger>,
) -> Result<bool, ()> {
    let cancelled = find_cancel_requested(association, message_id, deferred, logger)
        .map_err(|()| *close_reason = Some(find_connection_lost(match_count)))?;
    if matches!(deferred, Some(Incoming::Pdu(Pdu::AbortRQ { .. }))) {
        *close_reason = Some(format!(
            "aborted by the requestor during C-FIND, after {match_count} match(es) had been sent"
        ));
        return Err(());
    }
    // It stays deferred, so the association loop answers it once this C-FIND has its final response.
    if matches!(deferred, Some(Incoming::Pdu(Pdu::ReleaseRQ))) {
        log_event(logger, || {
            format!("the requestor released the association during C-FIND, after {match_count} match(es) had been sent")
        });
        return Ok(true);
    }
    Ok(cancelled)
}

/// The keys in `names` (as in [`FindPage::unsupported_keys`]) that `identifier` has.
fn requested_keys(identifier: &InMemDicomObject, names: &[String]) -> Vec<String> {
    let paths = super::find_matching::find_query_key_paths(identifier);
    let tags: Vec<dcmnorm_core::Tag> = identifier.iter().map(|element| element.tag()).collect();
    names
        .iter()
        .filter(|name| {
            paths.contains(name)
                || StandardDataDictionary
                    .parse_tag(name)
                    .is_some_and(|tag| tags.contains(&tag))
        })
        .cloned()
        .collect()
}

/// Names the matching keys that a handler which doesn't say what it supports may have ignored: all but the ones every
/// handler has always got.
fn log_unsaid_keys(keys: &[FindKey], message_id: u16, logger: Option<&dyn DimseLogger>) {
    let unsaid: Vec<&str> = keys
        .iter()
        .filter(|key| {
            key.matching != FindKeyMatch::Universal && !FIND_BASIC_KEYS.contains(&key.tag)
        })
        .map(|key| key.keyword.as_str())
        .collect();
    if !unsaid.is_empty() {
        log_event(logger, || {
            format!(
                "C-FIND (message id {message_id}): the handler does not say whether it matches key(s) [{}]; if it \
                 ignores them, the answer has more than was asked for",
                unsaid.join(", ")
            )
        });
    }
}

/// The attributes of a match that are the patient's (PS3.4 Table C.6-1): a PATIENT level response has no others.
const FIND_PATIENT_FIELDS: &[&str] = &[
    "PatientID",
    "IssuerOfPatientID",
    "PatientName",
    "PatientBirthDate",
    "PatientBirthTime",
    "PatientSex",
    "OtherPatientNames",
    "EthnicGroup",
    "PatientComments",
    "NumberOfPatientRelatedStudies",
    "NumberOfPatientRelatedSeries",
    "NumberOfPatientRelatedInstances",
];

/// Whether the patient of `study` is not in `sent` yet; adds them. The Patient ID is what identifies a patient (the
/// unique key of the PATIENT level, PS3.4 C.6.1.1.2), within its issuer if the match has one: name and birth date only
/// describe them, and may be written differently from study to study. Without a Patient ID always true.
fn is_new_patient(study: &HashMap<String, String>, sent: &mut HashSet<[String; 2]>) -> bool {
    let key = ["PatientID", "IssuerOfPatientID"].map(|keyword| {
        study
            .get(keyword)
            .map(|value| value.trim().to_owned())
            .unwrap_or_default()
    });
    key[0].is_empty() || sent.insert(key)
}

/// What the matches of one C-FIND are sent with.
struct FindAnswer<'a> {
    /// The request's Query/Retrieve Level, which each response repeats.
    level: &'a str,
    retrieve_ae_title: &'a str,
    /// The attributes to send besides [`FIND_RESPONSE_FIELDS`], if a match has them: the ones the request asks for, and
    /// the unique keys of a series or image.
    others: Vec<(String, dcmnorm_core::Tag, VR)>,
    /// The Required keys (PS3.4 C.6) of the level that the request asks for: present in a response also without a value.
    required: Vec<(String, dcmnorm_core::Tag, VR)>,
}

impl<'a> FindAnswer<'a> {
    fn new(
        identifier: &InMemDicomObject,
        level: &'a str,
        retrieve_ae_title: &'a str,
        logger: Option<&dyn DimseLogger>,
    ) -> Self {
        let required_tags: &[dcmnorm_core::Tag] = match level {
            "PATIENT" => &[tags::PATIENT_NAME, tags::PATIENT_ID],
            "SERIES" => &[tags::MODALITY, tags::SERIES_NUMBER],
            "IMAGE" => &[tags::INSTANCE_NUMBER],
            _ => &[
                tags::STUDY_DATE,
                tags::STUDY_TIME,
                tags::ACCESSION_NUMBER,
                tags::STUDY_ID,
                tags::PATIENT_NAME,
                tags::PATIENT_ID,
            ],
        };
        let mut others: Vec<(String, dcmnorm_core::Tag, VR)> = Vec::new();
        if matches!(level, "SERIES" | "IMAGE") {
            others.push((
                "SeriesInstanceUID".to_owned(),
                tags::SERIES_INSTANCE_UID,
                VR::UI,
            ));
        }
        if level == "IMAGE" {
            others.push(("SOPInstanceUID".to_owned(), tags::SOP_INSTANCE_UID, VR::UI));
        }
        let mut required = Vec::new();
        let mut sequences = Vec::new();
        for element in identifier.iter() {
            let tag = element.tag();
            if is_context_key(element) || tag == tags::RETRIEVE_AE_TITLE {
                continue;
            }
            let keyword = super::find_matching::tag_keyword(tag);
            let vr = StandardDataDictionary
                .by_tag(tag)
                .map_or(element.vr(), |entry| entry.vr().relaxed());
            if vr == VR::SQ {
                sequences.push(keyword);
                continue;
            }
            if required_tags.contains(&tag) {
                required.push((keyword.clone(), tag, vr));
            }
            if !FIND_RESPONSE_FIELDS
                .iter()
                .any(|(_, fixed, _)| *fixed == tag)
                && !others.iter().any(|(_, other, _)| *other == tag)
            {
                others.push((keyword, tag, vr));
            }
        }
        if !sequences.is_empty() {
            log_event(logger, || {
                format!(
                    "C-FIND asks for sequence(s) [{}], which a study search doesn't return",
                    sequences.join(", ")
                )
            });
        }
        Self {
            level,
            retrieve_ae_title,
            others,
            required,
        }
    }

    /// The Identifier of one Pending C-FIND-RSP: `study`'s fields (`patient_level`: only its patient's, and the level),
    /// encoded in the negotiated transfer syntax. `unsupported` keys are left out if they have no value.
    fn match_bytes(
        &self,
        study: &HashMap<String, String>,
        patient_level: bool,
        unsupported: &[String],
        negotiated_ts: &TransferSyntax,
        logger: Option<&dyn DimseLogger>,
    ) -> Result<Vec<u8>, ()> {
        let text = |tag, vr, value: &str| DataElement::new(tag, vr, dicom_value!(Str, value));
        // SpecificCharacterSet is declared unconditionally (not just when a value
        // actually needs it) - PS3.5 6.1.2.3's default repertoire (used when this is
        // absent) is 7-bit ASCII, and `on_find` results come from customer data
        // (patient/study text) that isn't guaranteed to be ASCII-only. Without this,
        // dicom-rs's writer hard-fails on encountering the first non-ASCII byte in any
        // LO/SH/PN/etc. value below - aborting the whole C-FIND response (and, since
        // that error propagates out of this association's handling loop, the connection
        // itself) rather than just garbling that one field.
        let mut found = InMemDicomObject::from_element_iter([
            text(tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192"),
            text(
                tags::RETRIEVE_AE_TITLE,
                VR::AE,
                study
                    .get("RetrieveAETitle")
                    .map_or(self.retrieve_ae_title, String::as_str),
            ),
        ]);
        if !self.level.is_empty() {
            found.put(text(tags::QUERY_RETRIEVE_LEVEL, VR::CS, self.level));
        }
        let sent = |keyword: &str| !patient_level || FIND_PATIENT_FIELDS.contains(&keyword);
        for (keyword, tag, vr) in &self.required {
            if sent(keyword) && !unsupported.contains(keyword) {
                found.put(DataElement::new(
                    *tag,
                    *vr,
                    dcmnorm_core::PrimitiveValue::Empty,
                ));
            }
        }
        for (keyword, tag, vr) in FIND_RESPONSE_FIELDS {
            if let Some(value) = study.get(*keyword).filter(|_| sent(keyword)) {
                found.put(text(*tag, *vr, value));
            }
        }
        for (keyword, tag, vr) in &self.others {
            let Some(value) = study.get(keyword).filter(|_| sent(keyword)) else {
                continue;
            };
            match super::find_matching::query_value(*vr, value) {
                Ok(value) => {
                    found.put(DataElement::new(*tag, *vr, value));
                }
                // Text of an attribute whose VR nobody knows.
                Err(_) if *vr == VR::UN => {
                    found.put(text(*tag, *vr, value));
                }
                Err(_) => log_event(logger, || {
                    format!("the {keyword} of a C-FIND match is no valid {vr}; left out")
                }),
            }
        }
        let mut match_bytes = Vec::new();
        found
            .write_dataset_with_ts(&mut match_bytes, negotiated_ts)
            .map_err(|_| ())?;
        Ok(match_bytes)
    }
}

/// How long [`wait_for_find_dataset`] waits between checks for a C-CANCEL-RQ.
const HANDLER_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// At most this many [`ScpHandlers::on_find_dataset`] calls run at once in the process. A call keeps its slot until
/// the handler actually returns, also after the request was cancelled or timed out, so a handler that blocks can't
/// pile up threads (a requestor could otherwise cancel and repeat a C-FIND against it indefinitely). A C-FIND that
/// finds every slot taken is answered 0xA700 (out of resources) without calling the handler.
const MAX_FIND_DATASET_WORKERS: usize = 64;

static FIND_DATASET_WORKERS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

/// One of a fixed number of worker slots (see [`MAX_FIND_DATASET_WORKERS`]), given back when dropped.
struct WorkerSlot(&'static std::sync::atomic::AtomicUsize);

impl WorkerSlot {
    // fetch_update was renamed try_update in newer Rust; switch once the MSRV reaches it.
    #[allow(deprecated)]
    fn acquire(running: &'static std::sync::atomic::AtomicUsize, max: usize) -> Option<Self> {
        use std::sync::atomic::Ordering;
        running
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < max).then_some(count + 1)
            })
            .ok()
            .map(|_| Self(running))
    }
}

impl Drop for WorkerSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

#[cfg(test)]
mod worker_slot_tests {
    use super::WorkerSlot;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn slots_are_bounded_and_given_back_when_dropped() {
        static RUNNING: AtomicUsize = AtomicUsize::new(0);
        let first = WorkerSlot::acquire(&RUNNING, 2).expect("first slot");
        let second = WorkerSlot::acquire(&RUNNING, 2).expect("second slot");
        assert!(
            WorkerSlot::acquire(&RUNNING, 2).is_none(),
            "a third is refused"
        );
        drop(first);
        let third = WorkerSlot::acquire(&RUNNING, 2).expect("a dropped slot is given back");
        drop(second);
        drop(third);
        assert_eq!(RUNNING.load(Ordering::Acquire), 0);
    }

    #[test]
    fn a_slot_moved_into_a_panicking_thread_is_given_back() {
        static RUNNING: AtomicUsize = AtomicUsize::new(0);
        let slot = WorkerSlot::acquire(&RUNNING, 1).expect("slot");
        let worker = std::thread::spawn(move || {
            let _slot = slot;
            panic!("handler panicked");
        });
        assert!(worker.join().is_err());
        assert_eq!(RUNNING.load(Ordering::Acquire), 0);
    }
}

enum HandlerWait {
    Answered(Result<FindOutcome, String>),
    /// Every [`MAX_FIND_DATASET_WORKERS`] slot is held by a handler that hasn't returned yet.
    Busy,
    /// A C-CANCEL-RQ for this request arrived first (it has been consumed).
    Cancelled,
    /// The handler took longer than the association's idle timeout.
    TimedOut,
}

/// Runs [`ScpHandlers::on_find_dataset`] on its own thread while this connection thread keeps
/// watching the association, so a C-CANCEL-RQ is honoured (and a handler that never answers is
/// given up on after `timeout`) instead of the connection being held for as long as the handler
/// takes. An answer that arrives after that is dropped: it can no longer send anything for the
/// finished request. A handler that panics answers as an `Err`.
fn wait_for_find_dataset(
    association: &mut ServerAssociation<TcpStream>,
    handlers: &Arc<dyn ScpHandlers>,
    request: &FindRequest<'_>,
    message_id: u16,
    timeout: Duration,
    deferred: &mut Option<Incoming>,
    logger: Option<&dyn DimseLogger>,
) -> Result<HandlerWait, ()> {
    let Some(slot) = WorkerSlot::acquire(&FIND_DATASET_WORKERS, MAX_FIND_DATASET_WORKERS) else {
        return Ok(HandlerWait::Busy);
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let worker_handlers = Arc::clone(handlers);
    let sop_class_uid = request.sop_class_uid.to_owned();
    let calling_ae_title = request.calling_ae_title.to_owned();
    let called_ae_title = request.called_ae_title.to_owned();
    let peer = request.peer.to_owned();
    let identifier = request.identifier.clone();
    let ended = request.ended.clone();
    let negotiated = request.negotiated;
    let spawned = std::thread::Builder::new()
        .name("dicom-scp-find".to_owned())
        .spawn(move || {
            let request = FindRequest {
                sop_class_uid: &sop_class_uid,
                calling_ae_title: &calling_ae_title,
                called_ae_title: &called_ae_title,
                peer: &peer,
                identifier: &identifier,
                negotiated,
                ended: &ended,
            };
            let answer = worker_handlers.on_find_dataset(&request);
            // Given back once the handler has returned, not when the request ended.
            drop(slot);
            let _ = tx.send(answer);
        });
    if spawned.is_err() {
        return Ok(HandlerWait::Answered(Err(
            "could not start the on_find_dataset thread".to_owned(),
        )));
    }
    // Every way out but the handler's own answer ends the request without it.
    struct MarkEndedUnlessAnswered<'a>(&'a FindRequestEnded, bool);
    impl Drop for MarkEndedUnlessAnswered<'_> {
        fn drop(&mut self) {
            if !self.1 {
                self.0.mark();
            }
        }
    }
    let mut ended_guard = MarkEndedUnlessAnswered(request.ended, false);
    let started = std::time::Instant::now();
    loop {
        match rx.recv_timeout(HANDLER_POLL_INTERVAL) {
            Ok(answer) => {
                ended_guard.1 = true;
                return Ok(HandlerWait::Answered(answer));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Ok(HandlerWait::Answered(Err(
                    "on_find_dataset panicked".to_owned()
                )))
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        if find_cancel_requested(association, message_id, deferred, logger)? {
            return Ok(HandlerWait::Cancelled);
        }
        if started.elapsed() >= timeout {
            return Ok(HandlerWait::TimedOut);
        }
    }
}

/// The C-FIND path for [`ScpOptions::dataset_find_sop_classes`]: the handler gets the whole Identifier and answers
/// with full data sets.
#[allow(clippy::too_many_arguments)]
fn handle_find_dataset(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    message_id: u16,
    negotiated_ts: &TransferSyntax,
    handlers: &Arc<dyn ScpHandlers>,
    request: &FindRequest<'_>,
    handler_timeout: Duration,
    deferred: &mut Option<Incoming>,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let sop_class_uid = request.sop_class_uid;
    // Key names only (sequence attributes as `Sequence>Keyword`), never values: an Identifier carries PHI.
    log_event(logger, || {
        format!(
            "received C-FIND-RQ (message id {message_id}); query key(s): [{}]; SOP class {sop_class_uid}; calling AE {:?}",
            super::find_matching::find_query_key_paths(request.identifier).join(", "),
            request.calling_ae_title
        )
    });

    let mut match_count = 0usize;
    let mut cancelled = false;
    let answer = match wait_for_find_dataset(
        association,
        handlers,
        request,
        message_id,
        handler_timeout,
        deferred,
        logger,
    )? {
        HandlerWait::Answered(answer) => answer,
        HandlerWait::Cancelled => {
            log_event(logger, || {
                "C-FIND cancelled while on_find_dataset was running; its answer will be discarded"
                    .to_owned()
            });
            cancelled = true;
            Ok(FindOutcome::Matches {
                matches: Vec::new(),
                pending_status: 0xFF00,
            })
        }
        HandlerWait::Busy => {
            log_event(logger, || {
                format!(
                    "C-FIND refused: {MAX_FIND_DATASET_WORKERS} on_find_dataset calls are still running"
                )
            });
            Ok(FindOutcome::Failed {
                status: 0xA700,
                error_comment: Some("too many C-FIND requests are in progress".to_owned()),
            })
        }
        HandlerWait::TimedOut => {
            log_event(logger, || {
                format!("C-FIND on_find_dataset did not answer within {handler_timeout:?}")
            });
            Ok(FindOutcome::Failed {
                status: 0xC000,
                error_comment: Some("the C-FIND provider did not answer in time".to_owned()),
            })
        }
    };
    let (final_status, error_comment) = match answer {
        Ok(FindOutcome::Matches {
            matches,
            pending_status,
        }) => {
            let pending_status = if is_find_pending(pending_status) {
                pending_status
            } else {
                0xFF00
            };
            let mut unencodable = false;
            for mut found in matches {
                if find_cancel_requested(association, message_id, deferred, logger)? {
                    cancelled = true;
                    break;
                }
                // As on the study path: without a SpecificCharacterSet the default repertoire is ASCII, and a
                // non-ASCII name would fail to encode.
                if found.get(tags::SPECIFIC_CHARACTER_SET).is_none() {
                    found.put(DataElement::new(
                        tags::SPECIFIC_CHARACTER_SET,
                        VR::CS,
                        dicom_value!(Str, "ISO_IR 192"),
                    ));
                }
                let mut match_bytes = Vec::new();
                if let Err(error) = found.write_dataset_with_ts(&mut match_bytes, negotiated_ts) {
                    // Not skipped: a final Success would tell the requestor it has every match.
                    log_event(logger, || {
                        format!("C-FIND match could not be encoded; ending the query with 0xC000: {error}")
                    });
                    unencodable = true;
                    break;
                }
                send_command(
                    association,
                    pc_id,
                    &find_response_command(sop_class_uid, message_id, pending_status, None),
                )?;
                send_data(association, pc_id, match_bytes)?;
                match_count += 1;
            }
            if unencodable {
                (0xC000u16, Some("a match could not be encoded".to_owned()))
            } else if cancelled || find_cancel_requested(association, message_id, deferred, logger)?
            {
                (0xFE00u16, None)
            } else {
                (0x0000u16, None)
            }
        }
        Ok(FindOutcome::Failed {
            status,
            error_comment,
        }) => {
            // A handler must not report a pending or success status as a failure: that would leave the requestor
            // waiting for a data set or reading a failure as success.
            let status = if is_find_pending(status) || status == 0x0000 {
                0xC000
            } else {
                status
            };
            (status, error_comment.as_deref().map(error_comment_lo))
        }
        Err(error) => {
            eprintln!("[dicom-scp] C-FIND on_find_dataset handler failed: {error}");
            log_event(logger, || {
                format!("C-FIND on_find_dataset handler failed: {error}")
            });
            (0xC000u16, None)
        }
    };

    log_event(logger, || {
        format!("sending C-FIND-RSP: {match_count} match(es), final status=0x{final_status:04X}")
    });
    send_command(
        association,
        pc_id,
        &find_response_command(sop_class_uid, message_id, final_status, error_comment),
    )
}

// ---------------------------------------------------------------------------------------------
// DIMSE-N: N-CREATE / N-SET / N-ACTION / N-EVENT-REPORT (ScpOptions::normalized_sop_classes /
// ScpHandlers::on_normalized)
// ---------------------------------------------------------------------------------------------

/// Modality Performed Procedure Step and its Notification and (retired) Retrieve SOP classes: refused at association
/// negotiation unless listed in [`ScpOptions::normalized_sop_classes`].
pub const MPPS_SOP_CLASSES: &[&str] = &[
    uids::MODALITY_PERFORMED_PROCEDURE_STEP,
    uids::MODALITY_PERFORMED_PROCEDURE_STEP_NOTIFICATION,
    uids::MODALITY_PERFORMED_PROCEDURE_STEP_RETRIEVE,
];

/// Whether a request goes to [`handle_normalized`] rather than being answered 0x0211 (unrecognized operation). The two
/// services the SCP knows have two operations each (PS3.4 F.7.1, J.3.1); another SOP class has N-CREATE and N-SET
/// (refused there with 0x0122 if it isn't listed), and once listed N-ACTION and N-EVENT-REPORT too.
fn takes_normalized(command: &InMemDicomObject, listed: &[String]) -> bool {
    let Some(kind) =
        NormalizedCommand::from_request_field(command_u16(command, tags::COMMAND_FIELD))
    else {
        return false;
    };
    let sop_class = command_uid(command, kind.subject_tags().0).unwrap_or_default();
    let is_listed = listed.contains(&sop_class);
    match kind {
        NormalizedCommand::Create | NormalizedCommand::Set => {
            !is_listed || sop_class != uids::STORAGE_COMMITMENT_PUSH_MODEL
        }
        NormalizedCommand::Action | NormalizedCommand::EventReport => {
            is_listed && !MPPS_SOP_CLASSES.contains(&sop_class.as_str())
        }
    }
}

/// Default [`ScpOptions::max_normalized_data_set_bytes`]: 4 MiB, far above any Modality Performed Procedure Step, and
/// room for some 30,000 instances in a storage commitment request.
pub const DEFAULT_MAX_NORMALIZED_DATA_SET_BYTES: usize = 4 * 1024 * 1024;

/// At most this many [`ScpHandlers::on_normalized`] calls run at once in the process (see
/// [`MAX_FIND_DATASET_WORKERS`]); a request that finds every slot taken is answered 0x0213 (resource limitation).
const MAX_NORMALIZED_WORKERS: usize = 64;

static NORMALIZED_WORKERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// A UID from a command set: trailing NUL/space padding and surrounding whitespace removed; `None` if empty.
fn command_uid(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<String> {
    command
        .element(tag)
        .ok()
        .and_then(|element| element.to_str().ok())
        .map(|value| {
            value
                .trim_matches(|c: char| c == '\0' || c.is_whitespace())
                .to_owned()
        })
        .filter(|value| !value.is_empty())
}

/// Whether a request's Command Data Set Type (0000,0800) says a data set follows: anything but 0x0101.
fn request_has_dataset(command: &InMemDicomObject) -> bool {
    command
        .element(tags::COMMAND_DATA_SET_TYPE)
        .ok()
        .and_then(|element| element.to_int::<u16>().ok())
        .is_some_and(|value| value != 0x0101)
}

/// A DIMSE-N response command: Affected SOP Class/Instance UID, Message ID Being Responded To, Status, Command Data
/// Set Type (0x0102 when a data set follows, else 0x0101), the request's Action or Event Type ID and an optional Error
/// Comment.
#[allow(clippy::too_many_arguments)]
fn normalized_response_command(
    response_field: u16,
    sop_class_uid: &str,
    sop_instance_uid: Option<&str>,
    type_id: Option<(dcmnorm_core::Tag, u16)>,
    message_id: u16,
    status: u16,
    has_dataset: bool,
    error_comment: Option<String>,
) -> InMemDicomObject {
    let mut elements = vec![
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, sop_class_uid.to_owned()),
        ),
        DataElement::new(
            tags::COMMAND_FIELD,
            VR::US,
            dicom_value!(U16, [response_field]),
        ),
        DataElement::new(
            tags::MESSAGE_ID_BEING_RESPONDED_TO,
            VR::US,
            dicom_value!(U16, [message_id]),
        ),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [if has_dataset { 0x0102 } else { 0x0101 }]),
        ),
        DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [status])),
    ];
    if let Some(uid) = sop_instance_uid {
        elements.push(DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, uid.to_owned()),
        ));
    }
    if let Some((tag, id)) = type_id {
        elements.push(DataElement::new(tag, VR::US, dicom_value!(U16, [id])));
    }
    if let Some(comment) = error_comment {
        elements.push(DataElement::new(
            tags::ERROR_COMMENT,
            VR::LO,
            dicom_value!(Str, error_comment_lo(&comment)),
        ));
    }
    InMemDicomObject::command_from_element_iter(elements)
}

enum NormalizedWait {
    Answered(Result<NormalizedOutcome, String>),
    /// Every [`MAX_NORMALIZED_WORKERS`] slot is held by a handler that hasn't returned yet.
    Busy,
    /// The handler took longer than the association's idle timeout.
    TimedOut,
}

/// Runs [`ScpHandlers::on_normalized`] on its own thread and waits at most `timeout` for it. A handler that panics
/// answers as an `Err`.
fn wait_for_normalized(
    handlers: &Arc<dyn ScpHandlers>,
    request: &NormalizedRequest<'_>,
    timeout: Duration,
) -> NormalizedWait {
    let Some(slot) = WorkerSlot::acquire(&NORMALIZED_WORKERS, MAX_NORMALIZED_WORKERS) else {
        return NormalizedWait::Busy;
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let worker_handlers = Arc::clone(handlers);
    let command = request.command;
    let sop_class_uid = request.sop_class_uid.to_owned();
    let type_id = request.type_id;
    let sop_instance_uid = request.sop_instance_uid.to_owned();
    let sop_instance_uid_generated = request.sop_instance_uid_generated;
    let calling_ae_title = request.calling_ae_title.to_owned();
    let called_ae_title = request.called_ae_title.to_owned();
    let peer = request.peer.to_owned();
    let dataset = request.dataset.clone();
    let ended = request.ended.clone();
    let spawned = std::thread::Builder::new()
        .name("dicom-scp-normalized".to_owned())
        .spawn(move || {
            let request = NormalizedRequest {
                command,
                sop_class_uid: &sop_class_uid,
                type_id,
                sop_instance_uid: &sop_instance_uid,
                sop_instance_uid_generated,
                calling_ae_title: &calling_ae_title,
                called_ae_title: &called_ae_title,
                peer: &peer,
                dataset: &dataset,
                ended: &ended,
            };
            let answer = worker_handlers.on_normalized(&request);
            drop(slot);
            let _ = tx.send(answer);
        });
    if spawned.is_err() {
        return NormalizedWait::Answered(
            Err("could not start the on_normalized thread".to_owned()),
        );
    }
    match rx.recv_timeout(timeout) {
        Ok(answer) => NormalizedWait::Answered(answer),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            NormalizedWait::Answered(Err("on_normalized panicked".to_owned()))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            request.ended.mark();
            NormalizedWait::TimedOut
        }
    }
}

/// Whether presentation context `pc_id` was accepted, and for `sop_class_uid` as its abstract syntax.
fn context_accepted_for(
    association: &ServerAssociation<TcpStream>,
    pc_id: u8,
    sop_class_uid: &str,
) -> bool {
    association
        .presentation_contexts()
        .iter()
        .find(|pc| pc.id == pc_id)
        .is_some_and(|pc| {
            pc.reason == PresentationContextResultReason::Acceptance
                && pc.abstract_syntax.trim_end_matches(['\0', ' ']) == sop_class_uid
        })
}

/// Collects written bytes up to `limit`; past it, drops what it has and everything after, and remembers that.
struct BoundedBuffer {
    data: Vec<u8>,
    limit: usize,
    overflowed: bool,
}

impl Write for BoundedBuffer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if !self.overflowed {
            if self.data.len() + buf.len() > self.limit {
                self.overflowed = true;
                self.data = Vec::new();
            } else {
                self.data.extend_from_slice(buf);
            }
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The data set that follows the request command just received, on presentation context `pc_id`, held in memory up to
/// `limit` bytes: `(bytes, false)`, or `(empty, true)` when it was larger (the rest was read and dropped).
fn receive_data_bounded(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    limit: usize,
    logger: Option<&dyn DimseLogger>,
) -> Result<(Vec<u8>, bool), ()> {
    let mut buffer = BoundedBuffer {
        data: Vec::new(),
        limit,
        overflowed: false,
    };
    association
        .receive_data_set_to(pc_id, &mut buffer)
        .map_err(|error| {
            log_event(logger, || {
                format!("failed to receive data set PDU(s): {error}")
            });
        })?;
    Ok((buffer.data, buffer.overflowed))
}

/// Reads the data set that follows the request command just received, on presentation context `pc_id`, and drops it
/// fragment by fragment, holding none of it.
fn discard_data(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    association
        .receive_data_set_to(pc_id, &mut std::io::sink())
        .map(|_| ())
        .map_err(|error| {
            log_event(logger, || {
                format!("failed to receive data set PDU(s): {error}")
            });
        })
}

/// Why a request's data set gives no object.
enum RequestDatasetError {
    /// More than the limit once inflated (a deflated transfer syntax).
    TooLarge,
    Invalid(String),
}

/// Decodes a request's data set, never panicking on malformed input. `limit` holds for what a deflated one inflates
/// to as well: a few megabytes on the wire can be gigabytes of data set.
fn decode_request_dataset(
    bytes: &[u8],
    negotiated_ts: &TransferSyntax,
    limit: usize,
) -> Result<InMemDicomObject, RequestDatasetError> {
    let inflated;
    let (bytes, ts) = match negotiated_ts.codec() {
        Codec::Dataset(Some(adapter)) => {
            let mut data = Vec::new();
            adapter
                .adapt_reader(Box::new(bytes))
                .take(limit as u64 + 1)
                .read_to_end(&mut data)
                .map_err(|error| RequestDatasetError::Invalid(error.to_string()))?;
            if data.len() > limit {
                return Err(RequestDatasetError::TooLarge);
            }
            inflated = data;
            // Every transfer syntax that deflates the data set has it in Explicit VR Little Endian (PS3.5 A.5).
            let explicit = transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
                .map_err(|error| RequestDatasetError::Invalid(error.to_string()))?;
            (inflated.as_slice(), explicit)
        }
        _ => (bytes, negotiated_ts),
    };
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        InMemDicomObject::read_dataset_with_ts(bytes, ts)
    })) {
        Ok(Ok(dataset)) => Ok(dataset),
        Ok(Err(error)) => Err(RequestDatasetError::Invalid(error.to_string())),
        Err(_) => Err(RequestDatasetError::Invalid(
            "the data set decoder panicked".to_owned(),
        )),
    }
}

/// The requests that [`takes_normalized`]: reads the request (and its data set, in the presentation context's transfer
/// syntax), asks [`ScpHandlers::on_normalized`] and sends the response. Statuses the SCP itself answers without the
/// handler's: 0x0122 for a SOP class not in [`ScpOptions::normalized_sop_classes`] or a command on a presentation
/// context not accepted for that SOP class, 0x0117 for one without a SOP Instance UID (an N-CREATE may leave it out),
/// 0x0123 for an N-ACTION without an Action Type ID, 0x0113 for an N-EVENT-REPORT without an Event Type ID,
/// 0x0110 for a data set that can't be decoded (or a handler that fails, panics, answers in a form that can't be used or
/// doesn't answer within the idle timeout) and 0x0213 for a data set over
/// [`ScpOptions::max_normalized_data_set_bytes`] or when too many handler calls are still running. The association
/// stays usable after every one of them.
#[allow(clippy::too_many_arguments)]
fn handle_normalized(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    negotiated_ts: &TransferSyntax,
    handlers: &Arc<dyn ScpHandlers>,
    options: &ScpOptions,
    peer: &str,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let command_field = command_u16(command, tags::COMMAND_FIELD);
    let Some(kind) = NormalizedCommand::from_request_field(command_field) else {
        return Err(());
    };
    let name = kind.name();
    let message_id = command_u16(command, tags::MESSAGE_ID);
    let (class_tag, instance_tag) = kind.subject_tags();
    // The type's tag and name, and the type the request gave.
    let type_tag = kind.type_tag();
    let type_id = type_tag.and_then(|(tag, _)| command.element(tag).ok()?.to_int::<u16>().ok());
    let sop_class_uid = command_uid(command, class_tag).unwrap_or_default();
    let given_instance_uid = command_uid(command, instance_tag);
    // Why the handler won't be asked, if it won't: decided before the data set is read, so a refused request's data set
    // is read and dropped as it arrives rather than held in memory.
    let refusal: Option<(u16, String)> = if !options
        .normalized_sop_classes
        .iter()
        .any(|listed| listed == &sop_class_uid)
    {
        let mut comment = format!("{name} SOP class {sop_class_uid} not supported");
        if comment.len() > 64 {
            comment = format!("{name} SOP class not supported");
        }
        // 0x0122: "SOP class not supported" (PS3.7 C.4.1 general status).
        Some((0x0122, comment))
    } else if !context_accepted_for(association, pc_id, &sop_class_uid) {
        // The command came on a presentation context that was rejected or negotiated for another abstract syntax:
        // the operation was never accepted for this SOP class, so the handler isn't asked either.
        Some((
            0x0122,
            format!("{name} SOP class not accepted on this presentation context"),
        ))
    } else if kind != NormalizedCommand::Create && given_instance_uid.is_none() {
        // 0x0117: "Invalid object instance".
        Some((0x0117, format!("{name}-RQ has no SOP Instance UID")))
    } else if let (Some((_, type_name)), None) = (type_tag, type_id) {
        // 0x0113 "No such event type", 0x0123 "No such action type".
        let status = match kind {
            NormalizedCommand::EventReport => 0x0113,
            _ => 0x0123,
        };
        Some((status, format!("{name}-RQ has no {type_name}")))
    } else {
        None
    };
    // The data set is read in full (or dropped) before anything is answered, so the association stays aligned whatever
    // the answer. One the handler gets is held up to `max_normalized_data_set_bytes`; past that the rest is dropped.
    let has_dataset = request_has_dataset(command);
    let mut too_large = false;
    let dataset_bytes = if !has_dataset {
        None
    } else if refusal.is_some() {
        discard_data(association, pc_id, logger)?;
        None
    } else {
        let (bytes, overflowed) = receive_data_bounded(
            association,
            pc_id,
            options.max_normalized_data_set_bytes,
            logger,
        )?;
        too_large = overflowed;
        Some(bytes)
    };
    log_event(logger, || {
        format!(
            "received {name}-RQ (message id {message_id}): SOP class {sop_class_uid}, SOP instance {}{}{}",
            given_instance_uid.as_deref().unwrap_or("<none>"),
            type_tag
                .zip(type_id)
                .map(|((_, type_name), id)| format!(", {type_name} {id}"))
                .unwrap_or_default(),
            if has_dataset { ", with a data set" } else { "" }
        )
    });

    let response_field = kind.response_field();
    let respond = |association: &mut ServerAssociation<TcpStream>,
                   instance_uid: Option<&str>,
                   status: u16,
                   dataset: Option<Vec<u8>>,
                   error_comment: Option<String>| {
        log_event(logger, || {
            format!(
                "sending {name}-RSP: status=0x{status:04X}{}",
                if dataset.is_some() {
                    ", with a data set"
                } else {
                    ""
                }
            )
        });
        send_command(
            association,
            pc_id,
            &normalized_response_command(
                response_field,
                &sop_class_uid,
                instance_uid,
                type_tag.map(|(tag, _)| tag).zip(type_id),
                message_id,
                status,
                dataset.is_some(),
                error_comment,
            ),
        )?;
        match dataset {
            Some(bytes) => send_data(association, pc_id, bytes),
            None => Ok(()),
        }
    };

    if let Some((status, comment)) = refusal {
        return respond(
            association,
            given_instance_uid.as_deref(),
            status,
            None,
            Some(comment),
        );
    }
    let max_bytes = options.max_normalized_data_set_bytes;
    let decoded = match dataset_bytes.as_deref() {
        None => Ok(InMemDicomObject::new_empty()),
        Some(_) if too_large => Err(RequestDatasetError::TooLarge),
        Some(bytes) => decode_request_dataset(bytes, negotiated_ts, max_bytes),
    };
    let dataset = match decoded {
        Ok(dataset) => dataset,
        Err(RequestDatasetError::TooLarge) => {
            log_event(logger, || {
                format!("{name}-RQ data set is larger than {max_bytes} bytes; dropped")
            });
            // 0x0213: "Resource limitation" (PS3.7 C.5 general status for DIMSE-N).
            return respond(
                association,
                given_instance_uid.as_deref(),
                0x0213,
                None,
                Some("the data set is too large".to_owned()),
            );
        }
        Err(RequestDatasetError::Invalid(error)) => {
            log_event(logger, || {
                format!("{name}-RQ data set could not be decoded: {error}")
            });
            // 0x0110: "Processing failure".
            return respond(
                association,
                given_instance_uid.as_deref(),
                0x0110,
                None,
                Some("the data set could not be decoded".to_owned()),
            );
        }
    };
    let sop_instance_uid_generated = given_instance_uid.is_none();
    let sop_instance_uid = given_instance_uid.unwrap_or_else(super::volume_export::generate_uid);

    let calling_ae_title = association.peer_ae_title().trim().to_owned();
    let ended = FindRequestEnded::default();
    let request = NormalizedRequest {
        command: kind,
        sop_class_uid: &sop_class_uid,
        type_id,
        sop_instance_uid: &sop_instance_uid,
        sop_instance_uid_generated,
        calling_ae_title: &calling_ae_title,
        called_ae_title: &called_ae_title(association, options),
        peer,
        dataset: &dataset,
        ended: &ended,
    };
    let outcome = match wait_for_normalized(handlers, &request, options.idle_timeout) {
        NormalizedWait::Answered(Ok(outcome)) => outcome,
        NormalizedWait::Answered(Err(error)) => {
            eprintln!("[dicom-scp] {name} on_normalized handler failed: {error}");
            log_event(logger, || {
                format!("{name} on_normalized handler failed: {error}")
            });
            NormalizedOutcome::failed(0x0110, format!("the {name} provider failed"))
        }
        NormalizedWait::Busy => {
            log_event(logger, || {
                format!("{name} refused: {MAX_NORMALIZED_WORKERS} on_normalized calls are still running")
            });
            NormalizedOutcome::failed(0x0213, format!("too many {name} requests are in progress"))
        }
        NormalizedWait::TimedOut => {
            log_event(logger, || {
                format!(
                    "{name} on_normalized did not answer within {:?}",
                    options.idle_timeout
                )
            });
            NormalizedOutcome::failed(
                0x0110,
                format!("the {name} provider did not answer in time"),
            )
        }
    };

    let response_instance_uid = match outcome.sop_instance_uid.as_deref() {
        Some(uid) if sop_instance_uid_generated => uid.to_owned(),
        Some(uid) if uid != sop_instance_uid => {
            log_event(logger, || {
                format!("{name} on_normalized named SOP instance {uid}; the response keeps the request's {sop_instance_uid}")
            });
            sop_instance_uid.clone()
        }
        _ => sop_instance_uid.clone(),
    };
    let mut status = outcome.status;
    let mut error_comment = outcome.error_comment;
    if status == 0xFF00 || status == 0xFF01 {
        status = 0x0110;
        error_comment = Some(format!("the {name} provider answered a pending status"));
    }
    let mut response_dataset = None;
    if let Some(mut returned) = outcome.dataset {
        if returned.get(tags::SPECIFIC_CHARACTER_SET).is_none() {
            returned.put(DataElement::new(
                tags::SPECIFIC_CHARACTER_SET,
                VR::CS,
                dicom_value!(Str, "ISO_IR 192"),
            ));
        }
        let mut bytes = Vec::new();
        match returned.write_dataset_with_ts(&mut bytes, negotiated_ts) {
            Ok(()) => response_dataset = Some(bytes),
            Err(error) => {
                log_event(logger, || {
                    format!("{name}-RSP data set could not be encoded; answering 0x0110: {error}")
                });
                status = 0x0110;
                error_comment = Some("the response data set could not be encoded".to_owned());
            }
        }
    }
    respond(
        association,
        Some(&response_instance_uid),
        status,
        response_dataset,
        error_comment,
    )
}

/// N-GET and N-DELETE requests, and the others that aren't [`takes_normalized`]: any data set is read and dropped, and the matching response
/// (request Command Field | 0x8000) is sent with 0x0211 (unrecognized operation), naming the request's SOP class and
/// instance as the affected ones.
fn handle_unsupported_normalized(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let command_field = command_u16(command, tags::COMMAND_FIELD);
    let message_id = command_u16(command, tags::MESSAGE_ID);
    let sop_class_uid = command_uid(command, tags::AFFECTED_SOP_CLASS_UID)
        .or_else(|| command_uid(command, tags::REQUESTED_SOP_CLASS_UID))
        .unwrap_or_default();
    let sop_instance_uid = command_uid(command, tags::AFFECTED_SOP_INSTANCE_UID)
        .or_else(|| command_uid(command, tags::REQUESTED_SOP_INSTANCE_UID));
    if request_has_dataset(command) {
        discard_data(association, pc_id, logger)?;
    }
    log_event(logger, || {
        format!("received DIMSE-N request with command field 0x{command_field:04X} (message id {message_id}); not supported, sending status=0x0211")
    });
    send_command(
        association,
        pc_id,
        &normalized_response_command(
            command_field | 0x8000,
            &sop_class_uid,
            sop_instance_uid.as_deref(),
            None,
            message_id,
            0x0211,
            false,
            None,
        ),
    )
}

fn handle_move(
    association: &mut ServerAssociation<TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
    negotiated_ts: &TransferSyntax,
    handlers: &dyn ScpHandlers,
    association_info: &AssociationInfo<'_>,
    logger: Option<&dyn DimseLogger>,
) -> Result<(), ()> {
    let message_id = command_u16(command, tags::MESSAGE_ID);
    let affected_sop_class_uid =
        command_str(command, tags::AFFECTED_SOP_CLASS_UID).unwrap_or_default();
    let move_destination = command_str(command, tags::MOVE_DESTINATION).unwrap_or_default();

    let identifier_bytes = receive_data(association, logger)?;
    let identifier =
        InMemDicomObject::read_dataset_with_ts(identifier_bytes.as_slice(), negotiated_ts)
            .map_err(|_| ())?;
    let study_instance_uid = element_str(&identifier, tags::STUDY_INSTANCE_UID).unwrap_or_default();

    log_event(logger, || {
        format!("received C-MOVE-RQ (message id {message_id}): study {study_instance_uid} -> move destination AE {move_destination}")
    });

    let status: u16 = if study_instance_uid.is_empty() {
        // 0x0120: "Missing Attribute" (PS3.7 Annex C, general status - no StudyInstanceUID given).
        0x0120
    } else if move_destination.is_empty() {
        // 0xA801: "Move Destination unknown" (C-MOVE-specific status, PS3.7 C.4.2.1.5).
        0xA801
    } else {
        match handlers.on_move_from(association_info, &study_instance_uid, &move_destination) {
            Ok(true) => 0x0000,
            // 0xC000: "Unable to process" (generic C-MOVE failure - matches the queueing failure
            // this SCP's predecessor reported here, since the actual transfer's own success/
            // failure is reported separately and asynchronously by whatever performs it).
            Ok(false) => 0xC000,
            Err(error) => {
                eprintln!("[dicom-scp] C-MOVE on_move handler failed: {error}");
                0xC000
            }
        }
    };

    log_event(logger, || {
        format!("sending C-MOVE-RSP: status=0x{status:04X}")
    });

    let response = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, affected_sop_class_uid),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
        DataElement::new(
            tags::MESSAGE_ID_BEING_RESPONDED_TO,
            VR::US,
            dicom_value!(U16, [message_id]),
        ),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0101]),
        ),
        DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [status])),
    ]);
    send_command(association, pc_id, &response)
}

#[cfg(test)]
mod path_component_tests {
    use super::{scp_instance_file_name, scp_safe_path_component, SCP_PATH_COMPONENT_MAX_LEN};

    fn is_safe(name: &str) -> bool {
        !name.is_empty()
            && name != "."
            && name != ".."
            && !name.contains("..")
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    }

    #[test]
    fn safe_values_are_unchanged() {
        for v in ["CT", "MR", "1.2.840.10008.5.1.4.1.1.2", "a-b_c.1"] {
            assert_eq!(scp_safe_path_component(v, true), v);
            assert_eq!(scp_safe_path_component(v, false), v);
        }
        // Padding is trimmed without counting as a change.
        assert_eq!(scp_safe_path_component(" 1.2.3\0", true), "1.2.3");
        assert_eq!(scp_safe_path_component("CT ", false), "CT");
    }

    #[test]
    fn modality_values_are_mapped_without_hash() {
        assert_eq!(scp_safe_path_component("CT\\PT", false), "CT_PT");
        assert_eq!(scp_safe_path_component("SR DOC", false), "SR_DOC");
        assert_eq!(scp_safe_path_component("CR/DX", false), "CR_DX");
        assert_eq!(scp_safe_path_component("../x", false), "__x");
        assert_eq!(scp_safe_path_component("..", false), "_");
        assert_eq!(scp_safe_path_component(".", false), "_");
        assert_eq!(scp_safe_path_component("...", false), "_");
        assert_eq!(scp_safe_path_component("ÜS", false), "_S");
        // Empty (or blank) is left to the caller, which uses UN for Modality.
        assert_eq!(scp_safe_path_component("", false), "");
        assert_eq!(scp_safe_path_component("  ", false), "");
    }

    #[test]
    fn changed_uids_get_a_stable_hash_suffix() {
        let a = scp_safe_path_component("1.2..3", true);
        assert!(a.starts_with("1.2_3_"), "{a}");
        assert_eq!(a.len(), "1.2_3_".len() + 8);
        assert!(a["1.2_3_".len()..].chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, scp_safe_path_component("1.2..3", true));
        assert!(is_safe(&a));

        let t = scp_safe_path_component("../x", true);
        assert!(t.starts_with("__x_") && is_safe(&t), "{t}");

        let u = scp_safe_path_component("1.2.3.\u{e9}", true);
        assert!(u.starts_with("1.2.3._") && is_safe(&u), "{u}");
    }

    #[test]
    fn uids_differing_only_in_unsafe_characters_do_not_collide() {
        let names = [
            scp_safe_path_component("1.2/3", true),
            scp_safe_path_component("1.2\\3", true),
            scp_safe_path_component("1.2 3", true),
            scp_safe_path_component("1.2_3", true),
            scp_safe_path_component("1.2..3", true),
            scp_safe_path_component("1.2...3", true),
        ];
        for (i, a) in names.iter().enumerate() {
            assert!(is_safe(a), "{a}");
            for b in &names[i + 1..] {
                assert_ne!(a, b);
            }
        }
    }

    #[test]
    fn long_values_are_bounded() {
        let long_uid = "1.".repeat(200) + "9";
        let name = scp_safe_path_component(&long_uid, true);
        assert_eq!(name.len(), SCP_PATH_COMPONENT_MAX_LEN + 9);
        assert!(is_safe(&name), "{name}");
        // Two long UIDs sharing the kept prefix still get different names.
        let other = "1.".repeat(200) + "8";
        assert_ne!(name, scp_safe_path_component(&other, true));

        let long_modality = "X".repeat(500);
        assert_eq!(
            scp_safe_path_component(&long_modality, false).len(),
            SCP_PATH_COMPONENT_MAX_LEN
        );
    }

    #[test]
    fn the_longest_file_and_directory_names_fit_255_bytes() {
        let sop = scp_safe_path_component(&("1.".repeat(400) + "9"), true);
        let file = scp_instance_file_name(&"M".repeat(500), &sop);
        assert!(file.len() <= 255, "{} bytes", file.len());
        assert!(file.starts_with(&format!("{}_", "M".repeat(64))));
        let study = format!("S_{}", scp_safe_path_component(&"x/".repeat(400), true));
        assert!(study.len() <= 255, "{} bytes", study.len());
        assert_eq!(scp_instance_file_name(" ", "1.2"), "UN_1.2.dcm");
    }

    #[test]
    fn truncation_never_leaves_a_double_dot() {
        // A cut right after a kept '.' followed by the hash's '_' cannot form "..".
        let v = format!(
            "{}.{}",
            "1".repeat(SCP_PATH_COMPONENT_MAX_LEN - 1),
            "2".repeat(10)
        );
        let name = scp_safe_path_component(&v, true);
        assert!(is_safe(&name), "{name}");
    }
}
