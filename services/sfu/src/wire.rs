//! Control messages. Each is one JSON object behind a 4-byte big-endian length.

use serde::{Deserialize, Serialize};

use crate::contract::MAX_SDP;
use crate::grant::SeatId;

pub const VERSION: u8 = 1;
/// The largest body the SFU reads. Larger lengths end the connection.
///
/// JSON escaping at most doubles a description. The rest has room for a grant.
pub const MAX_FRAME: usize = 2 * MAX_SDP + 16_384;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Message {
    Open {
        version: u8,
        id: u64,
        origin: String,
        community: String,
        channel_id: String,
        grant: String,
        muted: bool,
        deafened: bool,
        sdp: String,
    },
    Restart {
        version: u8,
        id: u64,
        seat_id: String,
        sdp: String,
    },
    Renew {
        version: u8,
        id: u64,
        seat_id: String,
        grant: String,
    },
    Set {
        version: u8,
        id: u64,
        seat_id: String,
        muted: bool,
        deafened: bool,
    },
    Close {
        version: u8,
        id: u64,
        seat_id: String,
    },
    CloseCommunity {
        version: u8,
        id: u64,
        origin: String,
        community: String,
        before: u64,
        keep: Vec<String>,
    },
    Health {
        version: u8,
        id: u64,
    },
}

pub struct Open {
    pub origin: String,
    pub community: String,
    pub channel: String,
    pub grant: String,
    pub muted: bool,
    pub deafened: bool,
    pub sdp: String,
}

pub enum Request {
    Open(Open),
    Restart {
        seat: SeatId,
        sdp: String,
    },
    Renew {
        seat: SeatId,
        grant: String,
    },
    Set {
        seat: SeatId,
        muted: bool,
        deafened: bool,
    },
    Close {
        seat: SeatId,
    },
    CloseCommunity {
        origin: String,
        community: String,
        before: u64,
        /// The seats that stay open.
        keep: Vec<SeatId>,
    },
    Health,
}

/// Decode one body. Anything but the exact format is `None`.
pub fn decode(body: &[u8]) -> Option<(u64, Request)> {
    // serde would also read the fields from an array.
    if body.first() != Some(&b'{') {
        return None;
    }
    let (version, id, request) = match serde_json::from_slice(body).ok()? {
        Message::Open {
            version,
            id,
            origin,
            community,
            channel_id,
            grant,
            muted,
            deafened,
            sdp,
        } => {
            let open = Open {
                origin,
                community,
                channel: channel_id,
                grant,
                muted,
                deafened,
                sdp,
            };
            (version, id, Request::Open(open))
        }
        Message::Restart {
            version,
            id,
            seat_id,
            sdp,
        } => {
            let seat = SeatId::parse(&seat_id)?;
            (version, id, Request::Restart { seat, sdp })
        }
        Message::Renew {
            version,
            id,
            seat_id,
            grant,
        } => {
            let seat = SeatId::parse(&seat_id)?;
            (version, id, Request::Renew { seat, grant })
        }
        Message::Set {
            version,
            id,
            seat_id,
            muted,
            deafened,
        } => {
            let seat = SeatId::parse(&seat_id)?;
            let set = Request::Set {
                seat,
                muted,
                deafened,
            };
            (version, id, set)
        }
        Message::Close {
            version,
            id,
            seat_id,
        } => {
            let seat = SeatId::parse(&seat_id)?;
            (version, id, Request::Close { seat })
        }
        Message::CloseCommunity {
            version,
            id,
            origin,
            community,
            before,
            keep,
        } => {
            let keep: Option<_> = keep.iter().map(|seat| SeatId::parse(seat)).collect();
            let close = Request::CloseCommunity {
                origin,
                community,
                before,
                keep: keep?,
            };
            (version, id, close)
        }
        Message::Health { version, id } => (version, id, Request::Health),
    };
    // Every JSON reader can represent these IDs exactly.
    (version == VERSION && id <= 9_007_199_254_740_991).then_some((id, request))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    /// The grant does not verify for this community, room and time.
    Grant,
    /// The grant is real, but its seat has ended or was already opened.
    Ended,
    /// The offer is not one this SFU can answer.
    Offer,
    /// A room, seat, member or memory limit is reached.
    Limit,
    /// This connection has not sent `close_community` for the community yet.
    Unsynced,
    /// No such seat or community.
    Unknown,
}

