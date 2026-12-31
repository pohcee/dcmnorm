//! The commands that the client and the server really send, read off the wire by a proxy between them: each starts with
//! its Command Group Length (0000,0000), and a peer that leaves it out is still understood.

use std::collections::{BTreeSet, HashMap};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_dimse::pdu::{PDataValue, PDataValueType, Pdu};
use dcmnorm_dimse::Incoming;
use dcmnorm_object::InMemDicomObject;

use super::dimse::implicit_vr_le;
use super::{
    echo_scu, find_scu, find_scu_dataset, move_scu, normalized_scu, start_scp, store_scu,
    EchoScuOptions, FindInformationModel, FindOutcome, FindRequest, FindScuOptions, MoveScuOptions,
    NormalizedCommand, NormalizedOutcome, NormalizedRequest, NormalizedScuOptions,
    NormalizedScuRequest, ScpHandlers, ScpOptions, StoreScuOptions,
};

const MPPS: &str = "1.2.840.10008.3.1.2.3.3";

struct Handlers;

impl ScpHandlers for Handlers {
    fn on_find(
        &self,
        _filter: &HashMap<String, String>,
    ) -> Result<Vec<HashMap<String, String>>, String> {
        let study = ("StudyInstanceUID".to_owned(), "1.2.3".to_owned());
        Ok(vec![HashMap::from([study])])
    }

    fn on_find_dataset(&self, request: &FindRequest<'_>) -> Result<FindOutcome, String> {
        Ok(FindOutcome::matches(vec![request.identifier.clone()]))
    }

    fn on_normalized(&self, request: &NormalizedRequest<'_>) -> Result<NormalizedOutcome, String> {
        match request.command {
            // An Error Comment of an odd length, which is padded.
            NormalizedCommand::Set => Ok(NormalizedOutcome::failed(0x0112, "not there")),
            _ => Ok(NormalizedOutcome::success()),
        }
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(true)
    }

    fn on_association_complete(&self, _stored: &HashMap<String, Vec<String>>) {}
}

type Commands = Arc<Mutex<Vec<Vec<u8>>>>;

/// Passes PDUs on and keeps the bytes of each command; with `strip` it takes the Command Group Length out.
fn relay(mut from: TcpStream, mut to: TcpStream, strip: bool, commands: Commands) {
    let mut header = [0u8; 6];
    while from.read_exact(&mut header).is_ok() {
        let length = u32::from_be_bytes(header[2..6].try_into().unwrap()) as usize;
        let mut body = vec![0u8; length];
        from.read_exact(&mut body).unwrap();
        if header[0] == 4 {
            let mut passed = Vec::new();
            let mut rest = &body[..];
            while !rest.is_empty() {
                let length = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
                let (value, after) = rest[4..].split_at(length);
                rest = after;
                let (head, mut data) = value.split_at(2);
                if head[1] & 1 == 1 {
                    assert_eq!(head[1] & 2, 2, "a command in one piece");
                    commands.lock().unwrap().push(data.to_vec());
                    if strip && data.starts_with(&[0, 0, 0, 0]) {
                        data = &data[12..];
                    }
                }
                passed.extend((data.len() as u32 + 2).to_be_bytes());
                passed.extend(head);
                passed.extend(data);
            }
            body = passed;
            header[2..6].copy_from_slice(&(body.len() as u32).to_be_bytes());
        }
        if to.write_all(&[&header[..], &body].concat()).is_err() {
            break;
        }
    }
    let _ = to.shutdown(Shutdown::Write);
}

/// The address of a proxy in front of the server on `port`, and the commands that go through it.
fn proxy(port: u16, strip: bool) -> (String, Commands) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let commands = Commands::default();
    let kept = commands.clone();
    std::thread::spawn(move || {
        for client in listener.incoming() {
            let client = client.unwrap();
            let server = TcpStream::connect(("127.0.0.1", port)).unwrap();
            for (from, to) in [(&client, &server), (&server, &client)] {
                let (from, to) = (from.try_clone().unwrap(), to.try_clone().unwrap());
                let commands = commands.clone();
                std::thread::spawn(move || relay(from, to, strip, commands));
            }
        }
    });
    (address, kept)
}

