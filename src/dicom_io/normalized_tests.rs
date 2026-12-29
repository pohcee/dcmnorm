//! DIMSE-N (N-CREATE / N-SET) end to end: the SCP's `ScpOptions::normalized_sop_classes` /
//! `ScpHandlers::on_normalized` against `normalized_scu` and against hand-built requests on a raw
//! association (several operations on one association, packed and split PDVs, unsupported
//! N-commands, malformed data sets), as used by Modality Performed Procedure Step (PS3.4 F.7).

use std::collections::HashMap;
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dcmnorm_core::{dicom_value, DataElement, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_dimse::pdu::{PDataValue, PDataValueType, Pdu};
use dcmnorm_dimse::{ClientAssociation, Incoming};
use dcmnorm_encoding::TransferSyntaxIndex;
use dcmnorm_object::InMemDicomObject;

use super::{
    normalized_outcome_from_json, normalized_request_json, normalized_scu,
    normalized_scu_request_from_json, normalized_scu_response_json, start_scp, DicomScp,
    DimseError, FindJsonNaming, NormalizedCommand, NormalizedOutcome, NormalizedRequest,
    NormalizedScuOptions, NormalizedScuRequest, ScpHandlers, ScpOptions,
};

const MPPS: &str = uids::MODALITY_PERFORMED_PROCEDURE_STEP;

/// An MPPS provider that keeps its instances in memory: N-CREATE adds one (0x0111 if it exists), N-SET merges the
/// modification list into one (0x0112 if it doesn't, 0xC310 once it is no longer IN PROGRESS). `fail_with` makes
/// every call return that `Err`; `panic` makes it panic.
/// (command, SOP class, SOP instance, instance UID generated, calling AE title) of one handler call.
type Call = (NormalizedCommand, String, String, bool, String);

#[derive(Default)]
struct MppsProvider {
    instances: Mutex<HashMap<String, InMemDicomObject>>,
    calls: Mutex<Vec<Call>>,
    fail_with: Option<String>,
    panic: bool,
    assign_uid: Option<String>,
}

impl ScpHandlers for MppsProvider {
    fn on_find(
        &self,
        _filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String> {
        Ok(Vec::new())
    }

    fn on_normalized(&self, request: &NormalizedRequest<'_>) -> Result<NormalizedOutcome, String> {
        self.calls.lock().unwrap().push((
            request.command,
            request.sop_class_uid.to_owned(),
            request.sop_instance_uid.to_owned(),
            request.sop_instance_uid_generated,
            request.calling_ae_title.to_owned(),
        ));
        if self.panic {
            panic!("provider panicked");
        }
        if let Some(error) = &self.fail_with {
            return Err(error.clone());
        }
        let mut instances = self.instances.lock().unwrap();
        match request.command {
            NormalizedCommand::Create => {
                let uid = self
                    .assign_uid
                    .clone()
                    .filter(|_| request.sop_instance_uid_generated)
                    .unwrap_or_else(|| request.sop_instance_uid.to_owned());
                if instances.contains_key(&uid) {
                    return Ok(NormalizedOutcome::failed(0x0111, "duplicate SOP instance"));
                }
                instances.insert(uid.clone(), request.dataset.clone());
                let mut returned = InMemDicomObject::new_empty();
                returned.put_str(
                    tags::PERFORMED_PROCEDURE_STEP_STATUS,
                    VR::CS,
                    status_of(request.dataset),
                );
                Ok(NormalizedOutcome {
                    status: 0,
                    sop_instance_uid: Some(uid),
                    dataset: Some(returned),
                    error_comment: None,
                })
            }
            NormalizedCommand::Set => {
                let Some(stored) = instances.get_mut(request.sop_instance_uid) else {
                    return Ok(NormalizedOutcome::failed(0x0112, "no such SOP instance"));
                };
                if status_of(stored) != "IN PROGRESS" {
                    return Ok(NormalizedOutcome::failed(
                        0xC310,
                        "performed procedure step is no longer in progress",
                    ));
                }
                for element in request.dataset.iter() {
                    stored.put(element.clone());
                }
                Ok(NormalizedOutcome::success())
            }
            other => panic!("{} is not an MPPS operation", other.name()),
        }
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, _stored: &HashMap<String, Vec<String>>) {}
}

fn status_of(dataset: &InMemDicomObject) -> String {
    dataset
        .element(tags::PERFORMED_PROCEDURE_STEP_STATUS)
        .ok()
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

fn mpps_in_progress() -> InMemDicomObject {
    let mut scheduled = InMemDicomObject::new_empty();
    scheduled.put_str(tags::ACCESSION_NUMBER, VR::SH, "ACC-0001");
    scheduled.put_str(
        tags::STUDY_INSTANCE_UID,
        VR::UI,
        "1.2.826.0.1.3680043.10.2.1",
    );
    scheduled.put_str(tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, "SPS-1");
    let mut dataset = InMemDicomObject::new_empty();
    dataset.put_str(tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
    dataset.put_str(tags::PATIENT_NAME, VR::PN, "DOE^JANE");
    dataset.put_str(tags::PATIENT_ID, VR::LO, "P1");
    dataset.put(DataElement::new(
        tags::SCHEDULED_STEP_ATTRIBUTES_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![scheduled]),
    ));
    dataset.put_str(tags::PERFORMED_PROCEDURE_STEP_ID, VR::SH, "PPS-1");
    dataset.put_str(tags::PERFORMED_STATION_AE_TITLE, VR::AE, "CT1");
    dataset.put_str(
        tags::PERFORMED_PROCEDURE_STEP_START_DATE,
        VR::DA,
        "20261114",
    );
    dataset.put_str(tags::PERFORMED_PROCEDURE_STEP_START_TIME, VR::TM, "093000");
    dataset.put_str(tags::PERFORMED_PROCEDURE_STEP_STATUS, VR::CS, "IN PROGRESS");
    dataset.put_str(tags::MODALITY, VR::CS, "CT");
    dataset
}

fn mpps_completed() -> InMemDicomObject {
    let mut series = InMemDicomObject::new_empty();
    series.put_str(
        tags::SERIES_INSTANCE_UID,
        VR::UI,
        "1.2.826.0.1.3680043.10.2.2",
    );
    series.put_str(tags::PERFORMING_PHYSICIAN_NAME, VR::PN, "");
    let mut dataset = InMemDicomObject::new_empty();
    dataset.put_str(tags::PERFORMED_PROCEDURE_STEP_STATUS, VR::CS, "COMPLETED");
    dataset.put_str(tags::PERFORMED_PROCEDURE_STEP_END_DATE, VR::DA, "20261114");
    dataset.put_str(tags::PERFORMED_PROCEDURE_STEP_END_TIME, VR::TM, "094500");
    dataset.put(DataElement::new(
        tags::PERFORMED_SERIES_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![series]),
    ));
    dataset
}

fn start(provider: Arc<MppsProvider>, normalized_sop_classes: Vec<String>) -> (DicomScp, PathBuf) {
    start_with(
        provider,
        ScpOptions {
            normalized_sop_classes,
            ..Default::default()
        },
    )
}

fn start_with(provider: Arc<MppsProvider>, options: ScpOptions) -> (DicomScp, PathBuf) {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-normalized-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&cache_dir).unwrap();
    let scp = start_scp(
        0,
        cache_dir.clone(),
        provider,
        ScpOptions {
            ae_title: "MPPS-SCP".to_owned(),
            idle_timeout: Duration::from_secs(10),
            ..options
        },
    )
    .unwrap();
    (scp, cache_dir)
}

fn stop(scp: DicomScp, cache_dir: PathBuf) {
    scp.stop();
    std::fs::remove_dir_all(cache_dir).ok();
}

fn scu_options() -> NormalizedScuOptions {
    NormalizedScuOptions {
        calling_ae_title: "MODALITY".to_owned(),
        called_ae_title: Some("MPPS-SCP".to_owned()),
        timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    }
}

fn request(
    command: NormalizedCommand,
    sop_instance_uid: Option<&str>,
    dataset: Option<InMemDicomObject>,
) -> NormalizedScuRequest {
    NormalizedScuRequest {
        command,
        sop_class_uid: MPPS.to_owned(),
        sop_instance_uid: sop_instance_uid.map(str::to_owned),
        type_id: None,
        dataset,
    }
}

#[test]
fn n_create_without_an_instance_uid_gets_a_generated_one_and_n_set_completes_it_on_another_association(
) {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    let destination = format!("127.0.0.1:{}", scp.local_port());

    let created = normalized_scu(
        &destination,
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        scu_options(),
    )
    .unwrap();
    assert_eq!(created.status, 0x0000);
    let uid = created.sop_instance_uid.clone().expect("an assigned UID");
    assert!(uid.starts_with("2.25."), "{uid}");
    assert!(uid.len() <= 64, "{uid}");
    let returned = created.dataset.expect("the response data set");
    assert_eq!(status_of(&returned), "IN PROGRESS");
    {
        let calls = provider.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, NormalizedCommand::Create);
        assert_eq!(calls[0].1, MPPS);
        assert_eq!(
            calls[0].2, uid,
            "the handler saw the UID the response names"
        );
        assert!(calls[0].3, "generated");
        assert_eq!(calls[0].4, "MODALITY");
        let stored = provider.instances.lock().unwrap();
        let stored = stored.get(&uid).unwrap();
        assert_eq!(
            stored
                .element(tags::PATIENT_NAME)
                .unwrap()
                .to_str()
                .unwrap()
                .trim(),
            "DOE^JANE"
        );
        let scheduled = stored
            .element(tags::SCHEDULED_STEP_ATTRIBUTES_SEQUENCE)
            .unwrap()
            .items()
            .unwrap();
        assert_eq!(scheduled.len(), 1, "sequences arrive intact");
    }

    // N-SET on a new association, Implicit VR Little Endian only this time.
    let set = normalized_scu(
        &destination,
        &request(NormalizedCommand::Set, Some(&uid), Some(mpps_completed())),
        NormalizedScuOptions {
            transfer_syntaxes: vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()],
            ..scu_options()
        },
    )
    .unwrap();
    assert_eq!(set.status, 0x0000);
    assert_eq!(set.sop_instance_uid.as_deref(), Some(uid.as_str()));
    assert!(set.dataset.is_none());
    assert_eq!(
        status_of(provider.instances.lock().unwrap().get(&uid).unwrap()),
        "COMPLETED"
    );

    // A second N-SET is refused by the provider's own rule, its status and comment reach the requestor.
    let again = normalized_scu(
        &destination,
        &request(NormalizedCommand::Set, Some(&uid), Some(mpps_completed())),
        scu_options(),
    )
    .unwrap();
    assert_eq!(again.status, 0xC310);
    assert_eq!(
        again.error_comment.as_deref(),
        Some("performed procedure step is no longer in progress")
    );
    stop(scp, cache_dir);
}

