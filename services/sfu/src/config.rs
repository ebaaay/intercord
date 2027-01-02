//! Operator configuration. It holds public keys and addresses, never a secret.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;

use ed25519_dalek::VerifyingKey;
use serde::Deserialize;

use crate::contract::MAX_ROOM;
use crate::grant;

pub const MAX_FILE: u64 = 65_536;
const MAX_COMMUNITIES: usize = 64;

pub struct Config {
    pub socket: PathBuf,
    /// The only user that may connect to it.
    pub gateway_uid: u32,
    /// The one private address that media uses.
    pub media: SocketAddr,
    /// The one address media may come from: the TURN server's relay address.
    pub relay: IpAddr,
    pub communities: Vec<Community>,
    pub limits: Limits,
}

pub struct Community {
    pub origin: String,
    pub community: String,
    pub key: VerifyingKey,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Limits {
    pub seats: usize,
    pub rooms: usize,
    pub seats_per_room: usize,
    pub seats_per_member: usize,
    /// Seats that send or watch a camera or screen. They do not count above.
    pub pictures: usize,
    pub viewers_per_picture: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            // One full room with everyone talking, which takes about half a core.
            seats: MAX_ROOM,
            rooms: 32,
            seats_per_room: MAX_ROOM,
            // The gateway closes a member's old seat before it opens a new one.
            seats_per_member: 1,
            pictures: 64,
            viewers_per_picture: 25,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    version: u8,
    socket: PathBuf,
    gateway_uid: u32,
    media: SocketAddr,
    relay: IpAddr,
    communities: Vec<Entry>,
    #[serde(default)]
    limits: Limits,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    origin: String,
    community: String,
    public_key: String,
}

impl Config {
    pub fn parse(json: &[u8]) -> Result<Self, &'static str> {
        let file: File = serde_json::from_slice(json).map_err(|_| "it is not the exact format")?;
        if file.version != 1 {
            return Err("the version must be 1");
        }
        if !file.socket.is_absolute() {
            return Err("socket must be an absolute path");
        }
        if !is_private(file.media.ip()) || file.media.port() == 0 {
            return Err("media must be one private address with a port");
        }
        if !is_private(file.relay) || file.relay.is_ipv4() != file.media.is_ipv4() {
            return Err("relay must be a private address of the same family as media");
        }
        let limits = file.limits;
        if !(1..=1_024).contains(&limits.seats)
            || !(1..=1_024).contains(&limits.rooms)
            || !(1..=MAX_ROOM).contains(&limits.seats_per_room)
            || !(1..=8).contains(&limits.seats_per_member)
            || !(1..=MAX_ROOM).contains(&limits.viewers_per_picture)
            // The gateway reads a list of at most 1,024 seats.
            || limits.pictures > 1_024 - limits.seats
        {
            return Err("a limit is out of range");
        }
        if !(1..=MAX_COMMUNITIES).contains(&file.communities.len()) {
            return Err("communities must list 1 to 64 entries");
        }

        let mut communities: Vec<Community> = Vec::new();
        for entry in file.communities {
            if !is_name(&entry.origin) || !is_name(&entry.community) {
                return Err("an origin or community is invalid");
            }
            if communities
                .iter()
                .any(|c| c.origin == entry.origin && c.community == entry.community)
            {
                return Err("a community is listed twice");
            }
            communities.push(Community {
                key: grant::parse_key(&entry.public_key).ok_or("a public key is invalid")?,
                origin: entry.origin,
                community: entry.community,
            });
        }

        Ok(Self {
            socket: file.socket,
            gateway_uid: file.gateway_uid,
            media: file.media,
            relay: file.relay,
            communities,
            limits,
        })
    }

    /// Whether the service may run as `uid`. It handles packets from strangers,
    /// so whoever takes it over must not get the gateway's secrets with it.
    pub fn check_user(&self, uid: u32, testing: bool) -> Result<(), &'static str> {
        if uid == 0 {
            return Err(
                "refusing to run as root, because this service handles packets from \
                 strangers. Give it a user of its own",
            );
        }
        if uid == self.gateway_uid && !testing {
            return Err(
                "refusing to run as the gateway's user, because this service could then \
                 read the gateway's secrets. Give it a user of its own",
            );
        }
        Ok(())
    }
}

