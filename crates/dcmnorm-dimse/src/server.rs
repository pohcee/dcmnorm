//! The DICOM Upper Layer association from the accepting (SCP) side: [`ServerAssociationOptions`]
//! (builder) and [`ServerAssociation`] (the established connection).
//!
//! `dcmnorm`'s SCP always runs `.promiscuous(true)` (accept any abstract syntax) with no
//! transfer-syntax allow-list and no AE-title access control configured (confirmed by grep of
//! `scp.rs`) - so unlike `dicom-ul`'s server, which supports configuring all of those, this only
//! implements the promiscuous/unrestricted path. Narrower to `dcmnorm`'s actual usage, per the
//! phased dicom-rs removal plan's "lean toward the functionality dcmnorm adds" scope.

use std::net::TcpStream;
use std::time::Duration;

use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;
use dcmnorm_transcode::TransferSyntaxRegistry;

use crate::conn;
use crate::error::{Error, Result};
use crate::pdu::{
    AbortRQSource, AssociationAC, AssociationRJ, AssociationRJResult, ExtendedNegotiation, Pdu,
    PresentationContextNegotiated, PresentationContextResult, PresentationContextResultReason,
    RoleSelection, UserVariableItem, DEFAULT_IO_TIMEOUT, DEFAULT_MAX_PDU, MAX_PDU_LENGTH_CEILING,
};

const APPLICATION_CONTEXT_NAME: &str = "1.2.840.10008.3.1.1.1";
const PROTOCOL_VERSION: u16 = 1;
const IMPLICIT_VR_LE: &str = "1.2.840.10008.1.2";

/// Builder for a server (SCP-side) association, negotiated over an already-accepted
/// [`TcpStream`].
#[derive(Debug, Clone)]
pub struct ServerAssociationOptions {
    ae_title: String,
    max_pdu_length: u32,
    read_timeout: Option<Duration>,
    write_timeout: Option<Duration>,
    /// Allow-listed abstract syntaxes. Empty + `promiscuous(true)` (production `scp.rs`'s
    /// mode) accepts any proposed abstract syntax. Non-empty (the test harness's mode, via
    /// `with_abstract_syntax`) restricts to exactly this set, regardless of `promiscuous`.
    abstract_syntax_uids: std::collections::HashSet<String>,
    /// Abstract syntaxes always refused (`abstract-syntax-not-supported`), checked before the
    /// allow-list and `promiscuous`: lets a promiscuous acceptor still turn down a service it
    /// can't provide, so the requestor knows before it sends anything.
    refused_abstract_syntax_uids: std::collections::HashSet<String>,
    /// SOP classes whose proposed SCP/SCU roles are accepted, whichever they are. For any other
    /// the proposal is left unanswered, which keeps the default roles (PS3.7 D.3.3.4).
    role_selection_uids: std::collections::HashSet<String>,
    /// What this side does of each SOP class's extended negotiation, a byte (0 or 1) for each option.
    extended_negotiation: std::collections::HashMap<String, Vec<u8>>,
    promiscuous: bool,
    /// Allow-listed transfer syntaxes. Empty (production `scp.rs`'s mode - never configured)
    /// accepts the first transfer syntax per context the registry supports. Non-empty (the
    /// test harness's mode, via `with_transfer_syntax`) additionally requires membership here.
    transfer_syntax_uids: std::collections::HashSet<String>,
}

impl Default for ServerAssociationOptions {
    fn default() -> Self {
        ServerAssociationOptions {
            ae_title: "ANY-SCP".to_owned(),
            max_pdu_length: DEFAULT_MAX_PDU,
            read_timeout: Some(DEFAULT_IO_TIMEOUT),
            write_timeout: Some(DEFAULT_IO_TIMEOUT),
            abstract_syntax_uids: std::collections::HashSet::new(),
            refused_abstract_syntax_uids: std::collections::HashSet::new(),
            role_selection_uids: std::collections::HashSet::new(),
            extended_negotiation: std::collections::HashMap::new(),
            promiscuous: false,
            transfer_syntax_uids: std::collections::HashSet::new(),
        }
    }
}