#[test]
fn n_create_with_an_instance_uid_keeps_it_and_a_duplicate_is_the_providers_status() {
    let provider = Arc::new(MppsProvider {
        assign_uid: Some("1.2.3.999".to_owned()),
        ..Default::default()
    });
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    let destination = format!("127.0.0.1:{}", scp.local_port());
    let uid = "1.2.826.0.1.3680043.10.2.3";
    let created = normalized_scu(
        &destination,
        &request(
            NormalizedCommand::Create,
            Some(uid),
            Some(mpps_in_progress()),
        ),
        scu_options(),
    )
    .unwrap();
    assert_eq!(created.status, 0x0000);
    assert_eq!(created.sop_instance_uid.as_deref(), Some(uid));
    assert!(!provider.calls.lock().unwrap()[0].3, "not generated");

    let duplicate = normalized_scu(
        &destination,
        &request(
            NormalizedCommand::Create,
            Some(uid),
            Some(mpps_in_progress()),
        ),
        scu_options(),
    )
    .unwrap();
    assert_eq!(duplicate.status, 0x0111);
    assert_eq!(duplicate.sop_instance_uid.as_deref(), Some(uid));

    // Without a UID of the request's own, the provider may name the instance.
    let assigned = normalized_scu(
        &destination,
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        scu_options(),
    )
    .unwrap();
    assert_eq!(assigned.status, 0x0000);
    assert_eq!(assigned.sop_instance_uid.as_deref(), Some("1.2.3.999"));
    stop(scp, cache_dir);
}

#[test]
fn an_unlisted_mpps_sop_class_is_not_negotiated_and_an_unlisted_n_sop_class_is_0122() {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start(provider.clone(), Vec::new());
    let destination = format!("127.0.0.1:{}", scp.local_port());
    let error = normalized_scu(
        &destination,
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        scu_options(),
    )
    .unwrap_err();
    assert!(
        matches!(
            error,
            DimseError::NoAcceptedPresentationContext | DimseError::Association(_)
        ),
        "{error:?}"
    );
    stop(scp, cache_dir);

    // A SOP class the promiscuous acceptor takes but no handler is listed for: answered 0x0122.
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    let destination = format!("127.0.0.1:{}", scp.local_port());
    let other = "1.2.840.10008.5.1.4.34.6.1"; // Unified Procedure Step - Push
    let response = normalized_scu(
        &destination,
        &NormalizedScuRequest {
            command: NormalizedCommand::Create,
            sop_class_uid: other.to_owned(),
            sop_instance_uid: Some("1.2.3.4".to_owned()),
            type_id: None,
            dataset: Some(mpps_in_progress()),
        },
        scu_options(),
    )
    .unwrap();
    assert_eq!(response.status, 0x0122);
    assert!(response
        .error_comment
        .as_deref()
        .is_some_and(|comment| comment.contains("not supported")));
    assert!(provider.calls.lock().unwrap().is_empty());
    stop(scp, cache_dir);
}

#[test]
fn n_set_without_a_dataset_and_for_an_unknown_instance_reaches_the_provider() {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    let destination = format!("127.0.0.1:{}", scp.local_port());
    let response = normalized_scu(
        &destination,
        &request(NormalizedCommand::Set, Some("1.2.3.4.5"), None),
        scu_options(),
    )
    .unwrap();
    assert_eq!(response.status, 0x0112);
    assert_eq!(response.sop_instance_uid.as_deref(), Some("1.2.3.4.5"));
    // An N-SET needs its instance UID: refused before anything is sent.
    assert!(matches!(
        normalized_scu(
            &destination,
            &request(NormalizedCommand::Set, None, None),
            scu_options()
        ),
        Err(DimseError::Protocol(_))
    ));
    stop(scp, cache_dir);
}

#[test]
fn a_handler_error_or_panic_is_0110_and_the_scp_keeps_serving() {
    for provider in [
        MppsProvider {
            fail_with: Some("database unavailable".to_owned()),
            ..Default::default()
        },
        MppsProvider {
            panic: true,
            ..Default::default()
        },
    ] {
        let provider = Arc::new(provider);
        let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
        let destination = format!("127.0.0.1:{}", scp.local_port());
        for _ in 0..2 {
            let response = normalized_scu(
                &destination,
                &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
                scu_options(),
            )
            .unwrap();
            assert_eq!(response.status, 0x0110);
            assert!(response.sop_instance_uid.is_some());
        }
        assert_eq!(provider.calls.lock().unwrap().len(), 2);
        stop(scp, cache_dir);
    }
}

