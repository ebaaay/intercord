//! The user name, display name and picture ID that a member's own sign-in told
//! the community. All of it is text from outside, and none of it decides
//! anything: the Discord user ID does. A row belongs to one generation of a
//! membership and goes when that membership ends.
use super::{
    chat::exact_key, corrupt, dispatch::Feature, rows, schema::optional, verify::survey::read,
    wire::optional_non_null,
};
use crate::{attempt::Attempt, run_transaction, Store};
use intercord_storage::admission::Member;
use mongodb::{
    bson::{doc, Document},
    error::Result as MongoResult,
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

const PROFILES: &str = "member_profiles";

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    collections: &[optional(PROFILES, read::member_profiles)],
};

/// The gateway sends the fields that the sign-in service signed, and no others.
/// A missing field says that the person has none that can be shown.
#[derive(Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Profile {
    #[serde(default, deserialize_with = "optional_non_null")]
    username: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    global_name: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    avatar: Option<String>,
}

type Fits = fn(&str) -> bool;

fn valid_username(value: &str) -> bool {
    (2..=32).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'.')
}

/// Whether a character shows nothing: white space, U+2800 (the empty Braille
/// pattern) and Unicode's `Default_Ignorable_Code_Point`. The same set as in the
/// sign-in service.
pub(super) fn blank(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{2800}' | '\u{3164}' | '\u{feff}' | '\u{ffa0}'
        )
        || matches!(c, '\u{115f}'..='\u{1160}' | '\u{17b4}'..='\u{17b5}' | '\u{180b}'..='\u{180f}')
        || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}')
        || matches!(c, '\u{fe00}'..='\u{fe0f}' | '\u{fff0}'..='\u{fff8}' | '\u{1bca0}'..='\u{1bca3}')
        || matches!(c, '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{e0fff}')
}

