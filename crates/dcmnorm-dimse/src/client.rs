//! The DICOM Upper Layer association from the requesting (SCU) side: [`ClientAssociationOptions`]
//! (builder) and [`ClientAssociation`] (the established connection).

use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::conn;
use crate::error::{Error, Result};
use crate::pdu::{
    AbortRQSource, AssociationRQ, ExtendedNegotiation, Pdu, PresentationContextNegotiated,
    PresentationContextProposed, PresentationContextResultReason, RoleSelection, UserVariableItem,
    DEFAULT_IO_TIMEOUT, DEFAULT_MAX_PDU, MAX_PDU_LENGTH_CEILING,
};

const APPLICATION_CONTEXT_NAME: &str = "1.2.840.10008.3.1.1.1";
const PROTOCOL_VERSION: u16 = 1;
const IMPLEMENTATION_CLASS_UID: &str = crate::IMPLEMENTATION_CLASS_UID;
const IMPLEMENTATION_VERSION_NAME: &str = crate::IMPLEMENTATION_VERSION_NAME;

/// Builder for a client (SCU-side) association.
#[derive(Debug, Clone)]
pub struct ClientAssociationOptions {
    calling_ae_title: String,
    called_ae_title: Option<String>,
    max_pdu_length: u32,
    presentation_contexts: Vec<(String, Vec<String>)>,
    role_selections: Vec<RoleSelection>,
    extended_negotiations: Vec<ExtendedNegotiation>,
    read_timeout: Option<Duration>,
    write_timeout: Option<Duration>,
    connection_timeout: Option<Duration>,
}

impl Default for ClientAssociationOptions {
    fn default() -> Self {
        ClientAssociationOptions {
            calling_ae_title: "DCMNORM".to_owned(),
            called_ae_title: None,
            max_pdu_length: DEFAULT_MAX_PDU,
            presentation_contexts: Vec::new(),
            role_selections: Vec::new(),
            extended_negotiations: Vec::new(),
            read_timeout: Some(DEFAULT_IO_TIMEOUT),
            write_timeout: Some(DEFAULT_IO_TIMEOUT),
            connection_timeout: None,
        }
    }
}