// ---------------------------------------------------------------------------------------------
// Raw association: several operations, packed/split PDVs, other N-commands, malformed data sets
// ---------------------------------------------------------------------------------------------

fn implicit() -> &'static dcmnorm_encoding::TransferSyntax {
    dcmnorm_transcode::TransferSyntaxRegistry
        .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
        .unwrap()
}

fn raw_association(port: u16) -> (ClientAssociation<TcpStream>, u8) {
    let association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .called_ae_title("MPPS-SCP")
        .with_presentation_context(MPPS, vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .read_timeout(Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{port}"))
        .unwrap();
    let pc = association
        .presentation_contexts()
        .iter()
        .find(|pc| pc.abstract_syntax == MPPS)
        .unwrap()
        .id;
    (association, pc)
}

fn command_bytes(
    field: u16,
    message_id: u16,
    instance_uid: Option<&str>,
    has_dataset: bool,
) -> Vec<u8> {
    let (class_tag, instance_tag) = if field == 0x0140 || field == 0x0100 {
        (
            tags::AFFECTED_SOP_CLASS_UID,
            tags::AFFECTED_SOP_INSTANCE_UID,
        )
    } else {
        (
            tags::REQUESTED_SOP_CLASS_UID,
            tags::REQUESTED_SOP_INSTANCE_UID,
        )
    };
    let mut elements = vec![
        DataElement::new(class_tag, VR::UI, dicom_value!(Str, MPPS)),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [field])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [message_id])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [if has_dataset { 0x0000 } else { 0x0101 }]),
        ),
    ];
    if let Some(uid) = instance_uid {
        elements.push(DataElement::new(
            instance_tag,
            VR::UI,
            dicom_value!(Str, uid.to_owned()),
        ));
    }
    let mut data = Vec::new();
    InMemDicomObject::command_from_element_iter(elements)
        .write_dataset_with_ts(&mut data, implicit())
        .unwrap();
    data
}

fn dataset_bytes(dataset: &InMemDicomObject) -> Vec<u8> {
    let mut data = Vec::new();
    dataset
        .write_dataset_with_ts(&mut data, implicit())
        .unwrap();
    data
}

fn pdv(pc_id: u8, value_type: PDataValueType, is_last: bool, data: &[u8]) -> PDataValue {
    PDataValue {
        presentation_context_id: pc_id,
        value_type,
        is_last,
        data: data.to_vec(),
    }
}

/// Reads one response: (command, data set bytes if it said one follows).
fn receive_response(
    association: &mut ClientAssociation<TcpStream>,
) -> (InMemDicomObject, Option<InMemDicomObject>) {
    let command = match association.receive_command().unwrap() {
        Incoming::Command { data, .. } => {
            InMemDicomObject::read_dataset_with_ts(data.as_slice(), implicit()).unwrap()
        }
        other => panic!("expected a DIMSE response, got {other:?}"),
    };
    let has_dataset = u16_of(&command, tags::COMMAND_DATA_SET_TYPE) != 0x0101;
    let dataset = has_dataset.then(|| {
        let bytes = association.receive_data_set().unwrap();
        InMemDicomObject::read_dataset_with_ts(bytes.as_slice(), implicit()).unwrap()
    });
    (command, dataset)
}

fn u16_of(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> u16 {
    command.element(tag).unwrap().to_int::<u16>().unwrap()
}

fn uid_of(command: &InMemDicomObject, tag: dcmnorm_core::Tag) -> String {
    command
        .element(tag)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned()
}

#[test]
fn several_operations_on_one_association_with_packed_and_split_pdvs() {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    let (mut association, pc) = raw_association(scp.local_port());
    let uid = "1.2.826.0.1.3680043.10.2.4";

    // N-CREATE: the command in two fragments and the data set in two, all four PDVs packed in one PDU.
    let command = command_bytes(0x0140, 11, Some(uid), true);
    let data = dataset_bytes(&mpps_in_progress());
    let (c1, c2) = command.split_at(command.len() / 2);
    let (d1, d2) = data.split_at(data.len() / 3);
    association
        .send(&Pdu::PData {
            data: vec![
                pdv(pc, PDataValueType::Command, false, c1),
                pdv(pc, PDataValueType::Command, true, c2),
                pdv(pc, PDataValueType::Data, false, d1),
                pdv(pc, PDataValueType::Data, true, d2),
            ],
        })
        .unwrap();
    let (response, returned) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8140);
    assert_eq!(u16_of(&response, tags::MESSAGE_ID_BEING_RESPONDED_TO), 11);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0000);
    assert_eq!(uid_of(&response, tags::AFFECTED_SOP_CLASS_UID), MPPS);
    assert_eq!(uid_of(&response, tags::AFFECTED_SOP_INSTANCE_UID), uid);
    assert_eq!(status_of(&returned.unwrap()), "IN PROGRESS");

    // N-GET (not supported) on the same association: 0x0211 in an N-GET-RSP, the association stays usable.
    association
        .send(&Pdu::PData {
            data: vec![pdv(
                pc,
                PDataValueType::Command,
                true,
                &command_bytes(0x0110, 12, Some(uid), false),
            )],
        })
        .unwrap();
    let (response, returned) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8110);
    assert_eq!(u16_of(&response, tags::MESSAGE_ID_BEING_RESPONDED_TO), 12);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0211);
    assert_eq!(uid_of(&response, tags::AFFECTED_SOP_INSTANCE_UID), uid);
    assert!(returned.is_none());

    // N-EVENT-REPORT with a data set (not supported either): the data set is read and dropped.
    let event = dataset_bytes(&mpps_completed());
    association
        .send(&Pdu::PData {
            data: vec![
                pdv(
                    pc,
                    PDataValueType::Command,
                    true,
                    &command_bytes(0x0100, 13, Some(uid), true),
                ),
                pdv(pc, PDataValueType::Data, true, &event),
            ],
        })
        .unwrap();
    let (response, _) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8100);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0211);

    // A malformed data set: 0x0110 with a comment, and the association still answers the next request.
    association
        .send(&Pdu::PData {
            data: vec![
                pdv(
                    pc,
                    PDataValueType::Command,
                    true,
                    &command_bytes(0x0140, 14, Some("1.2.3.5"), true),
                ),
                pdv(
                    pc,
                    PDataValueType::Data,
                    true,
                    &[0x10, 0x00, 0x10, 0x00, 0xff, 0xff, 0xff, 0x7f, b'X'],
                ),
            ],
        })
        .unwrap();
    let (response, _) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8140);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0110);
    assert!(response.element(tags::ERROR_COMMENT).is_ok());

    // N-SET: the command in its own PDU, the data set in two more.
    association
        .send(&Pdu::PData {
            data: vec![pdv(
                pc,
                PDataValueType::Command,
                true,
                &command_bytes(0x0120, 15, Some(uid), true),
            )],
        })
        .unwrap();
    let data = dataset_bytes(&mpps_completed());
    let (d1, d2) = data.split_at(data.len() / 2);
    association
        .send(&Pdu::PData {
            data: vec![pdv(pc, PDataValueType::Data, false, d1)],
        })
        .unwrap();
    association
        .send(&Pdu::PData {
            data: vec![pdv(pc, PDataValueType::Data, true, d2)],
        })
        .unwrap();
    let (response, returned) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8120);
    assert_eq!(u16_of(&response, tags::MESSAGE_ID_BEING_RESPONDED_TO), 15);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0000);
    assert_eq!(uid_of(&response, tags::AFFECTED_SOP_CLASS_UID), MPPS);
    assert_eq!(uid_of(&response, tags::AFFECTED_SOP_INSTANCE_UID), uid);
    assert!(returned.is_none());

    // An N-SET without a Requested SOP Instance UID: 0x0117.
    association
        .send(&Pdu::PData {
            data: vec![pdv(
                pc,
                PDataValueType::Command,
                true,
                &command_bytes(0x0120, 16, None, false),
            )],
        })
        .unwrap();
    let (response, _) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0117);

    association.release().unwrap();
    assert_eq!(
        status_of(provider.instances.lock().unwrap().get(uid).unwrap()),
        "COMPLETED"
    );
    let calls = provider.calls.lock().unwrap();
    assert_eq!(
        calls.len(),
        2,
        "only the valid N-CREATE and N-SET: {calls:?}"
    );
    drop(calls);
    stop(scp, cache_dir);
}

