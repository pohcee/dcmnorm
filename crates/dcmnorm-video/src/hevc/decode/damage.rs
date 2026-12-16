//! What is wrong with a picture.

/// Why a reference picture can't be trusted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Flaw {
    /// It isn't in the stream. Something grey stands in for it.
    Missing,
    /// The frame it shows as, if it does.
    Damaged(Option<u32>),
}

/// Why a picture can't be trusted.
#[derive(Debug, Clone, Default)]
pub(crate) struct Damage {
    reason: Option<String>,
    /// The reason is in its own data.
    own: bool,
}

impl Damage {
    /// Its own data is damaged.
    pub(crate) fn note(&mut self, reason: impl FnOnce() -> String) {
        if !self.own {
            self.reason = Some(reason());
            self.own = true;
        }
    }

    /// It is predicted from a picture with a flaw.
    pub(crate) fn inherit(&mut self, flaw: Flaw) {
        self.reason.get_or_insert_with(|| match flaw {
            Flaw::Missing => "a picture it is predicted from is missing from the stream".into(),
            Flaw::Damaged(Some(n)) => format!("it is predicted from frame {n}, which is damaged"),
            Flaw::Damaged(None) => "it is predicted from a damaged picture that isn't shown".into(),
        });
    }

    pub(crate) fn is_some(&self) -> bool {
        self.reason.is_some()
    }

    pub(crate) fn into_reason(self) -> Option<String> {
        self.reason
    }
}
