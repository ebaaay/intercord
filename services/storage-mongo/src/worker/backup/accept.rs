//! `--accept-problems`: which problems a community may have when it is restored.
//!
//! Only things that are gone, where the worker goes on without them and nobody
//! can do more than before, and only if the backup itself names them. Everything
//! else stays refused, also a problem that a later version of the check adds: a
//! row that the worker cannot read, a row that contradicts another one, and every
//! hole that the check notices in the members, bans, roles, invites or the audit
//! history, because it can hide that somebody lost a right. Where a hole and
//! something harmless look the same, it is a hole.
use crate::worker::verify::survey::Problems;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const ACCEPTED: &[(&str, &str)] = &[
    // The message stays and says that its file cannot be opened.
    ("attachments", "files that are missing"),
    // Not the newest ones of a channel, see `NEWEST_MESSAGES`.
    ("messages", "messages that are missing"),
    ("messages", "channels with a gap between messages"),
    ("message_reactions", "reactions to a message that is gone"),
    // These only recognize a request that is sent again.
    ("nonces", "messages without a receipt"),
    ("nonces", "deletions without a receipt"),
    ("attachment_nonces", "uploads without a receipt"),
    ("forum_nonces", "forum writes without a receipt"),
    // Nothing reads it yet, and `audit` has the same writes.
    ("outbox", "forum writes that are missing"),
];

const MISSING: &str = "attachments: files that are missing";
/// `--backup` saves none of these files, so all of them are missing afterwards.
const NOT_SAVED: [&str; 3] = [
    MISSING,
    "attachments: files that are damaged or not private",
    "attachments: files that cannot be opened or read",
];
/// A restore makes every index anew.
const INDEX: &str = ": a needed index is missing or wrong";

/// Whether a backup can be restored.
pub(super) enum Judged {
    Sound,
    /// Only with these problems, and only if the operator repeats this code.
    Accept(Problems, String),
    /// Because of these problems, or because the backup itself is damaged.
    Refused(Vec<String>),
}

/// The problems as the report prints them, and how often each was found.
pub(super) fn by_name(problems: &Problems) -> BTreeMap<String, u64> {
    let named = problems.iter();
    let named = named.map(|((place, what), count)| (format!("{place}: {what}"), *count));
    named.collect()
}

/// Whether this can be the name of a problem, and so be printed.
pub(super) fn words(text: &str) -> bool {
    text.len() <= 200 && text.bytes().all(|byte| matches!(byte, b' '..=b'~'))
}

/// `manifest` is the checksum of a manifest that says that there were problems,
/// and `named` are those that it names. Each must still be there, and no other.
/// The code stands for that backup and for the problems that this version sees.
pub(super) fn judge(
    manifest: &str,
    named: &BTreeMap<String, u64>,
    problems: &Problems,
    holes: Vec<(&'static str, &'static str)>,
) -> Judged {
    let seen = by_name(problems);
    let mut then = BTreeMap::new();
    for (problem, count) in named
        .iter()
        .filter(|(problem, _)| !problem.ends_with(INDEX))
    {
        let not_saved = NOT_SAVED.contains(&problem.as_str());
        let problem = if not_saved { MISSING } else { problem };
        let sum: &mut u64 = then.entry(problem.to_owned()).or_default();
        *sum = sum.saturating_add(*count);
    }
    let mut refused: BTreeSet<_> = then.keys().chain(seen.keys()).cloned().collect();
    refused.retain(|problem| then.get(problem) != seen.get(problem));
    let never = problems
        .keys()
        .filter(|problem| !ACCEPTED.contains(problem));
    let never = never.chain(&holes);
    refused.extend(never.map(|(place, what)| format!("{place}: {what}")));
    if named.is_empty() {
        refused.insert("backup: problems that it does not name".into());
    }
    if !refused.is_empty() {
        return Judged::Refused(refused.into_iter().collect());
    }
    let mut code = Sha256::new_with_prefix(manifest);
    for (problem, count) in &seen {
        code.update(format!("{problem}: {count}\n"));
    }
    let code = hex::encode(&code.finalize()[..4]);
    Judged::Accept(problems.clone(), code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::verify::survey::NEWEST_MESSAGES;

    #[test]
    fn the_code_is_for_one_backup_and_its_problems() {
        let code = |manifest: &str, problems: &[(&'static str, &'static str, u64)]| {
            let problems = problems
                .iter()
                .map(|(place, what, n)| ((*place, *what), *n));
            let problems = problems.collect();
            match judge(manifest, &by_name(&problems), &problems, vec![]) {
                Judged::Accept(_, code) => Some(code),
                _ => None,
            }
        };
        let (place, what) = ACCEPTED[0];
        let one = code("a", &[(place, what, 1)]).unwrap();
        assert_eq!(one.len(), 8);
        assert_eq!(code("a", &[(place, what, 1)]), Some(one.clone()));
        for other in [
            code("b", &[(place, what, 1)]),
            code("a", &[(place, what, 2)]),
        ] {
            assert!(other.is_some_and(|other| other != one));
        }
        // The same words about something else, and the end of a channel.
        for (place, refused) in [("members", what), ("messages", NEWEST_MESSAGES)] {
            assert_eq!(code("a", &[(place, what, 1), (place, refused, 1)]), None);
        }
    }

    #[test]
    fn a_backup_names_every_problem() {
        let gone: Problems = [(ACCEPTED[0], 3)].into();
        let index = format!("messages{INDEX}");
        let index = index.as_str();
        let accepted = |named: &[(&str, u64)], problems: &Problems, holes| {
            let named = named.iter().map(|(name, n)| ((*name).to_owned(), *n));
            matches!(
                judge("a", &named.collect(), problems, holes),
                Judged::Accept(..)
            )
        };
        let [missing, damaged, closed] = NOT_SAVED;
        let named = [(missing, 1), (damaged, 1), (closed, 1), (index, 1)];
        assert!(accepted(&named, &gone, vec![]));
        assert!(accepted(&[(index, 1)], &Problems::new(), vec![]));
        for named in [
            &[][..],
            &[(index, 1)],
            &[(missing, 2)],
            &[(missing, 3), ("invites: the collection is missing", 1)],
        ] {
            assert!(!accepted(named, &gone, vec![]), "{named:?}");
        }
        assert!(!accepted(&[], &Problems::new(), vec![]));
        assert!(!accepted(&named, &gone, vec![("audit", "a hole")]));
        assert!(words(missing) && !words("a\u{1b}[2J") && !words(&"a".repeat(201)));
    }
}