// ---------------------------------------------------------------------------------------------
// JSON adapters for the bindings
// ---------------------------------------------------------------------------------------------

#[test]
fn request_and_outcome_json_round_trip() {
    let dataset = mpps_in_progress();
    let ended = super::FindRequestEnded::default();
    let request = NormalizedRequest {
        command: NormalizedCommand::Create,
        sop_class_uid: MPPS,
        type_id: None,
        sop_instance_uid: "2.25.1",
        sop_instance_uid_generated: true,
        calling_ae_title: "MODALITY",
        called_ae_title: "MPPS-SCP",
        peer: "127.0.0.1:1234",
        dataset: &dataset,
        ended: &ended,
    };
    let json: serde_json::Value = serde_json::from_str(
        &normalized_request_json(&request, FindJsonNaming::CamelCase).unwrap(),
    )
    .unwrap();
    assert_eq!(json["command"], "N-CREATE");
    assert_eq!(json["sopClassUid"], MPPS);
    assert_eq!(json["sopInstanceUid"], "2.25.1");
    assert_eq!(json["callingAeTitle"], "MODALITY");
    assert_eq!(json["calledAeTitle"], "MPPS-SCP");
    assert_eq!(json["peer"], "127.0.0.1:1234");
    assert_eq!(json["dataset"]["00400252"]["Value"][0], "IN PROGRESS");
    let empty = InMemDicomObject::new_empty();
    let no_dataset = NormalizedRequest {
        command: NormalizedCommand::Set,
        dataset: &empty,
        ..request
    };
    let json: serde_json::Value = serde_json::from_str(
        &normalized_request_json(&no_dataset, FindJsonNaming::CamelCase).unwrap(),
    )
    .unwrap();
    assert_eq!(json["command"], "N-SET");
    assert_eq!(json["dataset"], serde_json::json!({}));
    let snake: serde_json::Value = serde_json::from_str(
        &normalized_request_json(&request, FindJsonNaming::SnakeCase).unwrap(),
    )
    .unwrap();
    assert_eq!(snake["sop_instance_uid"], "2.25.1");

    let outcome = normalized_outcome_from_json(
        r#"{"status":0,"sopInstanceUid":" 1.2.3 ","dataset":{"00400252":{"vr":"CS","Value":["IN PROGRESS"]}}}"#,
        "cb",
    )
    .unwrap();
    assert_eq!(outcome.status, 0);
    assert_eq!(outcome.sop_instance_uid.as_deref(), Some("1.2.3"));
    assert_eq!(status_of(&outcome.dataset.unwrap()), "IN PROGRESS");
    let failed =
        normalized_outcome_from_json(r#"{"status":272,"error_comment":"boom"}"#, "cb").unwrap();
    assert_eq!(failed.status, 0x0110);
    assert_eq!(failed.error_comment.as_deref(), Some("boom"));
    for bad in [
        "",
        "[]",
        "{}",
        r#"{"status":"0"}"#,
        r#"{"status":70000}"#,
        r#"{"status":0,"dataset":[]}"#,
        r#"{"status":0,"sopInstanceUid":5}"#,
    ] {
        let error = normalized_outcome_from_json(bad, "cb").unwrap_err();
        assert!(error.starts_with("cb"), "{bad}: {error}");
    }

    let parsed = normalized_scu_request_from_json(
        r#"{"command":"n-set","sopClassUid":"1.2.840.10008.3.1.2.3.3","sopInstanceUid":"1.2.3","dataset":{}}"#,
    )
    .unwrap();
    assert_eq!(parsed.command, NormalizedCommand::Set);
    assert_eq!(parsed.sop_instance_uid.as_deref(), Some("1.2.3"));
    assert!(parsed.dataset.is_some());
    let no_dataset = normalized_scu_request_from_json(
        r#"{"command":"N-CREATE","sop_class_uid":"1.2.840.10008.3.1.2.3.3"}"#,
    )
    .unwrap();
    assert!(no_dataset.dataset.is_none());
    assert!(no_dataset.sop_instance_uid.is_none());
    for bad in [
        r#"{"sopClassUid":"1.2"}"#,
        r#"{"command":"N-GET","sopClassUid":"1.2"}"#,
        r#"{"command":"N-SET"}"#,
        r#"{"command":"N-SET","sopClassUid":"1.2","dataset":"x"}"#,
    ] {
        assert!(normalized_scu_request_from_json(bad).is_err(), "{bad}");
    }

    let response = super::NormalizedScuResponse {
        status: 0xB000,
        sop_instance_uid: None,
        dataset: None,
        error_comment: Some("warning".to_owned()),
    };
    let json: serde_json::Value =
        serde_json::from_str(&normalized_scu_response_json(&response, false).unwrap()).unwrap();
    assert_eq!(json["status"], 0xB000);
    assert!(json["sopInstanceUid"].is_null());
    assert_eq!(json["dataset"], serde_json::json!({}));
    assert_eq!(json["errorComment"], "warning");
}

// ---------------------------------------------------------------------------------------------
// Data set limits and presentation contexts (SCP)
// ---------------------------------------------------------------------------------------------

/// Sends `field` with `dataset` cut into PDVs of `fragment` bytes, `per_pdu` PDVs per P-DATA-TF.
fn send_fragmented(
    association: &mut ClientAssociation<TcpStream>,
    pc: u8,
    command: Vec<u8>,
    data: &[u8],
    fragment: usize,
) {
    association
        .send(&Pdu::PData {
            data: vec![pdv(pc, PDataValueType::Command, true, &command)],
        })
        .unwrap();
    let chunks: Vec<&[u8]> = data.chunks(fragment).collect();
    for (index, chunk) in chunks.iter().enumerate() {
        association
            .send(&Pdu::PData {
                data: vec![pdv(
                    pc,
                    PDataValueType::Data,
                    index + 1 == chunks.len(),
                    chunk,
                )],
            })
            .unwrap();
    }
}

fn large_dataset(bytes: usize) -> Vec<u8> {
    let mut dataset = mpps_in_progress();
    dataset.put_str(
        tags::PERFORMED_PROCEDURE_STEP_DESCRIPTION,
        VR::LO,
        "x".repeat(bytes),
    );
    dataset_bytes(&dataset)
}

#[test]
fn an_oversized_or_refused_data_set_is_dropped_and_the_association_stays_usable() {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start_with(
        provider.clone(),
        ScpOptions {
            normalized_sop_classes: vec![MPPS.to_owned()],
            max_normalized_data_set_bytes: 4096,
            ..Default::default()
        },
    );
    let (mut association, pc) = raw_association(scp.local_port());

    // Over the limit, in 1 KiB fragments: 0x0213 without calling the handler.
    send_fragmented(
        &mut association,
        pc,
        command_bytes(0x0140, 1, Some("1.2.3.1"), true),
        &large_dataset(64 * 1024),
        1024,
    );
    let (response, _) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8140);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0213);
    assert_eq!(
        uid_of(&response, tags::AFFECTED_SOP_INSTANCE_UID),
        "1.2.3.1"
    );

    // N-ACTION with a large data set: dropped as it arrives, 0x0211.
    send_fragmented(
        &mut association,
        pc,
        command_bytes(0x0130, 2, Some("1.2.3.1"), true),
        &large_dataset(256 * 1024),
        8192,
    );
    let (response, _) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8130);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0211);

    // Under the limit: the handler gets it.
    send_fragmented(
        &mut association,
        pc,
        command_bytes(0x0140, 3, Some("1.2.3.2"), true),
        &dataset_bytes(&mpps_in_progress()),
        100,
    );
    let (response, _) = receive_response(&mut association);
    assert_eq!(u16_of(&response, tags::STATUS), 0x0000);
    association.release().unwrap();
    let calls = provider.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].2, "1.2.3.2");
    stop(scp, cache_dir);

    // An unlisted SOP class with a large data set: dropped, 0x0122.
    let (scp, cache_dir) = start(
        provider.clone(),
        vec!["1.2.840.10008.5.1.4.34.6.1".to_owned()],
    );
    let other = "1.2.840.10008.5.1.4.34.6.2";
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .with_presentation_context(other, vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .read_timeout(Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc = association.presentation_contexts()[0].id;
    for message_id in [1, 2] {
        let mut command = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, other),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0140])),
            DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [message_id])),
            DataElement::new(tags::COMMAND_DATA_SET_TYPE, VR::US, dicom_value!(U16, [0])),
        ]);
        command.put_str(tags::AFFECTED_SOP_INSTANCE_UID, VR::UI, "1.2.3.3");
        let mut bytes = Vec::new();
        command
            .write_dataset_with_ts(&mut bytes, implicit())
            .unwrap();
        send_fragmented(
            &mut association,
            pc,
            bytes,
            &large_dataset(512 * 1024),
            16 * 1024,
        );
        let (response, _) = receive_response(&mut association);
        assert_eq!(u16_of(&response, tags::STATUS), 0x0122);
        assert_eq!(
            u16_of(&response, tags::MESSAGE_ID_BEING_RESPONDED_TO),
            message_id
        );
    }
    association.release().unwrap();
    assert_eq!(
        provider.calls.lock().unwrap().len(),
        1,
        "no new handler call"
    );
    stop(scp, cache_dir);
}