impl ClientAssociationOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn calling_ae_title(mut self, title: impl Into<String>) -> Self {
        self.calling_ae_title = title.into();
        self
    }

    pub fn called_ae_title(mut self, title: impl Into<String>) -> Self {
        self.called_ae_title = Some(title.into());
        self
    }

    /// Clamped to [`MAX_PDU_LENGTH_CEILING`] regardless of what's requested - see that
    /// constant's doc comment for why.
    pub fn max_pdu_length(mut self, len: u32) -> Self {
        self.max_pdu_length = len.min(MAX_PDU_LENGTH_CEILING);
        self
    }

    pub fn with_presentation_context(
        mut self,
        abstract_syntax: impl Into<String>,
        transfer_syntaxes: impl Into<Vec<String>>,
    ) -> Self {
        self.presentation_contexts
            .push((abstract_syntax.into(), transfer_syntaxes.into()));
        self
    }

    /// Propose the roles this side takes for a SOP class (PS3.7 D.3.3.4), at most once for each.
    /// Without one it is SCU only. See [`ClientAssociation::role_selections`] for the answer.
    pub fn with_role_selection(mut self, role: RoleSelection) -> Self {
        self.role_selections.push(role);
        self
    }

    /// Propose the options of a SOP class's extended negotiation (PS3.7 D.3.3.5), at most once for each
    /// SOP class. See [`ClientAssociation::extended_negotiations`] for the answer.
    pub fn with_extended_negotiation(mut self, proposal: ExtendedNegotiation) -> Self {
        self.extended_negotiations.push(proposal);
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

    pub fn connection_timeout(mut self, timeout: Duration) -> Self {
        self.connection_timeout = Some(timeout);
        self
    }

    /// Connect to `address` and negotiate an association.
    pub fn establish_with(self, address: &str) -> Result<ClientAssociation<TcpStream>> {
        let addrs: Vec<_> = address.to_socket_addrs().map_err(Error::Connect)?.collect();
        if addrs.is_empty() {
            return Err(Error::Connect(std::io::Error::new(
                std::io::ErrorKind::AddrNotAvailable,
                "no addresses resolved",
            )));
        }

        let stream = if let Some(timeout) = self.connection_timeout {
            let mut last_err = None;
            let mut connected = None;
            for addr in &addrs {
                match TcpStream::connect_timeout(addr, timeout) {
                    Ok(s) => {
                        connected = Some(s);
                        break;
                    }
                    Err(e) => last_err = Some(e),
                }
            }
            connected.ok_or_else(|| {
                Error::Connect(last_err.unwrap_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::TimedOut, "connection timed out")
                }))
            })?
        } else {
            TcpStream::connect(&addrs[..]).map_err(Error::Connect)?
        };

        let _ = stream.set_nodelay(true);
        stream
            .set_read_timeout(self.read_timeout)
            .map_err(Error::Io)?;
        stream
            .set_write_timeout(self.write_timeout)
            .map_err(Error::Io)?;

        self.establish_over(stream)
    }

    fn establish_over(self, mut stream: TcpStream) -> Result<ClientAssociation<TcpStream>> {
        if self.presentation_contexts.is_empty() {
            return Err(Error::MissingPresentationContexts);
        }

        let proposed: Vec<PresentationContextProposed> = self
            .presentation_contexts
            .iter()
            .enumerate()
            .map(
                |(i, (abstract_syntax, transfer_syntaxes))| PresentationContextProposed {
                    id: (2 * i + 1) as u8,
                    abstract_syntax: abstract_syntax.clone(),
                    transfer_syntaxes: transfer_syntaxes.clone(),
                },
            )
            .collect();

        let called_ae_title = self
            .called_ae_title
            .clone()
            .unwrap_or_else(|| "ANY-SCP".to_owned());

        let rq = Pdu::AssociationRQ(AssociationRQ {
            protocol_version: PROTOCOL_VERSION,
            calling_ae_title: self.calling_ae_title.clone(),
            called_ae_title: called_ae_title.clone(),
            application_context_name: APPLICATION_CONTEXT_NAME.to_owned(),
            presentation_contexts: proposed.clone(),
            user_variables: [
                UserVariableItem::MaxLength(self.max_pdu_length),
                UserVariableItem::ImplementationClassUID(IMPLEMENTATION_CLASS_UID.to_owned()),
            ]
            .into_iter()
            .chain(
                self.role_selections
                    .iter()
                    .cloned()
                    .map(UserVariableItem::RoleSelection),
            )
            .chain(
                self.extended_negotiations
                    .iter()
                    .cloned()
                    .map(UserVariableItem::ExtendedNegotiation),
            )
            .chain([UserVariableItem::ImplementationVersionName(
                IMPLEMENTATION_VERSION_NAME.to_owned(),
            )])
            .collect(),
        });

        conn::send_pdu(&mut stream, &rq)?;
        let resp = conn::receive_pdu(&mut stream, self.max_pdu_length);

        let resp = match resp {
            Ok(pdu) => pdu,
            Err(e) => {
                let _ = conn::send_pdu(
                    &mut stream,
                    &Pdu::AbortRQ {
                        source: AbortRQSource::SERVICE_USER,
                    },
                );
                return Err(e);
            }
        };

        match resp {
            Pdu::AssociationAC(ac) => {
                if ac.protocol_version != PROTOCOL_VERSION {
                    let _ = conn::send_pdu(
                        &mut stream,
                        &Pdu::AbortRQ {
                            source: AbortRQSource::SERVICE_USER,
                        },
                    );
                    return Err(Error::ProtocolVersionMismatch {
                        expected: PROTOCOL_VERSION,
                        got: ac.protocol_version,
                    });
                }

                let acceptor_max_pdu_length = ac
                    .user_variables
                    .iter()
                    .find_map(|v| match v {
                        UserVariableItem::MaxLength(len) => Some(*len),
                        _ => None,
                    })
                    .unwrap_or(DEFAULT_MAX_PDU);
                let acceptor_max_pdu_length = if acceptor_max_pdu_length == 0 {
                    u32::MAX
                } else {
                    acceptor_max_pdu_length
                };

                let role_selections = ac
                    .user_variables
                    .iter()
                    .filter_map(|v| match v {
                        UserVariableItem::RoleSelection(role) => Some(role.clone()),
                        _ => None,
                    })
                    .collect();

                let extended_negotiations = ac
                    .user_variables
                    .iter()
                    .filter_map(|v| match v {
                        UserVariableItem::ExtendedNegotiation(item) => Some(item.clone()),
                        _ => None,
                    })
                    .collect();

                // Only accepted contexts are exposed to the caller - a context this side
                // proposed but the acceptor rejected isn't usable for anything, so there's
                // nothing meaningful to do with it here (unlike the server side, where every
                // negotiated outcome, accepted or not, is worth surfacing for logging - see
                // `server.rs`).
                let presentation_contexts: Vec<PresentationContextNegotiated> = ac
                    .presentation_contexts
                    .into_iter()
                    .filter(|pc| pc.reason == PresentationContextResultReason::Acceptance)
                    .filter_map(|pc| {
                        let abstract_syntax = proposed
                            .iter()
                            .find(|p| p.id == pc.id)?
                            .abstract_syntax
                            .clone();
                        Some(PresentationContextNegotiated {
                            id: pc.id,
                            reason: pc.reason,
                            transfer_syntax: pc.transfer_syntax,
                            abstract_syntax,
                        })
                    })
                    .collect();

                if presentation_contexts.is_empty() {
                    let _ = conn::send_pdu(
                        &mut stream,
                        &Pdu::AbortRQ {
                            source: AbortRQSource::SERVICE_USER,
                        },
                    );
                    return Err(Error::NoAcceptedPresentationContexts);
                }

                Ok(ClientAssociation {
                    stream,
                    receiver: crate::message::Receiver::default(),
                    requestor_max_pdu_length: self.max_pdu_length,
                    acceptor_max_pdu_length,
                    presentation_contexts,
                    role_selections,
                    extended_negotiations,
                })
            }
            Pdu::AssociationRJ(rj) => Err(Error::Rejected(rj)),
            other => {
                let _ = conn::send_pdu(
                    &mut stream,
                    &Pdu::AbortRQ {
                        source: AbortRQSource::SERVICE_USER,
                    },
                );
                Err(Error::UnexpectedPdu(Box::new(other)))
            }
        }
    }
}