impl ServerAssociationOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn ae_title(mut self, title: impl Into<String>) -> Self {
        self.ae_title = title.into();
        self
    }

    /// Restrict accepted associations to proposals whose abstract syntax is in this
    /// allow-list (repeatable). Overrides `promiscuous` for whichever context IDs it applies
    /// to - matches `dicom-ul`'s own precedence (an explicit allow-list is always checked
    /// first; `promiscuous` only matters when the allow-list is empty).
    pub fn with_abstract_syntax(mut self, abstract_syntax_uid: impl Into<String>) -> Self {
        self.abstract_syntax_uids.insert(abstract_syntax_uid.into());
        self
    }

    /// Refuse proposals of this abstract syntax (repeatable), whatever the allow-list and
    /// `promiscuous` say.
    pub fn refuse_abstract_syntax(mut self, abstract_syntax_uid: impl Into<String>) -> Self {
        self.refused_abstract_syntax_uids
            .insert(abstract_syntax_uid.into());
        self
    }

    /// Accept the SCP/SCU roles a requestor proposes for this SOP class (repeatable), whichever
    /// they are: this side can act as either.
    pub fn accept_role_selection(mut self, sop_class_uid: impl Into<String>) -> Self {
        self.role_selection_uids.insert(sop_class_uid.into());
        self
    }

    /// The options of this SOP class's extended negotiation that this side does, a byte of 1 or 0 for
    /// each: a requestor gets a 1 for the ones it proposes that are 1 here, and a 0 for its others. For
    /// a SOP class without this a proposal is left unanswered, which means none of them.
    pub fn accept_extended_negotiation(
        mut self,
        sop_class_uid: impl Into<String>,
        application_info: impl Into<Vec<u8>>,
    ) -> Self {
        self.extended_negotiation
            .insert(sop_class_uid.into(), application_info.into());
        self
    }

    /// Restrict accepted transfer syntaxes to this allow-list (repeatable), in addition to
    /// requiring registry support. Empty (the default) accepts any registry-supported transfer
    /// syntax the peer proposes.
    pub fn with_transfer_syntax(mut self, transfer_syntax_uid: impl Into<String>) -> Self {
        self.transfer_syntax_uids.insert(transfer_syntax_uid.into());
        self
    }

    /// When no abstract-syntax allow-list is configured, accept any proposed abstract syntax
    /// (still negotiates transfer syntax per context against the registry - see `choose_ts`'s
    /// call site below). `dcmnorm`'s production SCP (`scp.rs`) always sets this; the test
    /// harness instead uses `with_abstract_syntax` to constrain the mock SCP to exactly what
    /// each test expects the SCU to propose.
    pub fn promiscuous(mut self, value: bool) -> Self {
        self.promiscuous = value;
        self
    }

    /// Clamped to [`MAX_PDU_LENGTH_CEILING`] regardless of what's requested - see that
    /// constant's doc comment for why.
    pub fn max_pdu_length(mut self, len: u32) -> Self {
        self.max_pdu_length = len.min(MAX_PDU_LENGTH_CEILING);
        self
    }

    pub fn read_timeout(mut self, timeout: Duration) -> Self {
        self.read_timeout = Some(timeout);
        self
    }

    pub fn write_timeout(mut self, timeout: Duration) -> Self {
        self.write_timeout = Some(timeout);
        self
    }

    /// Negotiate an association over an already-accepted TCP connection.
    pub fn establish(self, stream: TcpStream) -> Result<ServerAssociation<TcpStream>> {
        let _ = stream.set_nodelay(true);
        stream
            .set_read_timeout(self.read_timeout)
            .map_err(Error::Io)?;
        stream
            .set_write_timeout(self.write_timeout)
            .map_err(Error::Io)?;
        self.establish_over(stream)
    }

    fn establish_over(self, mut stream: TcpStream) -> Result<ServerAssociation<TcpStream>> {
        // The requestor's Maximum-length-received isn't known yet at this point, so the first
        // read (the A-ASSOCIATE-RQ itself) is bounded by our own advertised ceiling - matches
        // `dicom-ul`'s own behavior (see `ScpOptions::max_pdu_length`'s doc comment in
        // `scp.rs`: this can't be chosen per-requestor, so it must be generous up front).
        let rq = conn::receive_pdu(&mut stream, self.max_pdu_length)?;

        let rq = match rq {
            Pdu::AssociationRQ(rq) => rq,
            other => {
                let _ = conn::send_pdu(
                    &mut stream,
                    &Pdu::AbortRQ {
                        source: AbortRQSource::UNEXPECTED_PDU,
                    },
                );
                return Err(Error::UnexpectedPdu(Box::new(other)));
            }
        };

        if rq.protocol_version != PROTOCOL_VERSION {
            let rj = AssociationRJ {
                result: AssociationRJResult::Permanent,
                source: 1, // service-user
                reason: 1, // no-reason-given
            };
            let _ = conn::send_pdu(&mut stream, &Pdu::AssociationRJ(rj.clone()));
            return Err(Error::RefusedRequest {
                rj,
                calling_ae_title: rq.calling_ae_title.clone(),
                called_ae_title: rq.called_ae_title.clone(),
            });
        }
        if rq.application_context_name != APPLICATION_CONTEXT_NAME {
            let rj = AssociationRJ {
                result: AssociationRJResult::Permanent,
                source: 1, // service-user
                reason: 2, // application-context-name-not-supported
            };
            let _ = conn::send_pdu(&mut stream, &Pdu::AssociationRJ(rj.clone()));
            return Err(Error::RefusedRequest {
                rj,
                calling_ae_title: rq.calling_ae_title.clone(),
                called_ae_title: rq.called_ae_title.clone(),
            });
        }

        let requestor_max_pdu_length = rq
            .user_variables
            .iter()
            .find_map(|v| match v {
                UserVariableItem::MaxLength(len) => Some(*len),
                _ => None,
            })
            .unwrap_or(DEFAULT_MAX_PDU);
        let requestor_max_pdu_length = if requestor_max_pdu_length == 0 {
            u32::MAX
        } else {
            requestor_max_pdu_length
        };

        // Promiscuous: accept every proposed abstract syntax; per context, accept the first
        // proposed transfer syntax this build's registry can actually decode/write - same
        // policy as `dicom_ul::association::server::choose_supported` (no transfer-syntax
        // allow-list configured, so `dcmnorm`'s SCP always took this branch already).
        let presentation_contexts: Vec<PresentationContextNegotiated> = rq
            .presentation_contexts
            .iter()
            .map(|pc| {
                let refused = self
                    .refused_abstract_syntax_uids
                    .contains(pc.abstract_syntax.trim_end_matches(['\0', ' ']));
                let abstract_syntax_ok = !refused
                    && (self.abstract_syntax_uids.is_empty()
                        || self.abstract_syntax_uids.contains(&pc.abstract_syntax)
                        || self
                            .abstract_syntax_uids
                            .contains(pc.abstract_syntax.trim_end_matches(['\0', ' '])));
                if refused || (!abstract_syntax_ok && !self.promiscuous) {
                    return PresentationContextNegotiated {
                        id: pc.id,
                        reason: PresentationContextResultReason::AbstractSyntaxNotSupported,
                        transfer_syntax: IMPLICIT_VR_LE.to_owned(),
                        abstract_syntax: pc.abstract_syntax.clone(),
                    };
                }

                let chosen = pc
                    .transfer_syntaxes
                    .iter()
                    .find(|ts| {
                        let trimmed = ts.trim_end_matches(['\0', ' ']);
                        (self.transfer_syntax_uids.is_empty()
                            || self.transfer_syntax_uids.contains(trimmed))
                            && TransferSyntaxRegistry
                                .get(trimmed)
                                .is_some_and(|ts| !ts.is_unsupported())
                    })
                    .cloned();
                match chosen {
                    Some(ts) => PresentationContextNegotiated {
                        id: pc.id,
                        reason: PresentationContextResultReason::Acceptance,
                        transfer_syntax: ts,
                        abstract_syntax: pc.abstract_syntax.clone(),
                    },
                    None => PresentationContextNegotiated {
                        id: pc.id,
                        reason: PresentationContextResultReason::TransferSyntaxesNotSupported,
                        transfer_syntax: IMPLICIT_VR_LE.to_owned(),
                        abstract_syntax: pc.abstract_syntax.clone(),
                    },
                }
            })
            .collect();

        // Accepted as proposed, for the listed SOP classes that have an accepted context; one answer
        // for each class, whatever the requestor repeated.
        let mut role_selections: Vec<RoleSelection> = Vec::new();
        for item in &rq.user_variables {
            let UserVariableItem::RoleSelection(role) = item else {
                continue;
            };
            let accepted = self.role_selection_uids.contains(&role.sop_class_uid)
                && presentation_contexts.iter().any(|pc| {
                    pc.reason == PresentationContextResultReason::Acceptance
                        && pc.abstract_syntax.trim_end_matches(['\0', ' ']) == role.sop_class_uid
                });
            let answered = role_selections
                .iter()
                .any(|answer| answer.sop_class_uid == role.sop_class_uid);
            if accepted && !answered {
                role_selections.push(role.clone());
            }
        }

        let mut extended_negotiations: Vec<ExtendedNegotiation> = Vec::new();
        for item in &rq.user_variables {
            let UserVariableItem::ExtendedNegotiation(proposal) = item else {
                continue;
            };
            let Some(supported) = self.extended_negotiation.get(&proposal.sop_class_uid) else {
                continue;
            };
            let accepted = presentation_contexts.iter().any(|pc| {
                pc.reason == PresentationContextResultReason::Acceptance
                    && pc.abstract_syntax.trim_end_matches(['\0', ' ']) == proposal.sop_class_uid
            });
            let answered = extended_negotiations
                .iter()
                .any(|answer| answer.sop_class_uid == proposal.sop_class_uid);
            if accepted && !answered {
                // As many bytes as were proposed: an old requestor may know only the first (PS3.4 C.5.1.1).
                extended_negotiations.push(ExtendedNegotiation {
                    sop_class_uid: proposal.sop_class_uid.clone(),
                    application_info: proposal
                        .application_info
                        .iter()
                        .enumerate()
                        .map(|(index, proposed)| {
                            u8::from(*proposed == 1 && supported.get(index) == Some(&1))
                        })
                        .collect(),
                });
            }
        }

        let ac = Pdu::AssociationAC(AssociationAC {
            protocol_version: PROTOCOL_VERSION,
            calling_ae_title: rq.calling_ae_title.clone(),
            called_ae_title: rq.called_ae_title.clone(),
            application_context_name: APPLICATION_CONTEXT_NAME.to_owned(),
            presentation_contexts: presentation_contexts
                .iter()
                .map(|pc| PresentationContextResult {
                    id: pc.id,
                    reason: pc.reason,
                    transfer_syntax: pc.transfer_syntax.clone(),
                })
                .collect(),
            user_variables: [
                UserVariableItem::MaxLength(self.max_pdu_length),
                UserVariableItem::ImplementationClassUID(
                    crate::IMPLEMENTATION_CLASS_UID.to_owned(),
                ),
            ]
            .into_iter()
            .chain(
                role_selections
                    .iter()
                    .cloned()
                    .map(UserVariableItem::RoleSelection),
            )
            .chain(
                extended_negotiations
                    .iter()
                    .cloned()
                    .map(UserVariableItem::ExtendedNegotiation),
            )
            .chain([UserVariableItem::ImplementationVersionName(
                crate::IMPLEMENTATION_VERSION_NAME.to_owned(),
            )])
            .collect(),
        });
        conn::send_pdu(&mut stream, &ac)?;

        Ok(ServerAssociation {
            stream,
            receiver: crate::message::Receiver::default(),
            requestor_max_pdu_length,
            acceptor_max_pdu_length: self.max_pdu_length,
            presentation_contexts,
            role_selections,
            extended_negotiations,
            peer_ae_title: rq.calling_ae_title,
            called_ae_title: rq.called_ae_title,
        })
    }
}