#[test]
fn a_command_on_a_context_not_accepted_for_its_sop_class_is_0122_without_the_handler() {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    // MPPS proposed with a transfer syntax nobody supports (rejected, id 1), and Verification (accepted, id 3).
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .with_presentation_context(MPPS, vec!["1.2.3.4.5.6.7.8".to_owned()])
        .with_presentation_context(
            uids::VERIFICATION,
            vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()],
        )
        .read_timeout(Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let verification = association
        .presentation_contexts()
        .iter()
        .find(|pc| pc.abstract_syntax == uids::VERIFICATION)
        .unwrap()
        .id;
    let rejected = if verification == 1 { 3 } else { 1 };
    for (pc, message_id) in [(rejected, 1u16), (verification, 2)] {
        // An N-SET without a data set on the rejected MPPS context, then on the Verification context.
        association
            .send(&Pdu::PData {
                data: vec![pdv(
                    pc,
                    PDataValueType::Command,
                    true,
                    &command_bytes(0x0120, message_id, Some("1.2.3.4"), false),
                )],
            })
            .unwrap();
        let (response, _) = receive_response(&mut association);
        assert_eq!(u16_of(&response, tags::COMMAND_FIELD), 0x8120);
        assert_eq!(
            u16_of(&response, tags::MESSAGE_ID_BEING_RESPONDED_TO),
            message_id
        );
        assert_eq!(u16_of(&response, tags::STATUS), 0x0122);
    }
    association.release().unwrap();
    assert!(provider.calls.lock().unwrap().is_empty());
    stop(scp, cache_dir);
}

// ---------------------------------------------------------------------------------------------
// SCU: response checks, release, cancel
// ---------------------------------------------------------------------------------------------

/// A one-association MPPS peer that answers the first request with `respond(command field, message id)` and then either
/// acknowledges the release or, with `hold_release`, never answers it.
fn mock_peer(
    respond: impl FnOnce(u16, u16) -> InMemDicomObject + Send + 'static,
    hold_release: bool,
) -> (std::thread::JoinHandle<()>, String) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .with_abstract_syntax(MPPS)
            .establish(stream)
            .unwrap();
        let (pc, command) = match association.receive_command().unwrap() {
            Incoming::Command {
                presentation_context_id,
                data,
            } => (
                presentation_context_id,
                InMemDicomObject::read_dataset_with_ts(data.as_slice(), implicit()).unwrap(),
            ),
            other => panic!("{other:?}"),
        };
        if u16_of(&command, tags::COMMAND_DATA_SET_TYPE) != 0x0101 {
            association.receive_data_set().unwrap();
        }
        let response = respond(
            u16_of(&command, tags::COMMAND_FIELD),
            u16_of(&command, tags::MESSAGE_ID),
        );
        let mut bytes = Vec::new();
        response
            .write_dataset_with_ts(&mut bytes, implicit())
            .unwrap();
        association
            .send(&Pdu::PData {
                data: vec![pdv(pc, PDataValueType::Command, true, &bytes)],
            })
            .unwrap();
        match association.receive_command() {
            Ok(Incoming::Pdu(Pdu::ReleaseRQ)) if !hold_release => {
                let _ = association.send(&Pdu::ReleaseRP);
            }
            Ok(_) => std::thread::sleep(Duration::from_secs(3)),
            Err(_) => {}
        }
    });
    (handle, address)
}

fn rsp(
    field: u16,
    message_id: u16,
    status: u16,
    class: Option<&str>,
    instance: Option<&str>,
) -> InMemDicomObject {
    let mut elements = vec![
        DataElement::new(
            tags::COMMAND_FIELD,
            VR::US,
            dicom_value!(U16, [field | 0x8000]),
        ),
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
    ];
    if let Some(class) = class {
        elements.push(DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, class.to_owned()),
        ));
    }
    if let Some(instance) = instance {
        elements.push(DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, instance.to_owned()),
        ));
    }
    InMemDicomObject::command_from_element_iter(elements)
}

fn mock_options() -> NormalizedScuOptions {
    NormalizedScuOptions {
        timeout: Some(Duration::from_secs(2)),
        ..Default::default()
    }
}

#[test]
fn the_scu_checks_that_the_response_is_about_the_requested_instance() {
    // N-SET answered about another instance.
    let (peer, address) = mock_peer(|f, m| rsp(f, m, 0, Some(MPPS), Some("9.9.9")), false);
    let error = normalized_scu(
        &address,
        &request(
            NormalizedCommand::Set,
            Some("1.2.3"),
            Some(mpps_completed()),
        ),
        mock_options(),
    )
    .unwrap_err();
    assert!(error.to_string().contains("9.9.9"), "{error}");
    peer.join().unwrap();

    // Another SOP class.
    let (peer, address) = mock_peer(|f, m| rsp(f, m, 0, Some("1.2.3.4"), Some("1.2.3")), false);
    let error = normalized_scu(
        &address,
        &request(NormalizedCommand::Set, Some("1.2.3"), None),
        mock_options(),
    )
    .unwrap_err();
    assert!(error.to_string().contains("SOP class"), "{error}");
    peer.join().unwrap();

    // A successful N-CREATE that names no instance when the request named none.
    let (peer, address) = mock_peer(|f, m| rsp(f, m, 0, Some(MPPS), None), false);
    let error = normalized_scu(
        &address,
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        mock_options(),
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("names no Affected SOP Instance UID"),
        "{error}"
    );
    peer.join().unwrap();

    // A failed N-CREATE may name none; an N-SET-RSP that leaves the UIDs out is about the requested instance.
    let (peer, address) = mock_peer(|f, m| rsp(f, m, 0x0110, None, None), false);
    let response = normalized_scu(
        &address,
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        mock_options(),
    )
    .unwrap();
    assert_eq!(response.status, 0x0110);
    assert!(response.sop_instance_uid.is_none());
    peer.join().unwrap();
    let (peer, address) = mock_peer(|f, m| rsp(f, m, 0, None, None), false);
    let response = normalized_scu(
        &address,
        &request(NormalizedCommand::Set, Some("1.2.3"), None),
        mock_options(),
    )
    .unwrap();
    assert_eq!(response.sop_instance_uid.as_deref(), Some("1.2.3"));
    peer.join().unwrap();
}

