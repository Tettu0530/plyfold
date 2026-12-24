//! Web Push for Plyfold Remote: this computer sends a notification straight to the push service of the phone's browser
//! maker (Apple, Google, Mozilla, Microsoft), which passes it on. The content is encrypted for the phone (RFC 8291), so
//! the service sees when something was sent, and to which phone, but not what.

use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use ring::{aead, agreement, hkdf};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

/// A phone that was off gets what it missed for this long
const TTL_SECONDS: u32 = 12 * 60 * 60;
/// The push services ask for an address to reach whoever makes the sender. The site of the project, the same for everyone
const CONTACT: &str = "https://plyfold.ungrange.com";

/// Where a phone's browser takes notifications, as `PushSubscription.toJSON()` gives it
#[derive(Clone, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub(crate) struct Subscription {
    pub(crate) endpoint: String,
    keys: Keys,
}

#[derive(Clone, PartialEq, Eq, Debug, Serialize, Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

impl Subscription {
    /// Only a known push service: anything else would have this computer call an address a phone made up
    pub(crate) fn valid(&self) -> bool {
        let Ok(url) = tauri::Url::parse(&self.endpoint) else { return false };
        let known = url.host_str().is_some_and(|h| {
            matches!(h, "fcm.googleapis.com" | "updates.push.services.mozilla.com") || h.ends_with(".push.apple.com") || h.ends_with(".notify.windows.com")
        });
        url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && known && self.endpoint.len() < 2048 && self.decoded().is_some()
    }

    fn decoded(&self) -> Option<(Vec<u8>, Vec<u8>)> {
        let decode = |s: &str| B64.decode(s.trim_end_matches('=')).ok();
        let (key, auth) = (decode(&self.keys.p256dh)?, decode(&self.keys.auth)?);
        (key.len() == 65 && key[0] == 4 && auth.len() == 16).then_some((key, auth))
    }
}

/// This computer's key towards the push services. A subscription only takes notifications signed with the key it was made for
pub(crate) struct Sender(EcdsaKeyPair);

impl Sender {
    pub(crate) fn load(path: &Path) -> std::io::Result<Self> {
        let rng = SystemRandom::new();
        let parse = |bytes: &[u8]| EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, bytes, &rng).ok().map(Self);
        if let Some(sender) = std::fs::read(path).ok().and_then(|b| parse(&b)) {
            return Ok(sender);
        }
        let failed = || std::io::Error::other("cannot make a key");
        let key = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).map_err(|_| failed())?;
        super::remote::write_private(path, key.as_ref())?;
        parse(key.as_ref()).ok_or_else(failed)
    }

    /// `applicationServerKey` for the phone
    pub(crate) fn public(&self) -> String {
        B64.encode(self.0.public_key())
    }

    fn authorization(&self, endpoint: &str) -> Option<String> {
        let audience = tauri::Url::parse(endpoint).ok()?.origin().ascii_serialization();
        let expires = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() + 12 * 60 * 60;
        let part = |v: serde_json::Value| B64.encode(v.to_string());
        let claims = format!("{}.{}", part(json!({ "typ": "JWT", "alg": "ES256" })), part(json!({ "aud": audience, "exp": expires, "sub": CONTACT })));
        let signature = self.0.sign(&SystemRandom::new(), claims.as_bytes()).ok()?;
        Some(format!("vapid t={claims}.{}, k={}", B64.encode(signature), self.public()))
    }
}

/// `length` bytes of HKDF-SHA-256
fn derive<const N: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> Option<[u8; N]> {
    struct Length(usize);
    impl hkdf::KeyType for Length {
        fn len(&self) -> usize {
            self.0
        }
    }
    let mut out = [0; N];
    prk.expand(info, Length(N)).ok()?.fill(&mut out).ok()?;
    Some(out)
}

/// The key and nonce of the one record a message has (RFC 8291, 3.4)
fn record_keys(secret: &[u8], auth: &[u8], salt: &[u8], phone: &[u8], own: &[u8]) -> Option<([u8; 16], [u8; 12])> {
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(secret);
    let input: [u8; 32] = derive(&prk, &[b"WebPush: info\0", phone, own])?;
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&input);
    Some((derive(&prk, &[b"Content-Encoding: aes128gcm\0"])?, derive(&prk, &[b"Content-Encoding: nonce\0"])?))
}