/// An established association from the accepting side.
#[derive(Debug)]
pub struct ServerAssociation<S> {
    stream: S,
    receiver: crate::message::Receiver,
    requestor_max_pdu_length: u32,
    acceptor_max_pdu_length: u32,
    /// Every negotiated context, accepted or not - unlike the client side, worth surfacing in
    /// full so a caller can log why a context wasn't usable (see this crate's module doc and
    /// `scp.rs`'s own comment about production incident 2026-07-28).
    presentation_contexts: Vec<PresentationContextNegotiated>,
    role_selections: Vec<RoleSelection>,
    extended_negotiations: Vec<ExtendedNegotiation>,
    peer_ae_title: String,
    called_ae_title: String,
}

impl<S: std::io::Read + std::io::Write> ServerAssociation<S> {
    pub fn presentation_contexts(&self) -> &[PresentationContextNegotiated] {
        &self.presentation_contexts
    }

    /// The role selections that were proposed and accepted (see
    /// [`ServerAssociationOptions::accept_role_selection`]).
    pub fn role_selections(&self) -> &[RoleSelection] {
        &self.role_selections
    }

    /// The answers given to the proposed extended negotiations (see
    /// [`ServerAssociationOptions::accept_extended_negotiation`]).
    pub fn extended_negotiations(&self) -> &[ExtendedNegotiation] {
        &self.extended_negotiations
    }