/// Every operation that this crate has a client for, through its public functions.
fn run_every_client(destination: &str) {
    let calling_ae_title = "WIRE-SCU".to_owned();
    let status = echo_scu(
        destination,
        EchoScuOptions {
            calling_ae_title: calling_ae_title.clone(),
            called_ae_title: None,
            timeout: Some(Duration::from_secs(10)),
            on_log: None,
            cancel: None,
        },
    );
    assert_eq!(status.unwrap(), 0);

    let files = ["sr.dcm", "ct.dcm"].map(|name| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test/files")
            .join(name)
    });
    let stored = store_scu(
        destination,
        &files,
        StoreScuOptions {
            calling_ae_title: calling_ae_title.clone(),
            called_ae_title: None,
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: Some(Duration::from_secs(10)),
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert!(stored.len() == 2 && stored.iter().all(|result| result.status == 0));

    let query = HashMap::from([("PatientID".to_owned(), "P1".to_owned())]);
    let found = find_scu(destination, &query, FindScuOptions::default()).unwrap();
    assert_eq!(found.len(), 1);
    let mut worklist = InMemDicomObject::new_empty();
    worklist.put_str(tags::PATIENT_ID, VR::LO, "P1");
    let found = find_scu_dataset(
        destination,
        &worklist,
        FindInformationModel::ModalityWorklist,
        FindScuOptions::default(),
    );
    assert_eq!(found.unwrap().len(), 1);

    let moved = move_scu(
        destination,
        "ELSEWHERE",
        "1.2.3",
        MoveScuOptions {
            calling_ae_title,
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: Some(Duration::from_secs(10)),
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    );
    assert_eq!(moved.unwrap().status, 0);

    let commitment = uids::STORAGE_COMMITMENT_PUSH_MODEL;
    for (command, sop_class, type_id, status) in [
        (NormalizedCommand::Create, MPPS, None, 0),
        (NormalizedCommand::Set, MPPS, None, 0x0112),
        (NormalizedCommand::Action, commitment, Some(1), 0),
        (NormalizedCommand::EventReport, commitment, Some(1), 0),
    ] {
        let mut dataset = InMemDicomObject::new_empty();
        dataset.put_str(tags::PATIENT_ID, VR::LO, "P1");
        let answer = normalized_scu(
            destination,
            &NormalizedScuRequest {
                command,
                sop_class_uid: sop_class.to_owned(),
                sop_instance_uid: Some("1.2.3.4".to_owned()),
                type_id,
                dataset: Some(dataset),
            },
            NormalizedScuOptions::default(),
        )
        .unwrap();
        assert_eq!(answer.status, status, "{}", command.name());
        if status != 0 {
            assert_eq!(answer.error_comment.as_deref(), Some("not there"));
        }
    }
}

/// The operations that this crate has no client for, which the server answers all the same.
fn run_n_get_and_n_delete(destination: &str) {
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .with_presentation_context(MPPS, vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .establish_with(destination)
        .unwrap();
    let context = association.presentation_contexts()[0].id;
    for field in [0x0110u16, 0x0150] {
        let command = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::REQUESTED_SOP_CLASS_UID,
                VR::UI,
                PrimitiveValue::from(MPPS),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, PrimitiveValue::from(field)),
            DataElement::new(tags::MESSAGE_ID, VR::US, PrimitiveValue::from(1u16)),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                PrimitiveValue::from(0x0101u16),
            ),
            DataElement::new(
                tags::REQUESTED_SOP_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from("1.2.3.4"),
            ),
        ]);
        let mut data = Vec::new();
        command
            .write_dataset_with_ts(&mut data, implicit_vr_le())
            .unwrap();
        association
            .send(&Pdu::PData {
                data: vec![PDataValue {
                    presentation_context_id: context,
                    value_type: PDataValueType::Command,
                    is_last: true,
                    data,
                }],
            })
            .unwrap();
        assert!(matches!(
            association.receive_command().unwrap(),
            Incoming::Command { .. }
        ));
    }
    association.release().unwrap();
}

#[test]
fn every_command_starts_with_its_group_length_and_is_read_without_it() {
    for strip in [false, true] {
        let cache = std::env::temp_dir().join(format!(
            "dcmnorm-command-set-{}-{strip}",
            std::process::id()
        ));
        std::fs::create_dir_all(&cache).unwrap();
        let scp = start_scp(
            0,
            cache.clone(),
            Arc::new(Handlers),
            ScpOptions {
                dataset_find_sop_classes: vec![FindInformationModel::ModalityWorklist
                    .sop_class_uid()
                    .to_owned()],
                normalized_sop_classes: vec![
                    MPPS.to_owned(),
                    uids::STORAGE_COMMITMENT_PUSH_MODEL.to_owned(),
                ],
                ..Default::default()
            },
        )
        .unwrap();
        let (destination, commands) = proxy(scp.local_port(), strip);
        // With `strip`, both sides hear a peer that doesn't send the length, as versions up to 0.60.0 didn't.
        run_every_client(&destination);
        run_n_get_and_n_delete(&destination);

        let mut fields = BTreeSet::new();
        for bytes in commands.lock().unwrap().iter() {
            let command =
                InMemDicomObject::read_dataset_with_ts(bytes.as_slice(), implicit_vr_le()).unwrap();
            let field = command.element(tags::COMMAND_FIELD).unwrap();
            let field = field.to_int::<u16>().unwrap();
            fields.insert(field);
            // (0000,0000), 4 bytes long.
            assert_eq!(bytes[..8], [0, 0, 0, 0, 4, 0, 0, 0], "0x{field:04X}");
            let length = u32::from_le_bytes(bytes[8..12].try_into().unwrap());
            assert_eq!(length as usize, bytes.len() - 12, "0x{field:04X}");
        }
        let requests = [
            0x0001u16, 0x0020, 0x0021, 0x0030, 0x0100, 0x0110, 0x0120, 0x0130, 0x0140, 0x0150,
        ];
        let expected: BTreeSet<u16> = requests
            .iter()
            .flat_map(|field| [*field, field | 0x8000])
            .collect();
        assert_eq!(fields, expected);
        scp.stop();
        std::fs::remove_dir_all(&cache).ok();
    }
}