/// The slot, from 0, that carries one speaker at one listener.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Place {
    pub seat_id: String,
    /// `None` until a recently used slot is free. A `slot` event follows.
    pub slot: Option<usize>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Reply {
    Answer {
        seat_id: String,
        expires_at: u64,
        sdp: String,
        /// Everyone the new seat hears.
        hears: Vec<Place>,
        /// The slot of the new seat at every other seat.
        heard_by: Vec<Place>,
    },
    Restarted {
        sdp: String,
    },
    Renewed {
        expires_at: u64,
    },
    Done,
    Health {
        seats: usize,
        connected: usize,
        rooms: usize,
        max_seats: usize,
    },
    Refused {
        code: Refusal,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// The grant ran out and was not renewed.
    Expired,
    /// The transport never connected, failed or went silent.
    Media,
    /// The gateway was gone and did not ask for the seat in time.
    Unconfirmed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Hello {
        seats: Vec<String>,
    },
    Connected {
        seat_id: String,
    },
    Speaking {
        seat_id: String,
        speaking: bool,
    },
    /// A speaker that had to wait now has a slot at the listener `seat_id`.
    Slot {
        seat_id: String,
        speaker_id: String,
        slot: usize,
    },
    SeatClosed {
        seat_id: String,
        reason: Reason,
    },
}

#[derive(Serialize)]
struct Envelope<'a, T> {
    version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u64>,
    #[serde(flatten)]
    body: &'a T,
}

pub fn encode_reply(id: u64, reply: &Reply) -> Vec<u8> {
    frame(Some(id), reply)
}

pub fn encode_event(event: &Event) -> Vec<u8> {
    frame(None, event)
}