/// An established association from the requesting side.
#[derive(Debug)]
pub struct ClientAssociation<S> {
    stream: S,
    receiver: crate::message::Receiver,
    requestor_max_pdu_length: u32,
    acceptor_max_pdu_length: u32,
    presentation_contexts: Vec<PresentationContextNegotiated>,
    role_selections: Vec<RoleSelection>,
    extended_negotiations: Vec<ExtendedNegotiation>,
}

impl<S: std::io::Read + std::io::Write> ClientAssociation<S> {
    pub fn presentation_contexts(&self) -> &[PresentationContextNegotiated] {
        &self.presentation_contexts
    }

    /// The acceptor's answers to the proposed role selections. A SOP class that has none here keeps
    /// the default roles: this side SCU, the acceptor SCP.
    pub fn role_selections(&self) -> &[RoleSelection] {
        &self.role_selections
    }

    /// The acceptor's answers to the proposed extended negotiations. A SOP class that has none here,
    /// and a byte that is missing, means that the acceptor does none of it.
    pub fn extended_negotiations(&self) -> &[ExtendedNegotiation] {
        &self.extended_negotiations
    }

    pub fn acceptor_max_pdu_length(&self) -> u32 {
        self.acceptor_max_pdu_length
    }

    pub fn requestor_max_pdu_length(&self) -> u32 {
        self.requestor_max_pdu_length
    }