fn encrypt(to: &Subscription, text: &[u8]) -> Option<Vec<u8>> {
    let (phone, auth) = to.decoded()?;
    let rng = SystemRandom::new();
    let mut salt = [0; 16];
    getrandom::fill(&mut salt).ok()?;
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).ok()?;
    let own = private.compute_public_key().ok()?;
    let theirs = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, &phone);
    let (key, nonce) = agreement::agree_ephemeral(private, &theirs, |secret| record_keys(secret, &auth, &salt, &phone, own.as_ref())).ok()??;
    let mut record = text.to_vec();
    // The mark of the last record
    record.push(2);
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &key).ok()?);
    key.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aead::Aad::empty(), &mut record).ok()?;
    let mut body = salt.to_vec();
    body.extend(4096u32.to_be_bytes());
    body.push(own.as_ref().len() as u8);
    body.extend(own.as_ref());
    body.extend(record);
    Some(body)
}

#[derive(PartialEq, Eq, Debug)]
pub(crate) enum Sent {
    Yes,
    /// The phone no longer takes them: forget the subscription
    Gone,
    /// The service or the network may be better later
    Later,
    Refused(String),
}

static CLIENT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    // Already done when the updater came first
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder().timeout(Duration::from_secs(20)).redirect(reqwest::redirect::Policy::none()).build().ok()
});

/// `topic`: a newer notification of the same topic replaces one the phone has not received yet
pub(crate) async fn send(sender: &Sender, to: &Subscription, topic: &str, urgent: bool, text: &str) -> Sent {
    let (Some(body), Some(authorization), Some(client)) = (encrypt(to, text.as_bytes()), sender.authorization(&to.endpoint), CLIENT.as_ref()) else {
        return Sent::Refused("cannot prepare the message".into());
    };
    let topic: String = B64.encode(Sha256::digest(topic)).chars().take(32).collect();
    let sent = client
        .post(&to.endpoint)
        .header("authorization", authorization)
        .header("content-encoding", "aes128gcm")
        .header("content-type", "application/octet-stream")
        .header("ttl", TTL_SECONDS)
        .header("urgency", if urgent { "high" } else { "normal" })
        .header("topic", topic)
        .body(body)
        .send()
        .await;
    match sent {
        Ok(r) if r.status().is_success() => Sent::Yes,
        Ok(r) if matches!(r.status().as_u16(), 404 | 410) => Sent::Gone,
        Ok(r) if r.status().as_u16() == 429 || r.status().is_server_error() => Sent::Later,
        Ok(r) => Sent::Refused(format!("{} {}", r.status(), r.text().await.unwrap_or_default().chars().take(200).collect::<String>())),
        Err(_) => Sent::Later,
    }
}

