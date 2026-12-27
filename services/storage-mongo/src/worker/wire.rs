use super::{digest, Failure, Reply};
use serde::{
    de::{DeserializeOwned, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::{value::RawValue, Value};
use std::{
    cell::RefCell,
    fmt,
    io::{self, Read, Write},
    time::{Duration, Instant},
};

const MAX_FRAME: usize = 12 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) struct Digest(pub [u8; 32]);

impl<'de> Deserialize<'de> for Digest {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(input)?;
        digest(&raw)
            .map(Self)
            .ok_or_else(|| D::Error::custom("invalid digest"))
    }
}

// A present JSON null is not the same as an omitted field. Optional command
// arguments must have the exact documented scalar type when they are supplied.
pub(super) fn optional_non_null<'de, D, T>(input: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(input).map(Some)
}

/// One operation on the wire. Use `request!` to implement it.
pub(super) trait Request: DeserializeOwned {
    const OP: &'static str;
    const OPTIONAL: &'static [&'static str];
    /// A valid request with a value for every field, including optional ones.
    fn example() -> Value;
    /// `None` for anything but exactly this operation with its own fields.
    fn parse(body: &[u8]) -> Option<Self>;
}

/// Names a request's operation and optional fields, and gives an example for
/// the tests that send every command. Fields inside a list or object are
/// written as `channels.forum`.
macro_rules! request {
    ($type:ident, $op:literal, optional: $optional:expr, example: $example:tt) => {
        impl $crate::worker::wire::Request for $type {
            const OP: &'static str = $op;
            const OPTIONAL: &'static [&'static str] = &$optional;

            fn example() -> serde_json::Value {
                let mut example = serde_json::json!($example);
                example["op"] = serde_json::json!($op);
                example
            }

            fn parse(body: &[u8]) -> Option<Self> {
                #[derive(serde::Deserialize)]
                #[serde(tag = "op", deny_unknown_fields)]
                enum Tagged {
                    #[serde(rename = $op)]
                    Request($type),
                }
                let Tagged::Request(request) = serde_json::from_slice(body).ok()?;
                Some(request)
            }
        }
    };
}
pub(super) use request;

/// Find the operation without judging the rest of the request. The command's
/// own parser reads the whole body again and refuses a repeated operation.
fn operation(body: &[u8]) -> Option<String> {
    struct Find<'a>(&'a RefCell<Option<String>>);

    impl<'de> Visitor<'de> for Find<'_> {
        type Value = ();

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a command")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut fields: A) -> Result<(), A::Error> {
            while let Some(name) = fields.next_key::<String>()? {
                if name == "op" {
                    self.0.replace(Some(fields.next_value()?));
                    return Ok(());
                }
                fields.next_value::<IgnoredAny>()?;
            }
            Ok(())
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<(), A::Error> {
            self.0.replace(items.next_element()?);
            Ok(())
        }
    }

    let found = RefCell::new(None);
    // Stopping at the operation leaves input behind, which is an error here.
    let _ = serde_json::Deserializer::from_slice(body).deserialize_any(Find(&found));
    found.into_inner()
}

/// For a gateway that sends no deadline. It gives up after five seconds.
const DEFAULT_WITHIN: Duration = Duration::from_millis(4_750);
const MAX_WITHIN_MS: u32 = 60_000;

/// The time that the gateway still has for a command, and the command itself:
/// `{"within_ms":4200,"command":{"op":"ping"}}`. A bare command has the default.
fn timed(body: &[u8]) -> Option<(Duration, &[u8])> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Timed<'a> {
        within_ms: u32,
        #[serde(borrow)]
        command: &'a RawValue,
    }

    if !body.starts_with(br#"{"within_ms":"#) {
        return Some((DEFAULT_WITHIN, body));
    }
    let Timed { within_ms, command } = serde_json::from_slice(body).ok()?;
    (1..=MAX_WITHIN_MS).contains(&within_ms).then(|| {
        (
            Duration::from_millis(within_ms.into()),
            command.get().as_bytes(),
        )
    })
}

