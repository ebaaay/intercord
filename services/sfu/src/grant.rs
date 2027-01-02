//! Room grant verification. `Intercord.Gateway.VoiceGrant` issues them.

use std::fmt;

use data_encoding::BASE64URL_NOPAD;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};

const PREFIX: &str = "icvg2.";
/// For one camera or screen.
const PICTURE_PREFIX: &str = "icvg3.";
const AUDIENCE: &str = "intercord-sfu";
const MAX_TOKEN: usize = 8_192;
const MAX_LIFETIME: u64 = 60_000;
const MAX_GENERATION: u64 = 9_007_199_254_740_991;

/// The random 128-bit ID of one lease.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct SeatId([u8; 16]);

impl SeatId {
    pub fn parse(text: &str) -> Option<Self> {
        Some(Self(decode(text)?.try_into().ok()?))
    }
}

impl fmt::Display for SeatId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&BASE64URL_NOPAD.encode(&self.0))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Camera,
    Screen,
}

/// What a seat may do. Only the first two are for voice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Listen,
    Publish,
    Send(Source),
    Watch(Source),
}

impl Role {
    pub fn is_picture(self) -> bool {
        matches!(self, Self::Send(_) | Self::Watch(_))
    }
}

/// The one community and room a request is about.
#[derive(Clone, Copy)]
pub struct Room<'a> {
    pub origin: &'a str,
    pub community: &'a str,
    pub channel: &'a str,
}

/// What stays the same for as long as a seat lives.
#[derive(Clone, PartialEq, Eq)]
pub struct Binding {
    pub seat_id: SeatId,
    pub member: String,
    pub generation: u64,
    pub session: String,
    pub role: Role,
}

pub struct Grant {
    pub binding: Binding,
    pub issued_at: u64,
    pub expires_at: u64,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Seat {
    Listen,
    Publish,
    Send,
    Watch,
}

// Decoding also refuses unknown, missing and duplicate claims. The fields are
// in the sorted order that the gateway encodes, because `verify` compares the
// encoding of this struct with the signed bytes.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Claims {
    audience: String,
    channel_id: String,
    community: String,
    expires_at: u64,
    generation: u64,
    issued_at: u64,
    member: String,
    origin: String,
    seat: Seat,
    seat_id: String,
    session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<Source>,
    version: u8,
}

/// Check `token` for exactly this room at `now`, in Unix milliseconds.
///
/// The signature covers the encoded bytes and is checked before anything
/// inside them is decoded. The payload must be the one canonical spelling of its
/// claims. Times are exact, because the gateway runs on the same clock.
pub fn verify(key: &VerifyingKey, room: Room<'_>, token: &str, now: u64) -> Option<Grant> {
    if token.len() > MAX_TOKEN {
        return None;
    }
    let (signed, signature) = token.rsplit_once('.')?;
    let picture = signed.starts_with(PICTURE_PREFIX);
    let payload = signed.strip_prefix(if picture { PICTURE_PREFIX } else { PREFIX })?;
    let signature: [u8; 64] = decode(signature)?.try_into().ok()?;
    key.verify_strict(signed.as_bytes(), &Signature::from_bytes(&signature))
        .ok()?;

    let payload = decode(payload)?;
    let claims: Claims = serde_json::from_slice(&payload).ok()?;
    if serde_json::to_vec(&claims).ok()? != payload {
        return None;
    }
    // The prefix, the version, the seat and the source must all name one kind.
    let role = match (picture, claims.version, claims.seat, claims.source) {
        (false, 2, Seat::Listen, None) => Role::Listen,
        (false, 2, Seat::Publish, None) => Role::Publish,
        (true, 3, Seat::Send, Some(source)) => Role::Send(source),
        (true, 3, Seat::Watch, Some(source)) => Role::Watch(source),
        _ => return None,
    };
    let seat_id = SeatId::parse(&claims.seat_id)?;
    let lifetime = claims.expires_at.checked_sub(claims.issued_at)?;
    let valid = claims.audience == AUDIENCE
        && claims.origin == room.origin
        && claims.community == room.community
        && claims.channel_id == room.channel
        && claims.member.strip_prefix("m_").is_some_and(is_token)
        && (1..=MAX_GENERATION).contains(&claims.generation)
        && is_token(&claims.session)
        && (1..=MAX_LIFETIME).contains(&lifetime)
        && claims.issued_at <= now
        && now < claims.expires_at;

    valid.then_some(Grant {
        binding: Binding {
            seat_id,
            member: claims.member,
            generation: claims.generation,
            session: claims.session,
            role,
        },
        issued_at: claims.issued_at,
        expires_at: claims.expires_at,
    })
}