/// How long since the keyboard, mouse or trackpad of this computer was last used. None where that cannot be told
pub(crate) fn untouched_for() -> Option<Duration> {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "CoreGraphics", kind = "framework")]
        unsafe extern "C" {
            fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
        }
        // kCGEventSourceStateHIDSystemState and kCGAnyInputEventType
        // SAFETY: takes two numbers and reads a counter
        let seconds = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
        Duration::try_from_secs_f64(seconds).ok()
    }
    #[cfg(windows)]
    {
        #[repr(C)]
        struct LastInputInfo {
            size: u32,
            time: u32,
        }
        #[link(name = "user32")]
        unsafe extern "system" {
            fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetTickCount() -> u32;
        }
        let mut info = LastInputInfo { size: size_of::<LastInputInfo>() as u32, time: 0 };
        // SAFETY: `info` is a LASTINPUTINFO with its size set, alive for the call
        let now = unsafe { (GetLastInputInfo(&mut info) != 0).then(|| GetTickCount()) }?;
        Some(Duration::from_millis(now.wrapping_sub(info.time).into()))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscription(endpoint: &str, key: &[u8]) -> Subscription {
        Subscription { endpoint: endpoint.into(), keys: Keys { p256dh: B64.encode(key), auth: B64.encode([7; 16]) } }
    }

    #[test]
    fn a_phone_can_read_what_is_sent_to_it() {
        let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new()).unwrap();
        let phone = private.compute_public_key().unwrap();
        let body = encrypt(&subscription("https://web.push.apple.com/x", phone.as_ref()), "許可を待っています".as_bytes()).unwrap();
        let (salt, own, record) = (&body[..16], &body[21..86], &body[86..]);
        assert_eq!((&body[16..20], body[20]), (&4096u32.to_be_bytes()[..], 65));
        let (key, nonce) = agreement::agree_ephemeral(private, &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, own), |secret| {
            record_keys(secret, &[7; 16], salt, phone.as_ref(), own).unwrap()
        })
        .unwrap();
        let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &key).unwrap());
        let mut record = record.to_vec();
        let text = key.open_in_place(aead::Nonce::assume_unique_for_key(nonce), aead::Aad::empty(), &mut record).unwrap();
        assert_eq!(text, ["許可を待っています".as_bytes(), &[2]].concat());
    }

    /// The example of RFC 8291, appendix A
    #[test]
    fn derives_the_keys_of_the_standard() {
        let d = |s: &str| B64.decode(s).unwrap();
        let (key, nonce) = record_keys(
            &d("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs"),
            &d("BTBZMqHH6r4Tts7J_aSIgg"),
            &d("DGv6ra1nlYgDCS1FRnbzlw"),
            &d("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
            &d("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"),
        )
        .unwrap();
        assert_eq!(B64.encode(key), "oIhVW04MRdy2XN9CiKLxTg");
        assert_eq!(B64.encode(nonce), "4h_95klXJ5E_qnoN");
    }

    #[test]
    fn calls_only_known_push_services() {
        let key = [&[4][..], &[1; 64]].concat();
        for good in ["https://web.push.apple.com/abc", "https://fcm.googleapis.com/fcm/send/x", "https://wns2-by3p.notify.windows.com/w/?token=x"] {
            assert!(subscription(good, &key).valid(), "{good}");
        }
        for bad in [
            "http://web.push.apple.com/abc",
            "https://127.0.0.1/x",
            "https://push.apple.com.evil.example/x",
            "https://evilpush.apple.com.example/x",
            "https://web.push.apple.com:8443/x",
            "https://user@fcm.googleapis.com/x",
        ] {
            assert!(!subscription(bad, &key).valid(), "{bad}");
        }
        assert!(!subscription("https://web.push.apple.com/abc", &key[1..]).valid());
    }

    #[test]
    fn signs_for_the_service_it_sends_to() {
        let path = std::env::temp_dir().join(format!("plyfold-push-sign-{}", std::process::id()));
        let sender = Sender::load(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        let header = sender.authorization("https://web.push.apple.com/abc?x=1").unwrap();
        let (token, key) = header.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        let (claims, signature) = token.rsplit_once('.').unwrap();
        ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, B64.decode(key).unwrap())
            .verify(claims.as_bytes(), &B64.decode(signature).unwrap())
            .unwrap();
        let said: serde_json::Value = serde_json::from_slice(&B64.decode(claims.split_once('.').unwrap().1).unwrap()).unwrap();
        assert_eq!(said["aud"], "https://web.push.apple.com");
    }

    /// Only the made-up address may be refused, not the signature
    #[tokio::test]
    #[ignore = "calls Apple's push service"]
    async fn apple_accepts_the_signature() {
        let path = std::env::temp_dir().join(format!("plyfold-push-apple-{}", std::process::id()));
        let sender = Sender::load(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        let phone = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new()).unwrap().compute_public_key().unwrap();
        let sent = send(&sender, &subscription("https://web.push.apple.com/made-up", phone.as_ref()), "s", true, "x").await;
        assert!(!format!("{sent:?}").contains("Jwt") && sent != Sent::Later, "{sent:?}");
        println!("{sent:?}");
    }

    #[test]
    fn keeps_its_key() {
        let path = std::env::temp_dir().join(format!("plyfold-push-key-{}", std::process::id()));
        let first = Sender::load(&path).unwrap().public();
        assert_eq!(Sender::load(&path).unwrap().public(), first);
        std::fs::remove_file(path).unwrap();
    }
}