#[test]
fn the_scu_keeps_the_response_when_the_release_is_never_acknowledged() {
    let (peer, address) = mock_peer(|f, m| rsp(f, m, 0, Some(MPPS), Some("2.25.42")), true);
    let started = std::time::Instant::now();
    let response = normalized_scu(
        &address,
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        mock_options(),
    )
    .unwrap();
    assert_eq!(response.status, 0);
    assert_eq!(response.sop_instance_uid.as_deref(), Some("2.25.42"));
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "bounded by the deadline"
    );
    peer.join().unwrap();
}

#[test]
fn a_cancel_requested_before_sending_sends_nothing() {
    let provider = Arc::new(MppsProvider::default());
    let (scp, cache_dir) = start(provider.clone(), vec![MPPS.to_owned()]);
    let cancel = super::CancelSignal::new();
    cancel.request(super::CancelMode::Abort);
    let error = normalized_scu(
        &format!("127.0.0.1:{}", scp.local_port()),
        &request(NormalizedCommand::Create, None, Some(mpps_in_progress())),
        NormalizedScuOptions {
            cancel: Some(cancel),
            ..scu_options()
        },
    )
    .unwrap_err();
    assert!(matches!(error, DimseError::Cancelled(_)), "{error:?}");
    std::thread::sleep(Duration::from_millis(200));
    assert!(provider.calls.lock().unwrap().is_empty());
    stop(scp, cache_dir);
}

// ---------------------------------------------------------------------------------------------
// Storage commitment (PS3.4 J.3): N-ACTION, N-EVENT-REPORT and role selection
// ---------------------------------------------------------------------------------------------

const COMMITMENT: &str = uids::STORAGE_COMMITMENT_PUSH_MODEL;
const COMMITMENT_INSTANCE: &str = uids::STORAGE_COMMITMENT_PUSH_MODEL_INSTANCE;
const TRANSACTION: &str = "1.2.826.0.1.3680043.10.4.1";

/// (command, type, instance, Transaction UID) of one handler call.
type CommitmentCall = (NormalizedCommand, Option<u16>, String, String);

/// Records what it is told and answers `status`, with the Transaction UID.
#[derive(Default)]
struct CommitmentPeer {
    calls: Mutex<Vec<CommitmentCall>>,
    status: u16,
}

impl ScpHandlers for CommitmentPeer {
    fn on_find(
        &self,
        _filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String> {
        Ok(Vec::new())
    }

    fn on_normalized(&self, request: &NormalizedRequest<'_>) -> Result<NormalizedOutcome, String> {
        self.calls.lock().unwrap().push((
            request.command,
            request.type_id,
            request.sop_instance_uid.to_owned(),
            uid_of(request.dataset, tags::TRANSACTION_UID),
        ));
        let mut returned = InMemDicomObject::new_empty();
        returned.put_str(tags::TRANSACTION_UID, VR::UI, TRANSACTION);
        Ok(NormalizedOutcome {
            status: self.status,
            dataset: Some(returned),
            ..Default::default()
        })
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, _stored: &HashMap<String, Vec<String>>) {}
}

#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<String>>>);

impl super::DimseLogger for Lines {
    fn log(&self, message: String) {
        self.0.lock().unwrap().push(message);
    }
}

impl Lines {
    fn has(&self, part: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.contains(part))
    }
}

fn start_commitment(peer: Arc<CommitmentPeer>, listed: &[&str], log: &Lines) -> DicomScp {
    start_scp(
        0,
        std::env::temp_dir(),
        peer,
        ScpOptions {
            idle_timeout: Duration::from_secs(10),
            normalized_sop_classes: listed.iter().map(|uid| (*uid).to_owned()).collect(),
            on_log: Some(Arc::new(log.clone())),
            ..Default::default()
        },
    )
    .unwrap()
}

fn commitment(command: NormalizedCommand, type_id: u16) -> NormalizedScuRequest {
    let mut item = InMemDicomObject::new_empty();
    item.put_str(
        tags::REFERENCED_SOP_CLASS_UID,
        VR::UI,
        "1.2.840.10008.5.1.4.1.1.2",
    );
    item.put_str(tags::REFERENCED_SOP_INSTANCE_UID, VR::UI, "1.2.3.4");
    let mut dataset = InMemDicomObject::new_empty();
    dataset.put_str(tags::TRANSACTION_UID, VR::UI, TRANSACTION);
    dataset.put(DataElement::new(
        tags::REFERENCED_SOP_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![item]),
    ));
    NormalizedScuRequest {
        command,
        sop_class_uid: COMMITMENT.to_owned(),
        sop_instance_uid: Some(COMMITMENT_INSTANCE.to_owned()),
        type_id: Some(type_id),
        dataset: Some(dataset),
    }
}

#[test]
fn a_storage_commitment_request_and_its_result_reach_the_handler() {
    let peer = Arc::new(CommitmentPeer::default());
    let log = Lines::default();
    let scp = start_commitment(peer.clone(), &[COMMITMENT], &log);
    let destination = format!("127.0.0.1:{}", scp.local_port());
    for (command, type_id) in [
        (NormalizedCommand::Action, 1),
        (NormalizedCommand::EventReport, 2),
    ] {
        let scu_log = Lines::default();
        let response = normalized_scu(
            &destination,
            &commitment(command, type_id),
            NormalizedScuOptions {
                on_log: Some(Box::new(scu_log.clone())),
                ..scu_options()
            },
        )
        .unwrap();
        assert_eq!(response.status, 0);
        assert_eq!(
            response.sop_instance_uid.as_deref(),
            Some(COMMITMENT_INSTANCE)
        );
        assert_eq!(
            uid_of(&response.dataset.unwrap(), tags::TRANSACTION_UID),
            TRANSACTION
        );
        assert_eq!(
            peer.calls.lock().unwrap().last().unwrap(),
            &(
                command,
                Some(type_id),
                COMMITMENT_INSTANCE.to_owned(),
                TRANSACTION.to_owned()
            )
        );
        assert!(!scu_log.has("did not answer the proposed SCP role"));
    }
    let head = format!("SOP class {COMMITMENT}, SOP instance {COMMITMENT_INSTANCE}");
    for line in [
        format!("received N-ACTION-RQ (message id 1): {head}, Action Type ID 1, with a data set"),
        "sending N-ACTION-RSP: status=0x0000, with a data set".to_owned(),
        format!(
            "received N-EVENT-REPORT-RQ (message id 1): {head}, Event Type ID 2, with a data set"
        ),
        "sending N-EVENT-REPORT-RSP: status=0x0000, with a data set".to_owned(),
    ] {
        assert!(
            log.0.lock().unwrap().contains(&line),
            "{line}: {log:?}",
            log = log.0
        );
    }
    assert!(log
        .has("accepted the proposed roles for 1.2.840.10008.1.20.1: requestor as SCU 0, as SCP 1"));
    scp.stop();
}

