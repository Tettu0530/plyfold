//! How a computer that adds another one, and the one that shows the code, make sure of each other before either hands
//! anything over. Six digits are too few to send in any form that could be tried out later, so both sides run SPAKE2: each
//! learns whether the other knows the code, and one attempt tells no more than that one guess. The address asked is part
//! of it, so an answer passed on from another computer does not fit.

use ring::hmac;
use spake2::{Ed25519Group, Identity, Password, Spake2};

/// A key both sides have only if they used the same code and address
pub(crate) struct Shared(hmac::Key);

impl Shared {
    fn new(state: Spake2<Ed25519Group>, theirs: &str) -> Option<Self> {
        Some(Self(hmac::Key::new(hmac::HMAC_SHA256, &state.finish(&unhex(theirs)?).ok()?)))
    }

    /// Shows that this side has the key. `what` says which side it is and what it vouches for
    fn proof(&self, what: &[&str]) -> String {
        crate::remote::hex(hmac::sign(&self.0, &message(what)).as_ref())
    }

    fn proves(&self, what: &[&str], proof: &str) -> bool {
        unhex(proof).is_some_and(|tag| hmac::verify(&self.0, &message(what), &tag).is_ok())
    }

    /// The asking side's proof, which also vouches for the way back it gives
    pub(crate) fn vouch(&self, address: &str, cookie: &str) -> String {
        self.proof(&["asks", address, cookie])
    }

    pub(crate) fn vouched(&self, address: &str, cookie: &str, proof: &str) -> bool {
        self.proves(&["asks", address, cookie], proof)
    }
}

/// The parts, told apart by their lengths
fn message(parts: &[&str]) -> Vec<u8> {
    parts.iter().flat_map(|p| [&(p.len() as u64).to_le_bytes()[..], p.as_bytes()].concat()).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    let digits = text.as_bytes();
    if !digits.len().is_multiple_of(2) || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    digits.chunks(2).map(|pair| u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()).collect()
}

fn sides(host: &str) -> (Identity, Identity) {
    (Identity::new(b"plyfold: adds a computer"), Identity::new(format!("plyfold: shows the code at {host}").as_bytes()))
}

/// The side that typed the code
pub(crate) struct Asking(Spake2<Ed25519Group>);

impl Asking {
    /// What to send first to the computer at `host`, as the Host header names it
    pub(crate) fn new(code: &str, host: &str) -> (Self, String) {
        let (asks, shows) = sides(host);
        let (state, message) = Spake2::<Ed25519Group>::start_a(&Password::new(code), &asks, &shows);
        (Self(state), crate::remote::hex(&message))
    }

    /// The key, once the other side has proved that it knows the code
    pub(crate) fn finish(self, message: &str, proof: &str) -> Option<Shared> {
        Shared::new(self.0, message).filter(|key| key.proves(&["shows"], proof))
    }
}

/// The side that shows the code: its answer to the first message, its proof, and the key the asking side has to prove
pub(crate) fn answer(code: &str, host: &str, theirs: &str) -> Option<(String, String, Shared)> {
    let (asks, shows) = sides(host);
    let (state, message) = Spake2::<Ed25519Group>::start_b(&Password::new(code), &asks, &shows);
    let key = Shared::new(state, theirs)?;
    Some((crate::remote::hex(&message), key.proof(&["shows"]), key))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "mac.tail1.ts.net";

    #[test]
    fn both_sides_prove_the_same_code() {
        let (asking, first) = Asking::new("123456", HOST);
        let (message, proof, theirs) = answer("123456", HOST, &first).unwrap();
        let ours = asking.finish(&message, &proof).unwrap();
        let vouched = ours.vouch("https://pc.tail1.ts.net", "cookie");
        assert!(theirs.vouched("https://pc.tail1.ts.net", "cookie", &vouched));
        // For this way back only
        assert!(!theirs.vouched("https://pc.tail1.ts.net", "another", &vouched));
        assert!(!theirs.vouched("https://pc.tail1.ts.netc", "ookie", &vouched));
        // The proof one side gave is not the other's
        assert!(!theirs.vouched("https://pc.tail1.ts.net", "cookie", &proof));
    }

    #[test]
    fn another_code_or_address_proves_nothing() {
        for (code, host) in [("123457", HOST), ("123456", "other.tail1.ts.net"), ("", HOST)] {
            let (asking, first) = Asking::new("123456", HOST);
            let (message, proof, theirs) = answer(code, host, &first).unwrap();
            assert!(asking.finish(&message, &proof).is_none(), "{code} {host}");
            // Nor the other way around
            let (_, first) = Asking::new(code, host);
            let (_, _, key) = answer("123456", HOST, &first).unwrap();
            assert!(!key.vouched("a", "b", &theirs.vouch("a", "b")));
        }
    }

    #[test]
    fn what_is_not_a_message_is_refused() {
        for bad in ["", "zz", "abc", "é0", &"00".repeat(33), &"ff".repeat(200)] {
            assert!(answer("123456", HOST, bad).is_none(), "{bad}");
            assert!(Asking::new("123456", HOST).0.finish(bad, bad).is_none(), "{bad}");
        }
        // One's own message sent back
        let (asking, first) = Asking::new("123456", HOST);
        assert!(asking.finish(&first, &first).is_none());
    }
}