    pub fn peer_ae_title(&self) -> &str {
        &self.peer_ae_title
    }

    /// The AE title that the requestor called, which this side accepts whatever its own is.
    pub fn called_ae_title(&self) -> &str {
        &self.called_ae_title
    }

    pub fn send(&mut self, pdu: &Pdu) -> Result<()> {
        conn::send_pdu(&mut self.stream, pdu)
    }

    /// The next PDU (P-DATA fragments left over from an earlier message come first). Prefer
    /// [`Self::receive_command`]/[`Self::receive_data_set`] for DIMSE messages: a PDU may hold several messages' PDVs.
    pub fn receive(&mut self) -> Result<Pdu> {
        self.receiver
            .receive_pdu(&mut self.stream, self.acceptor_max_pdu_length)
    }

    /// The next complete DIMSE command, or the non-P-DATA PDU (release, abort, ...) that arrived between messages.
    /// Retry after a read timeout: partial PDUs and fragments are kept (see `message.rs`).
    pub fn receive_command(&mut self) -> Result<crate::Incoming> {
        self.receiver
            .receive_command(&mut self.stream, self.acceptor_max_pdu_length)
    }

    /// The complete data set following the command just received. Retry after a read timeout, as above.
    pub fn receive_data_set(&mut self) -> Result<Vec<u8>> {
        self.receiver
            .receive_data_set(&mut self.stream, self.acceptor_max_pdu_length)
    }