    pub fn send(&mut self, pdu: &Pdu) -> Result<()> {
        conn::send_pdu(&mut self.stream, pdu)
    }

    /// The next PDU (P-DATA fragments left over from an earlier message come first). Prefer
    /// [`Self::receive_command`]/[`Self::receive_data_set`] for DIMSE messages: a PDU may hold several messages' PDVs.
    pub fn receive(&mut self) -> Result<Pdu> {
        self.receiver
            .receive_pdu(&mut self.stream, self.requestor_max_pdu_length)
    }

    /// The next complete DIMSE command, or the non-P-DATA PDU (release, abort, ...) that arrived between messages.
    /// Retry after a read timeout: partial PDUs and fragments are kept (see `message.rs`).
    pub fn receive_command(&mut self) -> Result<crate::Incoming> {
        self.receiver
            .receive_command(&mut self.stream, self.requestor_max_pdu_length)
    }

    /// The complete data set following the command just received. Retry after a read timeout, as above.
    pub fn receive_data_set(&mut self) -> Result<Vec<u8>> {
        self.receiver
            .receive_data_set(&mut self.stream, self.requestor_max_pdu_length)
    }

    pub fn send_pdata(&mut self, presentation_context_id: u8) -> crate::pdata::PDataWriter<&mut S> {
        crate::pdata::PDataWriter::new(
            &mut self.stream,
            presentation_context_id,
            crate::pdu::PDataValueType::Data,
            self.acceptor_max_pdu_length,
        )
    }

    pub fn inner_stream(&mut self) -> &mut S {
        &mut self.stream
    }

    /// Gracefully release the association: A-RELEASE-RQ, wait for A-RELEASE-RP.
    pub fn release(mut self) -> Result<()> {
        self.send(&Pdu::ReleaseRQ)?;
        match self.receive()? {
            Pdu::ReleaseRP => Ok(()),
            other => Err(Error::UnexpectedPdu(Box::new(other))),
        }
    }

    /// Abruptly terminate the association: A-ABORT, no reply expected.
    pub fn abort(mut self) -> Result<()> {
        self.send(&Pdu::AbortRQ {
            source: AbortRQSource::SERVICE_USER,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_pdu_length_is_clamped_to_the_ceiling_regardless_of_request() {
        let opts = ClientAssociationOptions::new().max_pdu_length(u32::MAX);
        assert_eq!(opts.max_pdu_length, MAX_PDU_LENGTH_CEILING);
    }

    #[test]
    fn defaults_apply_a_read_and_write_timeout_rather_than_blocking_forever() {
        let opts = ClientAssociationOptions::new();
        assert_eq!(opts.read_timeout, Some(DEFAULT_IO_TIMEOUT));
        assert_eq!(opts.write_timeout, Some(DEFAULT_IO_TIMEOUT));
    }

    #[test]
    fn tcp_nodelay_is_enabled_on_established_associations() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server_thread = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut assoc = crate::server::ServerAssociationOptions::new()
                .promiscuous(true)
                .establish(stream)
                .unwrap();
            assert!(assoc.inner_stream().nodelay().unwrap());
            let pdu = assoc.receive().unwrap();
            assert_eq!(pdu, Pdu::ReleaseRQ);
            assoc.send(&Pdu::ReleaseRP).unwrap();
        });

        let mut client = ClientAssociationOptions::new()
            .with_presentation_context("1.2.840.10008.1.1", vec!["1.2.840.10008.1.2".to_owned()])
            .establish_with(&addr.to_string())
            .unwrap();
        assert!(client.inner_stream().nodelay().unwrap());
        client.release().unwrap();
        server_thread.join().unwrap();
    }
}