#[test]
fn a_failure_status_of_a_commitment_is_a_result() {
    let peer = Arc::new(CommitmentPeer {
        status: 0x0110,
        ..Default::default()
    });
    let scp = start_commitment(peer, &[COMMITMENT], &Lines::default());
    let response = normalized_scu(
        &format!("127.0.0.1:{}", scp.local_port()),
        &commitment(NormalizedCommand::Action, 1),
        scu_options(),
    )
    .unwrap();
    assert_eq!(response.status, 0x0110);
    scp.stop();
}

/// The limit on a request's data set holds for what a deflated one inflates to: here some kilobytes on the wire for 64 MB.
#[test]
fn a_deflated_data_set_over_the_limit_once_inflated_is_refused() {
    let peer = Arc::new(CommitmentPeer::default());
    let log = Lines::default();
    let scp = start_commitment(peer.clone(), &[COMMITMENT], &log);
    let destination = format!("127.0.0.1:{}", scp.local_port());
    let options = || NormalizedScuOptions {
        transfer_syntaxes: vec![uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN.to_owned()],
        ..scu_options()
    };
    let mut large = commitment(NormalizedCommand::Action, 1);
    large.dataset.as_mut().unwrap().put(DataElement::new(
        tags::ENCAPSULATED_DOCUMENT,
        VR::OB,
        dcmnorm_core::PrimitiveValue::from(vec![0u8; 64 << 20]),
    ));
    let response = normalized_scu(&destination, &large, options()).unwrap();
    assert_eq!(response.status, 0x0213);
    assert!(log.has("N-ACTION-RQ data set is larger than 4194304 bytes; dropped"));
    assert!(peer.calls.lock().unwrap().is_empty());

    let small = commitment(NormalizedCommand::Action, 1);
    let response = normalized_scu(&destination, &small, options()).unwrap();
    assert_eq!(response.status, 0);
    assert_eq!(peer.calls.lock().unwrap()[0].3, TRANSACTION);
    scp.stop();
}

#[test]
fn storage_commitment_is_refused_at_negotiation_unless_listed() {
    let peer = Arc::new(CommitmentPeer::default());
    let scp = start_commitment(peer.clone(), &[MPPS], &Lines::default());
    for command in [NormalizedCommand::Action, NormalizedCommand::EventReport] {
        let error = normalized_scu(
            &format!("127.0.0.1:{}", scp.local_port()),
            &commitment(command, 1),
            scu_options(),
        )
        .unwrap_err();
        assert!(
            error.to_string().contains("no presentation context"),
            "{error}"
        );
    }
    assert!(peer.calls.lock().unwrap().is_empty());
    scp.stop();
}

/// The operations a SOP class doesn't have, and requests without a type or an instance, are answered by the SCP itself.
#[test]
fn an_operation_the_sop_class_lacks_or_an_incomplete_request_does_not_reach_the_handler() {
    let peer = Arc::new(CommitmentPeer::default());
    let ups = "1.2.840.10008.5.1.4.34.6.1";
    let unlisted = "1.2.840.10008.5.1.4.34.6.2";
    let scp = start_commitment(peer.clone(), &[MPPS, COMMITMENT, ups], &Lines::default());
    let destination = format!("127.0.0.1:{}", scp.local_port());
    let action = |class: &str, command| NormalizedScuRequest {
        sop_class_uid: class.to_owned(),
        ..commitment(command, 1)
    };
    for (class, command, status) in [
        (COMMITMENT, NormalizedCommand::Create, 0x0211),
        (COMMITMENT, NormalizedCommand::Set, 0x0211),
        (MPPS, NormalizedCommand::Action, 0x0211),
        (MPPS, NormalizedCommand::EventReport, 0x0211),
        (unlisted, NormalizedCommand::Action, 0x0211),
        (unlisted, NormalizedCommand::Set, 0x0122),
    ] {
        let response =
            normalized_scu(&destination, &action(class, command), scu_options()).unwrap();
        assert_eq!(response.status, status, "{class} {command:?}");
    }
    assert!(peer.calls.lock().unwrap().is_empty());
    // Another listed SOP class has them.
    let response = normalized_scu(
        &destination,
        &action(ups, NormalizedCommand::Action),
        scu_options(),
    )
    .unwrap();
    assert_eq!(response.status, 0);
    assert_eq!(peer.calls.lock().unwrap().len(), 1);

    // Hand-built commands without a type, then without an instance, on one association.
    let mut association = dcmnorm_dimse::ClientAssociationOptions::new()
        .with_presentation_context(COMMITMENT, vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .establish_with(&destination)
        .unwrap();
    let pc = association.presentation_contexts()[0].id;
    for (field, instance, type_id, status) in [
        (0x0130u16, true, None, 0x0123),
        (0x0100, true, None, 0x0113),
        (0x0130, false, Some(1u16), 0x0117),
        (0x0100, false, Some(1), 0x0117),
        // N-EVENT-REPORT without role selection is still taken.
        (0x0100, true, Some(1), 0),
    ] {
        let event = field == 0x0100;
        let (class_tag, instance_tag, type_tag) = if event {
            (
                tags::AFFECTED_SOP_CLASS_UID,
                tags::AFFECTED_SOP_INSTANCE_UID,
                tags::EVENT_TYPE_ID,
            )
        } else {
            (
                tags::REQUESTED_SOP_CLASS_UID,
                tags::REQUESTED_SOP_INSTANCE_UID,
                tags::ACTION_TYPE_ID,
            )
        };
        let mut elements = vec![
            DataElement::new(class_tag, VR::UI, dicom_value!(Str, COMMITMENT)),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [field])),
            DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [7])),
            DataElement::new(tags::COMMAND_DATA_SET_TYPE, VR::US, dicom_value!(U16, [0])),
        ];
        if instance {
            elements.push(DataElement::new(
                instance_tag,
                VR::UI,
                dicom_value!(Str, COMMITMENT_INSTANCE),
            ));
        }
        if let Some(id) = type_id {
            elements.push(DataElement::new(type_tag, VR::US, dicom_value!(U16, [id])));
        }
        let mut bytes = Vec::new();
        InMemDicomObject::command_from_element_iter(elements)
            .write_dataset_with_ts(&mut bytes, implicit())
            .unwrap();
        let data = dataset_bytes(&commitment(NormalizedCommand::Action, 1).dataset.unwrap());
        association
            .send(&Pdu::PData {
                data: vec![
                    pdv(pc, PDataValueType::Command, true, &bytes),
                    pdv(pc, PDataValueType::Data, true, &data),
                ],
            })
            .unwrap();
        let (response, _) = receive_response(&mut association);
        assert_eq!(u16_of(&response, tags::COMMAND_FIELD), field | 0x8000);
        assert_eq!(u16_of(&response, tags::STATUS), status);
        assert_eq!(
            response
                .element(type_tag)
                .ok()
                .map(|element| element.to_int::<u16>().unwrap()),
            type_id,
            "the response names the request's type"
        );
    }
    association.release().unwrap();
    assert_eq!(peer.calls.lock().unwrap().len(), 2);
    scp.stop();
}

#[test]
fn a_request_without_its_type_or_instance_is_not_sent() {
    for (command, message) in [
        (NormalizedCommand::Action, "Action Type ID"),
        (NormalizedCommand::EventReport, "Event Type ID"),
    ] {
        // Nothing listens on this address: the check comes first.
        let no_type = NormalizedScuRequest {
            type_id: None,
            ..commitment(command, 1)
        };
        let error = normalized_scu("127.0.0.1:1", &no_type, mock_options()).unwrap_err();
        assert!(error.to_string().contains(message), "{error}");
        let no_instance = NormalizedScuRequest {
            sop_instance_uid: None,
            ..commitment(command, 1)
        };
        let error = normalized_scu("127.0.0.1:1", &no_instance, mock_options()).unwrap_err();
        assert!(error.to_string().contains("SOP Instance UID"), "{error}");
    }
}