pub(super) fn serve(
    mut input: impl Read,
    mut output: impl Write,
    mut dispatch: impl FnMut(Duration, &str, &[u8]) -> Reply,
) -> io::Result<()> {
    // One request in flight, no unsolicited replies or output before a frame.
    loop {
        let mut header = [0_u8; 4];
        if input.read(&mut header[..1])? == 0 {
            return Ok(());
        }
        // The caller's time runs while a long frame is read and parsed.
        let arrived = Instant::now();
        input.read_exact(&mut header[1..])?;
        let len = u32::from_be_bytes(header) as usize;
        if !(1..=MAX_FRAME).contains(&len) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut body = vec![0; len];
        input.read_exact(&mut body)?;
        let result = timed(&body)
            .and_then(|(within, command)| Some((within, operation(command)?, command)))
            .ok_or(Failure::Invalid)
            .and_then(|(within, op, command)| {
                dispatch(within.saturating_sub(arrived.elapsed()), &op, command)
            })
            .unwrap_or_else(Failure::reply);
        let bytes = serde_json::to_vec(&result)?;
        if bytes.len() > MAX_FRAME {
            return Err(io::ErrorKind::InvalidData.into());
        }
        output.write_all(&(bytes.len() as u32).to_be_bytes())?;
        output.write_all(&bytes)?;
        output.flush()?;
    }
}

#[cfg(test)]
pub(super) mod testing {
    use super::{super::commands, operation, Request};

    pub(in crate::worker) fn parse<C: Request>(body: impl ToString) -> Option<C> {
        C::parse(body.to_string().as_bytes())
    }

    /// Whether some command accepts these fields.
    pub(in crate::worker) fn accepted(body: impl ToString) -> bool {
        let body = body.to_string();
        operation(body.as_bytes()).is_some_and(|op| {
            commands().any(|command| command.op == op && (command.accepts)(body.as_bytes()))
        })
    }
}

#[cfg(test)]
mod strict;

#[cfg(test)]
mod tests {
    use super::{
        testing::{accepted, parse},
        *,
    };
    use crate::attempt::Attempt;
    use crate::worker::{
        catalog::{Channels, ReplaceChannels},
        chat_commands::HistoryPage,
        dispatch::offline,
        host::Settings,
        moderation_commands::{ApplyTimeout, Timeouts},
        ownership::{ConsentOwnership, Ownership, TransferOwnership},
        roles_ops::{ReplaceRoles, Roles},
        session::{Join, Resume},
    };
    use intercord_storage::admission::Method;
    use serde_json::json;