    /// Streams the data set following the command just received directly into `sink`, writing one
    /// PDV at a time without accumulating the entire dataset in memory. Rejects Data PDVs whose
    /// presentation context ID does not match `expected_pc_id`.
    ///
    /// Unlike [`Self::receive_data_set`], this method is **not** safely retryable after a read
    /// timeout or other I/O error because earlier PDVs have already been written to `sink`. On
    /// any error, discard `sink` and terminate the association.
    pub fn receive_data_set_to<W: std::io::Write>(
        &mut self,
        expected_pc_id: u8,
        sink: &mut W,
    ) -> Result<u64> {
        self.receiver.receive_data_set_to(
            &mut self.stream,
            self.acceptor_max_pdu_length,
            Some(expected_pc_id),
            sink,
        )
    }

    /// Returns a streaming [`std::io::Read`] over the data set following the command just received.
    /// Rejects Data PDVs whose presentation context ID does not match `expected_pc_id`.
    pub fn receive_data_set_reader(
        &mut self,
        expected_pc_id: u8,
    ) -> crate::message::PDataReader<'_, S> {
        self.receiver.data_set_reader(
            &mut self.stream,
            self.acceptor_max_pdu_length,
            Some(expected_pc_id),
        )
    }

    pub fn send_pdata(&mut self, presentation_context_id: u8) -> crate::pdata::PDataWriter<&mut S> {
        crate::pdata::PDataWriter::new(
            &mut self.stream,
            presentation_context_id,
            crate::pdu::PDataValueType::Data,
            self.requestor_max_pdu_length,
        )
    }

    /// The underlying stream, e.g. to switch a `TcpStream` to non-blocking for a moment and poll for a C-CANCEL-RQ
    /// (a read that fails with `WouldBlock` is resumable, see [`Self::receive_command`]).
    pub fn inner_stream(&mut self) -> &mut S {
        &mut self.stream
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_pdu_length_is_clamped_to_the_ceiling_regardless_of_request() {
        let opts = ServerAssociationOptions::new().max_pdu_length(u32::MAX);
        assert_eq!(opts.max_pdu_length, MAX_PDU_LENGTH_CEILING);
    }

    /// The requestor's proposal comes back for a listed SOP class with an accepted context, once;
    /// for the rest there is no answer, and so the default roles.
    #[test]
    fn a_role_selection_is_answered_only_for_a_listed_and_accepted_sop_class() {
        const LISTED: &str = "1.2.840.10008.1.20.1";
        const UNLISTED: &str = "1.2.840.10008.5.1.4.1.1.2";
        const REFUSED: &str = "1.2.840.10008.3.1.2.3.3";
        let role = |uid: &str, scu_role, scp_role| RoleSelection {
            sop_class_uid: uid.to_owned(),
            scu_role,
            scp_role,
        };
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut association = ServerAssociationOptions::new()
                .promiscuous(true)
                .refuse_abstract_syntax(REFUSED)
                .accept_role_selection(LISTED)
                .accept_role_selection(REFUSED)
                .establish(stream)
                .unwrap();
            let roles = association.role_selections().to_vec();
            assert_eq!(association.receive().unwrap(), Pdu::ReleaseRQ);
            association.send(&Pdu::ReleaseRP).unwrap();
            roles
        });
        let mut options = crate::ClientAssociationOptions::new();
        for uid in [LISTED, UNLISTED, REFUSED] {
            options = options
                .with_presentation_context(uid, vec![IMPLICIT_VR_LE.to_owned()])
                .with_role_selection(role(uid, false, true));
        }
        let client = options
            .with_role_selection(role(LISTED, true, true))
            .establish_with(&address)
            .unwrap();
        let expected = [role(LISTED, false, true)];
        assert_eq!(client.role_selections(), expected);
        client.release().unwrap();
        assert_eq!(server.join().unwrap(), expected);
    }

    #[test]
    fn an_extended_negotiation_is_answered_with_what_both_sides_have() {
        const FIND: &str = "1.2.840.10008.5.1.4.1.2.2.1";
        const UNLISTED: &str = "1.2.840.10008.5.1.4.1.2.1.1";
        let item = |uid: &str, info: &[u8]| ExtendedNegotiation {
            sop_class_uid: uid.to_owned(),
            application_info: info.to_vec(),
        };
        // Proposed, and what comes back when this side does the first, second and sixth.
        for (proposed, answer) in [
            (&[1u8, 0, 1, 0, 0, 1, 1][..], &[1u8, 0, 0, 0, 0, 1, 0][..]),
            (&[1], &[1]),
            (&[0, 1, 0, 0, 0, 0, 0, 1], &[0, 1, 0, 0, 0, 0, 0, 0]),
            (&[], &[]),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap().to_string();
            let server = std::thread::spawn(move || {
                let (stream, _) = listener.accept().unwrap();
                let mut association = ServerAssociationOptions::new()
                    .promiscuous(true)
                    .accept_extended_negotiation(FIND, [1, 1, 0, 0, 0, 1, 0])
                    .establish(stream)
                    .unwrap();
                let answered = association.extended_negotiations().to_vec();
                assert_eq!(association.receive().unwrap(), Pdu::ReleaseRQ);
                association.send(&Pdu::ReleaseRP).unwrap();
                answered
            });
            let client = crate::ClientAssociationOptions::new()
                .with_presentation_context(FIND, vec![IMPLICIT_VR_LE.to_owned()])
                .with_presentation_context(UNLISTED, vec![IMPLICIT_VR_LE.to_owned()])
                .with_extended_negotiation(item(FIND, proposed))
                .with_extended_negotiation(item(UNLISTED, proposed))
                .with_extended_negotiation(item(FIND, &[1, 1]))
                .establish_with(&address)
                .unwrap();
            let expected = [item(FIND, answer)];
            assert_eq!(client.extended_negotiations(), expected);
            client.release().unwrap();
            assert_eq!(server.join().unwrap(), expected);
        }
    }

    #[test]
    fn defaults_apply_a_read_and_write_timeout_rather_than_blocking_forever() {
        let opts = ServerAssociationOptions::new();
        assert_eq!(opts.read_timeout, Some(DEFAULT_IO_TIMEOUT));
        assert_eq!(opts.write_timeout, Some(DEFAULT_IO_TIMEOUT));
    }
}