/// Discord's limit, no control, direction or line break characters, and at
/// least one character that shows.
fn valid_global_name(value: &str) -> bool {
    let hidden = |c: char| {
        c.is_control()
            || matches!(
                c,
                '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}' | '\u{2029}'
            )
            || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    value.chars().count() <= 32 && !value.chars().all(blank) && !value.chars().any(hidden)
}

/// Only Discord's ID of a picture, never an address or a file.
fn valid_avatar(value: &str) -> bool {
    let hash = value.strip_prefix("a_").unwrap_or(value);
    hash.len() == 32 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl Profile {
    /// A bot has only the name that the owner gave it.
    pub(super) fn of_bot(name: &str) -> Self {
        Self {
            global_name: Some(name.to_owned()),
            ..Self::default()
        }
    }

    fn fields(&self) -> [(&'static str, &Option<String>, Fits); 3] {
        [
            ("username", &self.username, valid_username),
            ("global_name", &self.global_name, valid_global_name),
            ("avatar", &self.avatar, valid_avatar),
        ]
    }

    pub(super) fn valid(&self) -> bool {
        self.fields()
            .iter()
            .all(|(_, value, fits)| value.as_deref().is_none_or(fits))
    }

    /// Set what there is on a person, in the directory or in Discord's shape.
    pub(super) fn show(&self, person: &mut Value) {
        for (field, value, _) in self.fields() {
            if let Some(value) = value {
                person[field] = json!(value);
            }
        }
    }

    fn row(&self, id: Document, generation: i64) -> Document {
        let mut row = doc! { "_id": id, "generation": generation };
        for (field, value, _) in self.fields() {
            if let Some(value) = value {
                row.insert(field, value);
            }
        }
        row
    }

    pub(super) fn from_row(row: &Document) -> MongoResult<(i64, Self)> {
        let text = |field: &str| {
            row.get(field)
                .map(|value| value.as_str().map(str::to_owned).ok_or_else(corrupt))
                .transpose()
        };
        let profile = Self {
            username: text("username")?,
            global_name: text("global_name")?,
            avatar: text("avatar")?,
        };
        let present = profile.fields().iter().filter(|f| f.1.is_some()).count();
        if row.len() != 2 + present || !profile.valid() {
            return Err(corrupt());
        }
        let generation = row.get_i64("generation").map_err(|_| corrupt())?;
        Ok((generation, profile))
    }
}

impl Store<'_> {
    /// Keep what this sign-in told about an active member, in the transaction
    /// that found them active. Without a profile, what is kept stays.
    pub(super) fn keep_profile(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
        profile: Option<&Profile>,
    ) -> MongoResult<()> {
        let Some(profile) = profile else {
            return Ok(());
        };
        let id = rows::member_key(member);
        let wanted = (*profile != Profile::default()).then(|| profile.row(id.clone(), generation));
        if self.read(session, PROFILES, id.clone())? == wanted {
            return Ok(());
        }
        // A departure that commits meanwhile finds no row to delete, so without
        // this shared write the row could outlive the membership.
        self.departure_fence(session)?;
        let profiles = self.db.collection::<Document>(PROFILES);
        match wanted {
            Some(row) => {
                profiles
                    .replace_one(doc! { "_id": id }, row)
                    .upsert(true)
                    .session(session)
                    .run()?;
            }
            None => {
                profiles
                    .delete_one(doc! { "_id": id })
                    .session(session)
                    .run()?;
            }
        }
        Ok(())
    }

    pub(super) fn forget_profile(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(PROFILES)
            .delete_one(doc! { "_id": rows::member_key(member) })
            .session(session)
            .run()?;
        Ok(())
    }

    /// Delete the rows of memberships that have ended. A departure does that
    /// itself, but a worker from before profiles leaves them behind.
    pub(super) fn forget_ended_profiles(&self, deadline: &Attempt) -> MongoResult<()> {
        let ours = rows::of_community(self.scope);
        let profiles = self.db.collection::<Document>(PROFILES);
        // Without a row there is nothing to do, and nothing to commit.
        if profiles.find_one(ours.clone()).run()?.is_none() {
            return Ok(());
        }
        let ids = |rows: &[Document]| {
            let ids = rows.iter().filter_map(|row| row.get("_id").cloned());
            ids.collect::<Vec<_>>()
        };
        let mut session = self.client.start_session().run()?;
        run_transaction(&self.db, &mut session, deadline, |session| {
            let mut found = profiles.find(ours.clone()).session(&mut *session).run()?;
            let mut ended = found.iter(session).collect::<MongoResult<Vec<_>>>()?;
            let members = self.db.collection::<Document>("members");
            let query = members.find(doc! {"_id": {"$in": ids(&ended)}, "active": true});
            let mut active = query.session(&mut *session).run()?;
            for member in active.iter(session) {
                let (member, same) = (member?, ["_id", "generation"]);
                ended.retain(|row| same.iter().any(|f| row.get(f) != member.get(f)));
            }
            if !ended.is_empty() {
                self.departure_fence(session)?;
                let delete = profiles.delete_many(doc! {"_id": {"$in": ids(&ended)}});
                delete.session(session).run()?;
            }
            Ok(())
        })
    }

    /// The stored profiles with these keys, by member and with their generation.
    pub(super) fn profiles(
        &self,
        session: &mut ClientSession,
        keys: Vec<Document>,
    ) -> MongoResult<HashMap<String, (i64, Profile)>> {
        let mut cursor = self
            .db
            .collection::<Document>(PROFILES)
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        let mut profiles = HashMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let id = row
                .get_document("_id")
                .and_then(|key| key.get_str("member"))
                .map_err(|_| corrupt())?;
            let member = Member {
                scope: self.scope,
                id,
            };
            exact_key(&row, rows::member_key(member))?;
            // One row that no client could show costs only that name, not the
            // whole answer. `intercord-mongo --verify` reports it.
            if let Ok(profile) = Profile::from_row(&row) {
                profiles.insert(id.to_owned(), profile);
            }
        }
        Ok(profiles)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accepted(fields: Value) -> bool {
        serde_json::from_value::<Profile>(fields).is_ok_and(|profile| profile.valid())
    }

    #[test]
    fn a_profile_holds_only_what_fits() {
        let hex = "0123456789abcdef0123456789abcdef";
        assert!(accepted(json!({})) && !accepted(json!({ "global_name": null })));
        for name in ["a", &"x".repeat(32), &"\u{1f642}".repeat(32), "A\u{200d}B"] {
            assert!(accepted(json!({ "global_name": name })), "{name:?}");
        }
        for name in [
            "",
            " ",
            &"x".repeat(33),
            "A\nn",
            "A\u{85}n",
            "\u{61c}A",
            "\u{200e}A",
            "\u{200f}A",
            "A\u{2028}",
            "A\u{2029}",
            "A\u{202e}",
            "\u{2066}A",
            "\u{2069}A",
            // Nothing of these shows.
            "\u{2800}",
            "\u{2800} \u{a0}",
            "\u{200b}\u{200d}",
            "\u{3164}",
            "\u{e0001}",
        ] {
            assert!(!accepted(json!({ "global_name": name })), "{name:?}");
        }
        assert!(accepted(json!({ "username": "a.b_9" })));
        for username in ["a", "Ann", "a b", "a-b", &"a".repeat(33)] {
            assert!(!accepted(json!({ "username": username })), "{username}");
        }
        assert!(accepted(json!({ "avatar": format!("a_{hex}") })));
        for avatar in [&hex[1..], &hex.to_uppercase(), "https://example.test/a.png"] {
            assert!(!accepted(json!({ "avatar": avatar })), "{avatar}");
        }
    }
}