    #[test]
    fn rejects_malformed_or_ambiguous_commands() {
        let good = json!({"op":"join","member":"member","discord_id":"1","proof":"a".repeat(64),
            "expires":5,"session":"b".repeat(64),"revision":0});
        assert!(matches!(
            parse::<Join>(good.clone()),
            Some(Join {
                invite: Method::Direct,
                discord_id: Some(discord_id),
                ..
            }) if discord_id == "1"
        ));
        let mut maximum = good.clone();
        maximum["discord_id"] = json!("18446744073709551615");
        assert!(matches!(
            parse::<Join>(maximum),
            Some(Join {
                discord_id: Some(discord_id),
                ..
            }) if discord_id == "18446744073709551615"
        ));
        for (key, bad) in [
            ("invite", Value::Null),
            ("invite", json!("")),
            ("discord_id", Value::Null),
            ("discord_id", json!(1)),
            ("discord_id", json!(true)),
            ("discord_id", json!("")),
            ("discord_id", json!("0")),
            ("discord_id", json!("01")),
            ("discord_id", json!("-1")),
            ("discord_id", json!("+1")),
            ("discord_id", json!(" 1")),
            ("discord_id", json!("1 ")),
            ("discord_id", json!("1a")),
            ("discord_id", json!("100000000000000000000")),
            ("discord_id", json!("18446744073709551616")),
            ("proof", json!("A".repeat(64))),
            ("revision", json!(true)),
            ("op", json!("resume")),
            ("origin", json!("https://other.test")),
        ] {
            let mut cmd = good.clone();
            cmd[key] = bad;
            assert!(!accepted(cmd), "accepted invalid field {key}");
        }
        let mut missing = good.clone();
        missing.as_object_mut().unwrap().remove("discord_id");
        assert!(matches!(
            parse::<Join>(missing),
            Some(Join {
                discord_id: None,
                ..
            })
        ));
        let resume = json!({"op":"resume","member":"member","proof":"a".repeat(64),
            "expires":5,"session":"b".repeat(64)});
        assert!(matches!(
            parse::<Resume>(resume.clone()),
            Some(Resume {
                discord_id: None,
                ..
            })
        ));
        let mut resume_with_id = resume;
        resume_with_id["discord_id"] = json!("1");
        assert!(matches!(
            parse::<Resume>(resume_with_id),
            Some(Resume {
                discord_id: Some(discord_id),
                ..
            }) if discord_id == "1"
        ));
        let mut unknown = good;
        unknown["extra"] = json!(true);
        assert!(!accepted(unknown));
        for input in [
            r#"{"op":"ping","extra":0}"#,
            r#"{"op":"ping","op":"ping"}"#,
            r#"{"op":"resume","member":"member","discord_id":"1","discord_id":"2","proof":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","expires":5,"session":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}"#,
        ] {
            assert!(!accepted(input));
        }
        let transfer = json!({"op":"transfer_ownership","session":"b".repeat(64),
            "target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "target_generation":1,
            "revision":0});
        assert!(matches!(
            parse::<TransferOwnership>(transfer.clone()),
            Some(TransferOwnership {
                target_generation: 1,
                revision: 0,
                ..
            })
        ));
        let mut duplicate = transfer;
        duplicate["unknown"] = json!(true);
        assert!(!accepted(duplicate));
        let ownership = json!({"op":"ownership","session":"b".repeat(64)});
        assert!(matches!(
            parse::<Ownership>(ownership),
            Some(Ownership { .. })
        ));
        assert!(matches!(
            parse::<Settings>(json!({"op":"settings"})),
            Some(Settings {})
        ));
        let roles = json!({"op":"roles","session":"b".repeat(64)});
        assert!(matches!(parse::<Roles>(roles), Some(Roles { .. })));
        let channels = json!({"op":"channels","session":"b".repeat(64)});
        assert!(matches!(parse::<Channels>(channels), Some(Channels { .. })));
        let replacement = json!({"op":"replace_channels","session":"b".repeat(64),"revision":0,
            "channels":[{"id":"general","name":"general","type":"text","parentId":null,
                "position":0,"topic":null,"slowmode":0,"overwrites":[]} ]});
        assert!(matches!(
            parse::<ReplaceChannels>(replacement),
            Some(ReplaceChannels { .. })
        ));
        let replacement = json!({"op":"replace_roles","session":"b".repeat(64),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
        assert!(matches!(
            parse::<ReplaceRoles>(replacement),
            Some(ReplaceRoles { .. })
        ));
        let consent = json!({"op":"consent_ownership","session":"b".repeat(64),"revision":0});
        assert!(matches!(
            parse::<ConsentOwnership>(consent.clone()),
            Some(ConsentOwnership { revision: 0, .. })
        ));
        let mut duplicate = consent;
        duplicate["unknown"] = json!(true);
        assert!(!accepted(duplicate));

        let page = json!({"op":"history_page","session":"b".repeat(64),"channel":"general"});
        assert!(matches!(
            parse::<HistoryPage>(page.clone()),
            Some(HistoryPage { before: None, .. })
        ));
        let mut page_with_cursor = page.clone();
        page_with_cursor["before"] = json!(50);
        assert!(matches!(
            parse::<HistoryPage>(page_with_cursor),
            Some(HistoryPage {
                before: Some(50),
                ..
            })
        ));
        for bad in [
            Value::Null,
            json!(0),
            json!(-1),
            json!("50"),
            json!(true),
            json!(1.5),
        ] {
            let mut command = page.clone();
            command["before"] = bad;
            assert!(!accepted(command));
        }
        let mut extra = page.clone();
        extra["unknown"] = json!(true);
        assert!(!accepted(extra));
        assert!(!accepted(
            r#"{"op":"history_page","session":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","channel":"general","before":1,"before":2}"#
        ));
        let timeout = json!({
            "op":"apply_timeout","session":"b".repeat(64),
            "target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "target_generation":1,"duration_seconds":60,"request_id":"req-1"
        });
        assert!(matches!(
            parse::<ApplyTimeout>(timeout.clone()),
            Some(ApplyTimeout {
                target_generation: 1,
                duration_seconds: 60,
                ..
            })
        ));
        for (key, bad) in [
            ("target", json!(1)),
            ("target_generation", json!("1")),
            ("target_generation", json!(1.5)),
            ("duration_seconds", json!(true)),
            ("request_id", json!(null)),
            ("session", json!("A".repeat(64))),
        ] {
            let mut cmd = timeout.clone();
            cmd[key] = bad;
            assert!(!accepted(cmd), "accepted invalid timeout field {key}");
        }
        for missing in [
            "target",
            "target_generation",
            "duration_seconds",
            "request_id",
        ] {
            let mut cmd = timeout.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(!accepted(cmd), "accepted missing timeout field {missing}");
        }
        let mut extra = timeout;
        extra["extra"] = json!(true);
        assert!(!accepted(extra));
        assert!(matches!(
            parse::<Timeouts>(json!({"op":"timeouts","session":"b".repeat(64)})),
            Some(Timeouts { .. })
        ));
        assert!(!accepted(
            json!({"op":"timeouts","session":"b".repeat(64),"extra":true})
        ));
    }

    #[test]
    fn missing_discord_id_reaches_dispatch_as_none() {
        let payload =
            json!({"op":"resume","member":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "proof":"a".repeat(64),"expires":5,"session":"b".repeat(64)})
            .to_string();
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend(payload.as_bytes());
        let mut replies = vec![];
        let mut dispatched = None;
        serve(bytes.as_slice(), &mut replies, |_, op, body| {
            assert_eq!(op, "resume");
            let Resume { discord_id, .. } = Resume::parse(body).unwrap();
            dispatched = Some(discord_id);
            Ok(json!({"ok":true}))
        })
        .unwrap();
        assert_eq!(dispatched, Some(None));
        let mut input = replies.as_slice();
        let mut header = [0; 4];
        input.read_exact(&mut header).unwrap();
        let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
        assert_eq!(
            serde_json::from_slice::<Value>(frame).unwrap(),
            json!({"ok": true})
        );
        assert!(tail.is_empty());
    }

    #[test]
    fn malformed_discord_id_is_rejected_before_the_handler() {
        let payload =
            json!({"op":"resume","member":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "discord_id":"01","proof":"a".repeat(64),"expires":5,"session":"b".repeat(64)})
            .to_string();
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend(payload.as_bytes());
        let mut replies = vec![];
        offline(|worker| {
            serve(bytes.as_slice(), &mut replies, |within, op, body| {
                worker.dispatch(&Attempt::within(within), op, body)
            })
            .unwrap();
        });
        let mut input = replies.as_slice();
        let mut header = [0; 4];
        input.read_exact(&mut header).unwrap();
        let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
        assert_eq!(
            serde_json::from_slice::<Value>(frame).unwrap(),
            json!({"ok": false, "error": "invalid"})
        );
        assert!(tail.is_empty());
    }

    #[test]
    fn packet_four_is_bounded_and_bad_json_does_not_desynchronize() {
        let mut bytes = vec![];
        for payload in [r#"{"op":"ping"}"#, "?", r#"{"op":"ping"}"#] {
            bytes.extend((payload.len() as u32).to_be_bytes());
            bytes.extend(payload.as_bytes());
        }
        let mut replies = vec![];
        serve(bytes.as_slice(), &mut replies, |_, _, _| {
            Ok(json!({"ok":true}))
        })
        .unwrap();
        let mut input = replies.as_slice();
        for ok in [true, false, true] {
            let mut header = [0; 4];
            input.read_exact(&mut header).unwrap();
            let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
            assert_eq!(serde_json::from_slice::<Value>(frame).unwrap()["ok"], ok);
            input = tail;
        }
        assert!(input.is_empty());
        for bad in [vec![0, 0], vec![0, 0, 0, 1], vec![0, 0, 64, 1]] {
            assert!(serve(bad.as_slice(), vec![], |_, _, _| unreachable!()).is_err());
        }
    }

    #[test]
    fn reading_a_command_takes_from_its_time() {
        struct Slow<'a>(&'a [u8]);
        impl Read for Slow<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                std::thread::sleep(Duration::from_millis(20));
                self.0.read(buffer)
            }
        }
        for (within, left) in [(5_000, 4_000..4_961), (30, 0..1)] {
            let body = format!(r#"{{"within_ms":{within},"command":{{"op":"ping"}}}}"#);
            let mut bytes = (body.len() as u32).to_be_bytes().to_vec();
            bytes.extend(body.as_bytes());
            let mut found = None;
            serve(Slow(&bytes), vec![], |within, _, _| {
                found = Some(within.as_millis());
                Ok(json!({"ok":true}))
            })
            .unwrap();
            assert!(left.contains(&found.unwrap()), "{found:?} of {within}");
        }
    }

    #[test]
    fn a_command_may_carry_the_time_that_is_left() {
        let ping = br#"{"op":"ping"}"#.as_slice();
        assert_eq!(timed(ping), Some((DEFAULT_WITHIN, ping)));
        assert_eq!(
            timed(br#"{"within_ms":1200,"command":{"op":"ping"}}"#),
            Some((Duration::from_millis(1_200), ping))
        );
        for bad in [
            r#"{"within_ms":0,"command":{"op":"ping"}}"#,
            r#"{"within_ms":60001,"command":{"op":"ping"}}"#,
            r#"{"within_ms":-1,"command":{"op":"ping"}}"#,
            r#"{"within_ms":1.5,"command":{"op":"ping"}}"#,
            r#"{"within_ms":"5","command":{"op":"ping"}}"#,
            r#"{"within_ms":5,"within_ms":5,"command":{"op":"ping"}}"#,
            r#"{"within_ms":5,"command":{"op":"ping"},"extra":1}"#,
            r#"{"within_ms":5}"#,
        ] {
            assert_eq!(timed(bad.as_bytes()), None, "{bad}");
        }
        // A command cannot carry its own time next to its fields.
        assert!(!accepted(r#"{"op":"ping","within_ms":5}"#));
    }
}