fn frame<T: Serialize>(id: Option<u64>, body: &T) -> Vec<u8> {
    let envelope = Envelope {
        version: VERSION,
        id,
        body,
    };
    let mut bytes = vec![0; 4];
    serde_json::to_writer(&mut bytes, &envelope).expect("plain structs always encode");
    let length = u32::try_from(bytes.len() - 4).expect("messages are far below 4 GiB");
    bytes[..4].copy_from_slice(&length.to_be_bytes());
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_only_the_exact_format() {
        let seat = "CQkJCQkJCQkJCQkJCQkJCQ";
        let good = [
            r#"{"version":1,"id":1,"type":"open","origin":"o","community":"c","channel_id":"v","grant":"g","muted":true,"deafened":false,"sdp":"s"}"#.to_owned(),
            format!(r#"{{"version":1,"id":2,"type":"renew","seat_id":"{seat}","grant":"g"}}"#),
            format!(r#"{{"version":1,"id":3,"type":"set","seat_id":"{seat}","muted":true,"deafened":false}}"#),
            format!(r#"{{"version":1,"id":4,"type":"close","seat_id":"{seat}"}}"#),
            r#"{"version":1,"id":5,"type":"close_community","origin":"o","community":"c","before":9,"keep":["CQkJCQkJCQkJCQkJCQkJCQ"]}"#.to_owned(),
            r#"{"version":1,"id":6,"type":"health"}"#.to_owned(),
            format!(r#"{{"version":1,"id":7,"type":"restart","seat_id":"{seat}","sdp":"s"}}"#),
        ];
        for (index, text) in good.iter().enumerate() {
            let (id, _) = decode(text.as_bytes()).expect(text);
            assert_eq!(id, index as u64 + 1);

            // One field more, twice, or fewer.
            for extra in [
                r#""x":1,"#,
                r#""version":1,"#,
                r#""id":1,"#,
                r#""type":"health","#,
            ] {
                let bad = text.replacen('{', &format!("{{{extra}"), 1);
                assert!(decode(bad.as_bytes()).is_none(), "{bad}");
            }
            let (head, _) = text.rsplit_once(',').unwrap();
            assert!(decode(format!("{head}}}").as_bytes()).is_none());
            assert!(decode(format!("{text} {text}").as_bytes()).is_none());
        }
        for bad in [
            r#"{"version":2,"id":6,"type":"health"}"#,
            r#"{"version":1,"id":-1,"type":"health"}"#,
            r#"{"version":1,"id":1.0,"type":"health"}"#,
            r#"{"version":1,"id":9007199254740992,"type":"health"}"#,
            r#"{"version":1,"id":6,"type":"stats"}"#,
            r#"{"version":1,"id":4,"type":"close","seat_id":"short"}"#,
            r#"{"version":1,"id":4,"type":"close","seat_id":null}"#,
            r#"{"version":1,"id":5,"type":"close_community","origin":"o","community":"c","before":9,"keep":["short"]}"#,
            "[]",
            r#"["health",1,7]"#,
            r#" {"version":1,"id":6,"type":"health"}"#,
            "",
        ] {
            assert!(decode(bad.as_bytes()).is_none(), "{bad}");
        }
    }

    #[test]
    fn encodes_the_documented_messages() {
        let text = |frame: Vec<u8>| {
            assert_eq!(frame[..4], (frame.len() as u32 - 4).to_be_bytes());
            String::from_utf8(frame[4..].to_vec()).unwrap()
        };
        let refused = Reply::Refused {
            code: Refusal::Ended,
        };
        assert_eq!(
            text(encode_reply(7, &refused)),
            r#"{"version":1,"id":7,"type":"refused","code":"ended"}"#
        );
        assert_eq!(
            text(encode_reply(8, &Reply::Done)),
            r#"{"version":1,"id":8,"type":"done"}"#
        );
        let closed = Event::SeatClosed {
            seat_id: "s".into(),
            reason: Reason::Expired,
        };
        assert_eq!(
            text(encode_event(&closed)),
            r#"{"version":1,"type":"seat_closed","seat_id":"s","reason":"expired"}"#
        );
    }

    #[test]
    fn agrees_with_the_gateway_about_every_message() {
        use serde_json::Value;

        // The gateway's voice_sfu_test.exs writes the requests and reads the rest.
        let shared: Value =
            serde_json::from_str(include_str!("../tests/fixtures/gateway_messages.json")).unwrap();
        for message in shared["requests"].as_array().unwrap() {
            let (id, _) = decode(message.to_string().as_bytes()).expect("a readable request");
            assert_eq!(message["id"], id);
        }

        let (seat, other) = ("CQkJCQkJCQkJCQkJCQkJCQ", "AAAAAAAAAAAAAAAAAAAAAA");
        let place = |seat: &str, slot| Place {
            seat_id: seat.into(),
            slot,
        };
        let expires_at = 1_800_000_060_000;
        let replies = [
            Reply::Answer {
                seat_id: seat.into(),
                expires_at,
                sdp: "v=0\r\n".into(),
                hears: vec![place(other, Some(15))],
                heard_by: vec![place(other, Some(0)), place("_____________________w", None)],
            },
            Reply::Restarted {
                sdp: "v=0\r\n".into(),
            },
            Reply::Renewed { expires_at },
            Reply::Done,
            Reply::Done,
            Reply::Health {
                seats: 3,
                connected: 2,
                rooms: 1,
                max_seats: 64,
            },
            Reply::Refused {
                code: Refusal::Unknown,
            },
        ];
        let ids = [0, 1, 2, 3, 4, 5, 9_007_199_254_740_991];
        let json = |frame: Vec<u8>| serde_json::from_slice::<Value>(&frame[4..]).unwrap();
        let replies = ids.iter().zip(&replies);
        let replies: Vec<_> = replies.map(|(id, r)| json(encode_reply(*id, r))).collect();
        assert_eq!(shared["replies"], Value::from(replies));

        let refusals = [
            Refusal::Grant,
            Refusal::Ended,
            Refusal::Offer,
            Refusal::Limit,
            Refusal::Unsynced,
            Refusal::Unknown,
        ];
        assert_eq!(shared["refusals"], serde_json::to_value(refusals).unwrap());

        let seat_id = || seat.to_owned();
        let closed = |reason| Event::SeatClosed {
            seat_id: seat_id(),
            reason,
        };
        let events = [
            Event::Hello {
                seats: vec![seat_id()],
            },
            Event::Connected { seat_id: seat_id() },
            Event::Speaking {
                seat_id: seat_id(),
                speaking: true,
            },
            Event::Slot {
                seat_id: seat_id(),
                speaker_id: other.into(),
                slot: 15,
            },
            closed(Reason::Expired),
            closed(Reason::Media),
            closed(Reason::Unconfirmed),
        ];
        let events: Vec<_> = events.iter().map(|e| json(encode_event(e))).collect();
        assert_eq!(shared["events"], Value::from(events));
    }
}