type RolePeerSaw = (Vec<Vec<u8>>, bool);

/// A peer that takes the SOP class and answers the proposed roles with `answer` (none: no item), then the request, if one
/// comes. Returns the role items it was sent and whether a request came.
fn role_peer(answer: Option<(u8, u8)>) -> (std::thread::JoinHandle<RolePeerSaw>, String) {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut read = || -> Option<(u8, Vec<u8>)> {
            let mut head = [0; 6];
            stream.read_exact(&mut head).ok()?;
            let mut body = vec![0; u32::from_be_bytes(head[2..].try_into().unwrap()) as usize];
            stream.read_exact(&mut body).ok()?;
            Some((head[0], body))
        };
        let item = |kind: u8, value: &[u8]| {
            let mut out = vec![kind, 0];
            out.extend((value.len() as u16).to_be_bytes());
            out.extend(value);
            out
        };
        let (kind, request) = read().unwrap();
        assert_eq!(kind, 1);
        // The role items of the A-ASSOCIATE-RQ, found by hand rather than with the code under test.
        let mut roles = Vec::new();
        let mut at = 68;
        while at < request.len() {
            let length = u16::from_be_bytes([request[at + 2], request[at + 3]]) as usize;
            if request[at] == 0x50 {
                let end = at + 4 + length;
                let mut sub = at + 4;
                while sub < end {
                    let length = u16::from_be_bytes([request[sub + 2], request[sub + 3]]) as usize;
                    if request[sub] == 0x54 {
                        roles.push(request[sub + 4..sub + 4 + length].to_vec());
                    }
                    sub += 4 + length;
                }
            }
            at += 4 + length;
        }
        let mut body = request[..68].to_vec();
        body.extend(item(0x10, b"1.2.840.10008.3.1.1.1"));
        let mut context = vec![1, 0, 0, 0];
        context.extend(item(0x40, b"1.2.840.10008.1.2"));
        body.extend(item(0x21, &context));
        let mut user = item(0x51, &16384u32.to_be_bytes());
        if let Some((scu, scp)) = answer {
            let mut role = (COMMITMENT.len() as u16).to_be_bytes().to_vec();
            role.extend(COMMITMENT.as_bytes());
            role.extend([scu, scp]);
            user.extend(item(0x54, &role));
        }
        body.extend(item(0x50, &user));
        let mut pdu = vec![2, 0];
        pdu.extend((body.len() as u32).to_be_bytes());
        pdu.extend(body);
        let request_came = {
            let mut writer = stream.try_clone().unwrap();
            writer.write_all(&pdu).unwrap();
            let mut read = || -> Option<u8> {
                let mut head = [0; 6];
                stream.read_exact(&mut head).ok()?;
                let mut body = vec![0; u32::from_be_bytes(head[2..].try_into().unwrap()) as usize];
                stream.read_exact(&mut body).ok()?;
                Some(head[0])
            };
            let came = read() == Some(4);
            if came {
                let mut command = Vec::new();
                rsp(0x0100, 1, 0, Some(COMMITMENT), Some(COMMITMENT_INSTANCE))
                    .write_dataset_with_ts(&mut command, implicit())
                    .unwrap();
                let mut pdu = vec![4, 0];
                pdu.extend((command.len() as u32 + 6).to_be_bytes());
                pdu.extend((command.len() as u32 + 2).to_be_bytes());
                pdu.extend([1, 3]);
                pdu.extend(command);
                writer.write_all(&pdu).unwrap();
                if read() == Some(5) {
                    writer.write_all(&[6, 0, 0, 0, 0, 4, 0, 0, 0, 0]).unwrap();
                }
            }
            came
        };
        (roles, request_came)
    });
    (handle, address)
}

#[test]
fn an_event_report_proposes_the_scp_role_and_minds_the_answer() {
    let mut proposed = (COMMITMENT.len() as u16).to_be_bytes().to_vec();
    proposed.extend(COMMITMENT.as_bytes());
    proposed.extend([0, 1]);
    for (answer, sent, logged) in [
        (Some((0, 1)), true, false),
        (None, true, true),
        (Some((0, 0)), false, false),
        (Some((1, 0)), false, false),
    ] {
        let (peer, address) = role_peer(answer);
        let log = Lines::default();
        let result = normalized_scu(
            &address,
            &commitment(NormalizedCommand::EventReport, 1),
            NormalizedScuOptions {
                on_log: Some(Box::new(log.clone())),
                ..mock_options()
            },
        );
        let (roles, came) = peer.join().unwrap();
        assert_eq!(roles, std::slice::from_ref(&proposed), "{answer:?}");
        assert_eq!(came, sent, "{answer:?}");
        assert_eq!(log.has("did not answer the proposed SCP role"), logged);
        match result {
            Ok(response) => assert!(sent && response.status == 0),
            Err(error) => {
                assert!(!sent, "{error}");
                assert!(
                    error.to_string().contains("refused the SCP role"),
                    "{error}"
                );
            }
        }
    }
}

#[test]
fn the_type_of_an_action_or_event_is_in_the_json() {
    let empty = InMemDicomObject::new_empty();
    let ended = super::FindRequestEnded::default();
    for (command, camel, snake) in [
        (NormalizedCommand::Action, "actionTypeId", "action_type_id"),
        (
            NormalizedCommand::EventReport,
            "eventTypeId",
            "event_type_id",
        ),
    ] {
        let request = NormalizedRequest {
            command,
            sop_class_uid: COMMITMENT,
            type_id: Some(2),
            sop_instance_uid: COMMITMENT_INSTANCE,
            sop_instance_uid_generated: false,
            calling_ae_title: "A",
            called_ae_title: "B",
            peer: "127.0.0.1:1",
            dataset: &empty,
            ended: &ended,
        };
        for (naming, key) in [
            (FindJsonNaming::CamelCase, camel),
            (FindJsonNaming::SnakeCase, snake),
        ] {
            let json: serde_json::Value =
                serde_json::from_str(&normalized_request_json(&request, naming).unwrap()).unwrap();
            assert_eq!(json["command"], command.name());
            assert_eq!(json[key], 2);
            assert_eq!(json.as_object().unwrap().len(), 8, "{json}");
            let parsed = normalized_scu_request_from_json(&format!(
                r#"{{"command":"{}","sopClassUid":"1.2","{key}":2}}"#,
                command.name()
            ))
            .unwrap();
            assert_eq!((parsed.command, parsed.type_id), (command, Some(2)));
        }
    }
    for bad in [
        r#"{"command":"N-ACTION","sopClassUid":"1.2"}"#,
        r#"{"command":"N-ACTION","sopClassUid":"1.2","actionTypeId":null}"#,
        r#"{"command":"N-ACTION","sopClassUid":"1.2","actionTypeId":"1"}"#,
        r#"{"command":"N-ACTION","sopClassUid":"1.2","actionTypeId":65536}"#,
        r#"{"command":"N-ACTION","sopClassUid":"1.2","eventTypeId":1}"#,
        r#"{"command":"N-EVENT-REPORT","sopClassUid":"1.2"}"#,
        r#"{"command":"N-SET","sopClassUid":"1.2","actionTypeId":1}"#,
    ] {
        let error = normalized_scu_request_from_json(bad).unwrap_err();
        assert!(error.contains("TypeId"), "{bad}: {error}");
    }
}