pub fn parse_key(text: &str) -> Option<VerifyingKey> {
    let bytes: [u8; 32] = decode(text)?.try_into().ok()?;
    let key = VerifyingKey::from_bytes(&bytes).ok()?;
    (!key.is_weak()).then_some(key)
}

pub fn is_channel(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_token(text: &str) -> bool {
    decode(text).is_some_and(|bytes| bytes.len() == 32)
}

// Refuses padding and alternate spellings of the same bytes.
fn decode(text: &str) -> Option<Vec<u8>> {
    BASE64URL_NOPAD.decode(text.as_bytes()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::{Value, json};

    const NOW: u64 = 1_800_000_000_000;

    fn vector() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/elixir_grant.json")).unwrap()
    }

    fn room<'a>(vector: &'a Value, channel: &'a str) -> Room<'a> {
        Room {
            origin: vector["origin"].as_str().unwrap(),
            community: vector["community"].as_str().unwrap(),
            channel,
        }
    }

    fn sign(key: &SigningKey, domain: &str, payload: &[u8]) -> String {
        let signed = format!("{domain}{}", BASE64URL_NOPAD.encode(payload));
        let signature = key.sign(signed.as_bytes()).to_bytes();
        format!("{signed}.{}", BASE64URL_NOPAD.encode(&signature))
    }

    #[test]
    fn accepts_the_grant_made_by_the_gateway() {
        let vector = vector();
        let key = parse_key(vector["public_key"].as_str().unwrap()).unwrap();
        let token = vector["grant"].as_str().unwrap();
        let grant = verify(&key, room(&vector, "voice"), token, NOW).unwrap();

        let claims = &vector["claims"];
        assert_eq!(claims["seat_id"], grant.binding.seat_id.to_string());
        assert_eq!(claims["member"], grant.binding.member);
        assert_eq!(claims["session"], grant.binding.session);
        assert_eq!(claims["generation"], grant.binding.generation);
        assert_eq!(claims["issued_at"], grant.issued_at);
        assert_eq!(claims["expires_at"], grant.expires_at);
        assert!(grant.binding.role == Role::Publish);

        // The same real grant, in the wrong place or at the wrong time.
        assert!(verify(&key, room(&vector, "other"), token, NOW).is_none());
        assert!(verify(&key, room(&vector, "voice"), token, NOW - 1).is_none());
        assert!(verify(&key, room(&vector, "voice"), token, NOW + 59_999).is_some());
        assert!(verify(&key, room(&vector, "voice"), token, NOW + 60_000).is_none());
        let mut other = room(&vector, "voice");
        other.community = "other";
        assert!(verify(&key, other, token, NOW).is_none());
        let mut other = room(&vector, "voice");
        other.origin = "https://other.test";
        assert!(verify(&key, other, token, NOW).is_none());
    }

    #[test]
    fn a_picture_grant_opens_its_own_source_and_nothing_else() {
        let vector: Value =
            serde_json::from_str(include_str!("../tests/fixtures/elixir_picture_grant.json"))
                .unwrap();
        let key = parse_key(vector["public_key"].as_str().unwrap()).unwrap();
        let token = vector["grant"].as_str().unwrap();
        let grant = verify(&key, room(&vector, "voice"), token, NOW).unwrap();
        assert!(grant.binding.role == Role::Send(Source::Camera));
        assert!(verify(&key, room(&vector, "other"), token, NOW).is_none());
        let renamed = token.replace("icvg3.", "icvg2.");
        assert!(verify(&key, room(&vector, "voice"), &renamed, NOW).is_none());

        // Everything below is signed correctly.
        let signer = SigningKey::from_bytes(&[2; 32]);
        let key = signer.verifying_key();
        let check = |prefix: &str, claims: &Value| {
            let token = sign(&signer, prefix, claims.to_string().as_bytes());
            verify(&key, room(&vector, "voice"), &token, NOW).map(|grant| grant.binding.role)
        };
        let with = |changes: Value| {
            let mut claims = vector["claims"].clone();
            for (claim, value) in changes.as_object().unwrap() {
                claims[claim] = value.clone();
            }
            claims
        };
        for (seat, source, role) in [
            ("send", "screen", Role::Send(Source::Screen)),
            ("watch", "camera", Role::Watch(Source::Camera)),
            ("watch", "screen", Role::Watch(Source::Screen)),
        ] {
            let claims = with(json!({"seat": seat, "source": source}));
            assert!(check(PICTURE_PREFIX, &claims) == Some(role));
            assert!(check(PREFIX, &claims).is_none());
        }
        for changes in [
            json!({"version": 2}),
            json!({"seat": "publish"}),
            json!({"seat": "listen"}),
            json!({"source": "microphone"}),
            json!({"source": null}),
            json!({"extra": 1}),
        ] {
            let claims = with(changes);
            assert!(check(PICTURE_PREFIX, &claims).is_none(), "{claims}");
        }
        let mut voice = with(json!({"seat": "publish", "version": 2}));
        voice.as_object_mut().unwrap().remove("source");
        assert!(check(PREFIX, &voice) == Some(Role::Publish));
        assert!(check(PICTURE_PREFIX, &voice).is_none());
        voice["seat"] = json!("send");
        assert!(check(PREFIX, &voice).is_none());
        voice["version"] = json!(3);
        assert!(check(PICTURE_PREFIX, &voice).is_none(), "no source");
    }

    #[test]
    fn refuses_changed_or_misplaced_bytes() {
        let vector = vector();
        let key = parse_key(vector["public_key"].as_str().unwrap()).unwrap();
        let room = room(&vector, "voice");
        let token = vector["grant"].as_str().unwrap();
        let (signed, signature) = token.rsplit_once('.').unwrap();
        let payload = signed.strip_prefix(PREFIX).unwrap();

        let mut flipped = BASE64URL_NOPAD.decode(signature.as_bytes()).unwrap();
        flipped[0] ^= 1;
        let claims = String::from_utf8(BASE64URL_NOPAD.decode(payload.as_bytes()).unwrap());
        let moved = claims.unwrap().replace("\"voice\"", "\"other\"");
        let last = signature.chars().last().unwrap();
        let respelled = (last as u8 + 1) as char;

        for bad in [
            String::new(),
            "icvg2.".into(),
            "icvg2..".into(),
            signed.into(),
            format!("{signed}."),
            format!("{token}="),
            format!("{token}\n"),
            format!("{payload}.{signature}"),
            format!("icvg1.{payload}.{signature}"),
            format!("icvg3.{payload}.{signature}"),
            format!("{signed}.{}", BASE64URL_NOPAD.encode(&flipped)),
            format!("{signed}.{}{respelled}", &signature[..85]),
            format!(
                "icvg2.{}.{signature}",
                BASE64URL_NOPAD.encode(moved.as_bytes())
            ),
            format!("icvg2.{}.{signature}", "A".repeat(MAX_TOKEN)),
        ] {
            assert!(verify(&key, room, &bad, NOW).is_none(), "{bad}");
        }

        let other = SigningKey::from_bytes(&[1; 32]);
        assert!(verify(&other.verifying_key(), room, token, NOW).is_none());
    }

    #[test]
    fn refuses_correctly_signed_claims_that_are_not_exact() {
        let vector = vector();
        let room = room(&vector, "voice");
        let signer = SigningKey::from_bytes(&[2; 32]);
        let key = signer.verifying_key();
        let good = vector["claims"].clone();
        let check = |payload: &[u8]| verify(&key, room, &sign(&signer, PREFIX, payload), NOW);

        assert!(check(good.to_string().as_bytes()).is_some());
        // The signature covers the version prefix.
        for domain in ["icvg1.", "", "icp2."] {
            let old = sign(&signer, domain, good.to_string().as_bytes());
            assert!(verify(&key, room, &old, NOW).is_none());
            let renamed = format!("{PREFIX}{}", old.strip_prefix(domain).unwrap());
            assert!(verify(&key, room, &renamed, NOW).is_none());
        }

        for (claim, bad) in [
            ("version", json!(1)),
            ("version", json!(2.0)),
            ("version", json!("2")),
            ("audience", json!("intercord-gateway")),
            ("origin", json!("https://intercord.test/")),
            ("community", json!("")),
            ("channel_id", json!("Voice")),
            ("member", json!("m_x")),
            ("member", json!(null)),
            ("generation", json!(0)),
            ("generation", json!(-1)),
            ("generation", json!(1.0)),
            ("generation", json!(MAX_GENERATION + 1)),
            ("session", json!("")),
            ("seat_id", json!("CQkJCQkJCQkJCQkJCQkJ")),
            ("seat_id", json!("CQkJCQkJCQkJCQkJCQkJCR")),
            ("seat", json!("speak")),
            ("issued_at", json!(NOW + 1)),
            ("issued_at", json!(NOW - 1)),
            ("expires_at", json!(NOW)),
            ("expires_at", json!(NOW + 60_001)),
            ("bearer", json!("secret")),
        ] {
            let mut claims = good.clone();
            claims[claim] = bad.clone();
            assert!(
                check(claims.to_string().as_bytes()).is_none(),
                "{claim} {bad}"
            );
        }
        for claim in good.as_object().unwrap().keys() {
            let mut claims = good.clone();
            claims.as_object_mut().unwrap().remove(claim);
            assert!(check(claims.to_string().as_bytes()).is_none(), "no {claim}");
        }
        assert!(check(b"[]").is_none());
        assert!(check(b"\xff").is_none());
    }

    #[test]
    fn refuses_every_other_spelling_of_good_claims() {
        let vector = vector();
        let room = room(&vector, "voice");
        let signer = SigningKey::from_bytes(&[2; 32]);
        let key = signer.verifying_key();
        let check = |payload: &str| {
            verify(&key, room, &sign(&signer, PREFIX, payload.as_bytes()), NOW).is_some()
        };
        // The exact bytes the gateway signed.
        let token = vector["grant"].as_str().unwrap();
        let payload = token.split('.').nth(1).unwrap().as_bytes();
        let good = String::from_utf8(BASE64URL_NOPAD.decode(payload).unwrap()).unwrap();
        assert!(check(&good));

        let swap = |from: &str, to: &str| {
            assert!(good.contains(from), "{from}");
            good.replacen(from, to, 1)
        };
        let version = ",\"version\":2";
        let reordered = format!("{{\"version\":2,{}", &swap(version, "")[1..]);
        for (what, bad) in [
            ("duplicate key", swap("{", "{\"seat\":\"publish\",")),
            ("identical duplicate", swap(version, &version.repeat(2))),
            ("space after a colon", swap("\"seat\":", "\"seat\": ")),
            ("space after a comma", swap(",\"seat\"", ", \"seat\"")),
            ("leading space", format!(" {good}")),
            ("trailing newline", format!("{good}\n")),
            ("escaped key", swap("\"seat\":", "\"\\u0073eat\":")),
            ("escaped value", swap("\"publish\"", "\"\\u0070ublish\"")),
            ("escaped slash", swap("https://", "https:\\/\\/")),
            ("key order", reordered),
            ("number spelling", swap("\"version\":2", "\"version\":2e0")),
        ] {
            // Each one still means the same to a lenient reader.
            assert_eq!(
                serde_json::from_str::<Value>(&bad).unwrap()["seat"],
                vector["claims"]["seat"],
                "{what}"
            );
            assert!(!check(&bad), "{what}");
        }
    }

    #[test]
    fn refuses_unusable_keys() {
        assert!(parse_key("").is_none());
        assert!(parse_key(&BASE64URL_NOPAD.encode(&[0; 31])).is_none());
        // The identity point verifies anything.
        let mut identity = [0; 32];
        identity[0] = 1;
        assert!(parse_key(&BASE64URL_NOPAD.encode(&identity)).is_none());
    }
}
