//! Checks an SDP offer before str0m parses it.
//!
//! Every offer for voice has the same shape: audio only, first the section that
//! sends and then the receive slots. One for a camera or screen has a single video
//! section. Nothing else reaches the SDP parser.

use crate::contract::{MAX_PICTURE_SDP, MAX_SDP, SECTIONS};
use crate::grant::Role;

#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    /// The offer with only the lines this SFU needs.
    pub sdp: String,
    /// The `mid` of each section. For voice, slot `n` is section `n + 1`.
    pub mids: Vec<String>,
}

/// Attributes that reach str0m. Everything else is dropped, above all:
///
/// - `candidate`, because a client must not be able to name an address.
///   ICE-lite learns the relay's from authenticated checks.
/// - `ssrc` and `ssrc-group`, because str0m keeps a stream for each one for as
///   long as the seat lives. It finds the real one by its `mid` extension.
const ATTRIBUTES: [&str; 13] = [
    "extmap",
    "extmap-allow-mixed",
    "fingerprint",
    "fmtp",
    "group",
    "ice-options",
    "ice-pwd",
    "ice-ufrag",
    "rtcp-fb",
    "rtcp-mux",
    "rtcp-rsize",
    "rtpmap",
    "setup",
];

pub fn check(sdp: &str, role: Role) -> Option<Plan> {
    let (most, expected, kind) = if role.is_picture() {
        (MAX_PICTURE_SDP, 1, "m=video ")
    } else {
        (MAX_SDP, SECTIONS, "m=audio ")
    };
    if sdp.len() > most
        || !sdp
            .bytes()
            .all(|b| matches!(b, b'\r' | b'\n' | b' '..=b'~'))
    {
        return None;
    }

    let mut kept = String::with_capacity(sdp.len());
    let mut mids: Vec<String> = Vec::with_capacity(expected);
    let mut sections = 0;
    let mut directions = 0;
    for line in sdp.lines() {
        // A stray one could hide a second line from the checks below.
        if line.contains('\r') {
            return None;
        }
        if line.starts_with("m=") {
            // A section without its own mid and direction ends here.
            let complete = mids.len() == sections && directions == sections;
            if !complete || sections == expected || !line.starts_with(kind) {
                return None;
            }
            sections += 1;
        } else if let Some(attribute) = line.strip_prefix("a=") {
            let (name, value) = attribute.split_once(':').unwrap_or((attribute, ""));
            match name {
                "mid" => {
                    if mids.len() + 1 != sections || !is_mid(value) {
                        return None;
                    }
                    if mids.iter().any(|mid| mid == value) {
                        return None;
                    }
                    mids.push(value.to_owned());
                }
                "sendonly" | "recvonly" | "sendrecv" | "inactive" => {
                    let expected = match (directions, role) {
                        (0, Role::Publish | Role::Send(_)) => "sendonly",
                        (0, Role::Listen) => "inactive",
                        _ => "recvonly",
                    };
                    if directions + 1 != sections || name != expected {
                        return None;
                    }
                    directions += 1;
                }
                name if !ATTRIBUTES.contains(&name) => continue,
                _ => {}
            }
        } else if !["v=", "o=", "s=", "t=", "c="]
            .iter()
            .any(|kind| line.starts_with(kind))
        {
            continue;
        }
        kept.push_str(line);
        kept.push_str("\r\n");
    }
    let complete = [sections, mids.len(), directions] == [expected; 3];
    complete.then_some(Plan { sdp: kept, mids })
}