fn is_name(text: &str) -> bool {
    (1..=255).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_graphic())
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_private() || ip.is_loopback(),
        IpAddr::V6(ip) => ip.is_unique_local() || ip.is_loopback(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn good() -> Value {
        let socket = if cfg!(windows) {
            "C:/sfu/c.sock"
        } else {
            "/run/sfu/c.sock"
        };
        json!({
            "version": 1,
            "socket": socket,
            "gateway_uid": 998,
            "media": "10.77.3.2:3479",
            "relay": "10.77.3.1",
            "communities": [{
                "origin": "https://intercord.test",
                "community": "retro",
                "public_key": "s3f0-9HDW8xJy6hJjS-g57ijKqNRcefVR1hzT7rroA8"
            }]
        })
    }

    fn check(value: &Value) -> Result<Config, &'static str> {
        Config::parse(value.to_string().as_bytes())
    }

    #[test]
    fn accepts_the_documented_format() {
        let config = check(&good()).unwrap();
        assert_eq!(config.communities.len(), 1);
        assert_eq!(config.limits, Limits::default());

        let mut limited = good();
        limited["limits"] = json!({"seats": 8});
        assert_eq!(check(&limited).unwrap().limits.seats, 8);
        limited["limits"] = json!({"seats": 1_024, "pictures": 0});
        assert!(check(&limited).is_ok());
    }

    #[test]
    fn needs_the_gateway_user() {
        let mut config = good();
        config.as_object_mut().unwrap().remove("gateway_uid");
        assert!(check(&config).is_err());
    }

    #[test]
    fn runs_as_neither_root_nor_the_gateway() {
        let config = check(&good()).unwrap();
        for testing in [false, true] {
            assert!(config.check_user(997, testing).is_ok());
            assert!(config.check_user(0, testing).unwrap_err().contains("root"));
            assert_eq!(config.check_user(998, testing).is_ok(), testing);
        }
        // Not even when the gateway itself runs as root.
        let mut root = good();
        root["gateway_uid"] = json!(0);
        assert!(check(&root).unwrap().check_user(0, true).is_err());
    }

    #[test]
    fn refuses_public_addresses_and_loose_values() {
        for (path, bad) in [
            ("/version", json!(2)),
            ("/socket", json!("sfu.sock")),
            ("/gateway_uid", json!("intercord")),
            ("/gateway_uid", json!(-1)),
            ("/media", json!("203.0.113.5:3479")),
            ("/media", json!("0.0.0.0:3479")),
            ("/media", json!("10.77.3.2:0")),
            ("/media", json!("sfu.internal:3479")),
            ("/relay", json!("198.51.100.1")),
            ("/relay", json!("fd00::1")),
            ("/communities", json!([])),
            ("/communities/0/origin", json!("")),
            ("/communities/0/public_key", json!("AAAA")),
        ] {
            let mut config = good();
            *config.pointer_mut(path).unwrap() = bad.clone();
            assert!(check(&config).is_err(), "{path} {bad}");
        }
        for (key, bad) in [
            ("signing_key", json!("x")),
            ("limits", json!({"seats": 0})),
            ("limits", json!({"seats": 5_000})),
            ("limits", json!({"bitrate": 1})),
            ("limits", json!({"viewers_per_picture": 0})),
            ("limits", json!({"viewers_per_picture": 65})),
            ("limits", json!({"pictures": 961})),
            ("limits", json!({"seats": 1_024})),
        ] {
            let mut config = good();
            config[key] = bad.clone();
            assert!(check(&config).is_err(), "{key} {bad}");
        }
        let mut twice = good();
        twice["communities"] = json!([good()["communities"][0], good()["communities"][0]]);
        assert!(check(&twice).is_err());
    }
}