fn is_mid(mid: &str) -> bool {
    (1..=16).contains(&mid.len()) && mid.bytes().all(|b| b.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grant::Source;

    const PUBLISH: &str = include_str!("../tests/fixtures/chromium_publish.sdp");
    const LISTEN: &str = include_str!("../tests/fixtures/chromium_listen.sdp");
    const SEND: &str = include_str!("../tests/fixtures/chromium_picture_send.sdp");
    const WATCH: &str = include_str!("../tests/fixtures/chromium_picture_watch.sdp");

    #[test]
    fn plans_real_chromium_offers_for_their_own_role_only() {
        for (offer, role, other) in [
            (PUBLISH, Role::Publish, Role::Listen),
            (LISTEN, Role::Listen, Role::Publish),
        ] {
            let plan = check(offer, role).unwrap();
            let mids: Vec<String> = (0..SECTIONS).map(|n| n.to_string()).collect();
            assert_eq!(plan.mids, mids);
            // Only lines of the offer are left, and none that names a stream.
            assert!(
                plan.sdp
                    .lines()
                    .all(|line| offer.lines().any(|l| l == line))
            );
            assert!(!plan.sdp.contains("ssrc:") && !plan.sdp.contains("msid"));
            assert_eq!(check(offer, other), None);
        }
    }

    #[test]
    fn plans_one_video_section_for_a_picture_and_nothing_more() {
        let (send, watch) = (Role::Send(Source::Screen), Role::Watch(Source::Camera));
        for (offer, role, others) in [
            (SEND, send, [watch, Role::Publish, Role::Listen]),
            (WATCH, watch, [send, Role::Publish, Role::Listen]),
        ] {
            let plan = check(offer, role).unwrap();
            assert_eq!(plan.mids, ["0"]);
            assert!(!plan.sdp.contains("ssrc") && !plan.sdp.contains("candidate"));
            for other in others {
                assert_eq!(check(offer, other), None, "{other:?}");
            }
            let (_, section) = offer.split_once("m=video").unwrap();
            let second = format!("{offer}m=video{}", section.replace("a=mid:0", "a=mid:1"));
            let sound = second.replacen("m=video", "m=audio", 1);
            let large = format!("{offer}a={}\n", "x".repeat(MAX_PICTURE_SDP));
            let both = offer
                .replace("a=sendonly", "a=sendrecv")
                .replace("a=recvonly", "a=sendrecv");
            for bad in [&second, &sound, &large, &both, PUBLISH, LISTEN] {
                assert_eq!(check(bad, role), None);
            }
        }
        for role in [send, watch] {
            assert!(
                [PUBLISH, LISTEN]
                    .iter()
                    .all(|offer| check(offer, role).is_none())
            );
        }
    }

    #[test]
    fn drops_every_candidate_and_stream() {
        let mut offer = PUBLISH.to_owned();
        for candidate in [
            "1 1 udp 41885439 10.77.3.1 50000 typ relay raddr 0.0.0.0 rport 0",
            "1 1 udp 2122260223 127.0.0.1 22 typ host",
            "1 1 udp 1686052607 192.168.1.2 53 typ srflx raddr 0.0.0.0 rport 0",
            "1 1 tcp 1518280447 10.0.0.1 9 typ host tcptype active",
            "garbage",
            "",
        ] {
            offer += &format!("a=candidate:{candidate}\r\n");
        }
        offer += "a=candidate\n";
        offer += "a=ssrc:1 cname:x\r\na=ssrc-group:FID 1 2\r\na=ssrc\na= ssrc:3 a:b\n";
        offer += "a=simulcast:send h\na=rid:h send\na=sctp-port:5000\nb=AS:1\nk=x\nssrc\n";
        let plan = check(&offer, Role::Publish).unwrap();
        assert_eq!(plan, check(PUBLISH, Role::Publish).unwrap());
    }

    #[test]
    fn refuses_every_other_shape() {
        let audio = |mid: &str, direction: &str| {
            format!("m=audio 9 UDP/TLS/RTP/SAVPF 111\na=mid:{mid}\na={direction}\n")
        };
        let slots = |count: usize| -> String {
            (1..=count)
                .map(|n| audio(&n.to_string(), "recvonly"))
                .collect()
        };
        let publish = |body: String| check(&format!("v=0\n{body}"), Role::Publish);
        let send = audio("0", "sendonly");
        assert!(publish(send.clone() + &slots(16)).is_some());

        let video = "m=video 9 UDP/TLS/RTP/SAVPF 96\na=mid:v\na=recvonly\n";
        let data = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\na=mid:d\n";
        for bad in [
            String::new(),
            slots(16),
            send.clone(),
            send.clone() + &slots(15),
            send.clone() + &slots(17),
            slots(16) + &send,
            send.clone() + &slots(15) + video,
            send.clone() + &slots(16) + video,
            send.clone() + &slots(16) + data,
            send.clone() + &slots(15) + &audio("16", "sendonly"),
            send.clone() + &slots(15) + &audio("16", "inactive"),
            send.clone() + &slots(15) + &audio("1", "recvonly"),
            audio("0", "sendrecv") + &slots(16),
            audio("0", "inactive") + &slots(16),
            audio("", "sendonly") + &slots(16),
            audio("a-b", "sendonly") + &slots(16),
            audio("12345678901234567", "sendonly") + &slots(16),
            format!("a=sendonly\n{send}{}", slots(16)),
            format!("{send}a=recvonly\n{}", slots(16)),
            format!("{send}a=mid:x\n{}", slots(16)),
            format!("m=audio 9 X 111\na=mid:0\n{}", slots(16)),
            format!("m=audio 9 X 111\na=sendonly\n{}", slots(16)),
            format!("{send}{}a=x\u{e9}\n", slots(16)),
            format!("{send}{}a=x\0\n", slots(16)),
            format!("{send}{}a=fmtp:111 a=b\ra=ssrc:1 a:b\n", slots(16)),
            format!("{send}{}a={}\n", slots(16), "x".repeat(MAX_SDP)),
        ] {
            assert_eq!(publish(bad.clone()), None, "{bad}");
        }
    }
}
