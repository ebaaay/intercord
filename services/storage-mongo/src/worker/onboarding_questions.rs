//! The questions of onboarding: what they may say and how a save changes them.
use super::{
    custom_emoji,
    message_reactions::Emoji,
    onboarding::{channel_ids, unique, View},
    wire::optional_non_null,
    ClientSession, Failure, MongoResult, Store,
};
use crate::display::displayable;
use mongodb::bson::doc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const MAX_PROMPTS: usize = 3;
const MAX_OPTIONS: usize = 10;
const MAX_TITLE: usize = 100;
const MAX_OPTION_TITLE: usize = 50;
const MAX_DESCRIPTION: usize = 100;

/// The number of an emoji of the community, or a Unicode emoji.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
enum Mark {
    Custom(i64),
    Unicode(String),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Choice {
    pub(super) id: i64,
    title: String,
    description: Option<String>,
    emoji: Option<Mark>,
    pub(super) channels: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Question {
    id: i64,
    /// Discord's number: several buttons or one menu.
    kind: i32,
    title: String,
    pub(super) single: bool,
    required: bool,
    /// Whether it is asked when somebody joins, and not only found later.
    joining: bool,
    pub(super) options: Vec<Choice>,
}

impl Question {
    /// The same question without its numbers.
    fn unnumbered(&self) -> Self {
        let mut plain = self.clone();
        plain.id = 0;
        plain.options.iter_mut().for_each(|option| option.id = 0);
        plain
    }
}

/// Every number in them, of the questions and of their options.
fn numbers(questions: &[Question]) -> Vec<i64> {
    let options = questions.iter().flat_map(|one| &one.options);
    let options = options.map(|option| option.id);
    questions.iter().map(|one| one.id).chain(options).collect()
}

pub(super) fn valid(questions: &[Question]) -> bool {
    let numbers = numbers(questions);
    questions.len() <= MAX_PROMPTS
        && numbers.iter().all(|id| *id > 0)
        && unique(numbers.iter())
        && questions.iter().all(|one| {
            matches!(one.kind, 0 | 1)
                && displayable(&one.title, MAX_TITLE)
                && (1..=MAX_OPTIONS).contains(&one.options.len())
                && one.options.iter().all(Choice::valid)
        })
}

impl Choice {
    fn valid(&self) -> bool {
        let text = self.description.as_ref();
        displayable(&self.title, MAX_OPTION_TITLE)
            && text.is_none_or(|text| displayable(text, MAX_DESCRIPTION))
            && channel_ids(&self.channels)
            && match &self.emoji {
                None => true,
                Some(Mark::Custom(id)) => *id > 0,
                Some(Mark::Unicode(emoji)) => Emoji::stored(&doc! {"emoji": emoji}).is_ok(),
            }
    }
}

/// The name of each custom emoji, and whether it moves.
pub(super) type Emojis = HashMap<i64, (String, bool)>;

impl Store<'_> {
    pub(super) fn emoji_names(&self, session: &mut ClientSession) -> MongoResult<Emojis> {
        let found = self.emojis(session)?.into_iter();
        Ok(found
            .map(|one| (one.id, (one.name, one.animated)))
            .collect())
    }
}

/// Discord's form of it, which names only what the reader may hear of.
pub(super) fn shown(questions: &[Question], view: &View<'_>, emojis: &Emojis) -> Value {
    let option = |option: &Choice| {
        let mut value = json!({
            "id": option.id.to_string(), "title": option.title,
            "description": option.description, "role_ids": [],
            "channel_ids": view.wire(&option.channels),
        });
        let emoji = match &option.emoji {
            Some(Mark::Unicode(emoji)) => Some((Value::Null, emoji, false)),
            // One that was deleted is left out.
            Some(Mark::Custom(id)) => emojis
                .get(id)
                .map(|(name, animated)| (json!(id.to_string()), name, *animated)),
            None => None,
        };
        if let Some((id, name, animated)) = emoji {
            value["emoji"] = json!({"id": id, "name": name, "animated": animated});
        }
        value
    };
    let question = |one: &Question| {
        json!({
            "id": one.id.to_string(), "type": one.kind, "title": one.title,
            "single_select": one.single, "required": one.required, "in_onboarding": one.joining,
            "options": one.options.iter().map(option).collect::<Vec<_>>(),
        })
    };
    questions.iter().map(question).collect()
}

/// An option as Discord's `PUT` takes it. Without a known `id` it is new.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NewOption {
    #[serde(default, deserialize_with = "optional_non_null")]
    id: Option<String>,
    title: String,
    #[serde(default)]
    description: Option<String>,
    channel_ids: Vec<String>,
    /// Only for Discord's form. An answer gives no role.
    #[serde(default)]
    role_ids: Vec<String>,
    #[serde(default)]
    emoji_id: Option<String>,
    #[serde(default)]
    emoji_name: Option<String>,
    #[serde(default)]
    emoji_animated: Option<bool>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NewQuestion {
    #[serde(default, deserialize_with = "optional_non_null")]
    id: Option<String>,
    #[serde(rename = "type")]
    kind: i32,
    title: String,
    single_select: bool,
    required: bool,
    in_onboarding: bool,
    options: Vec<NewOption>,
}

/// Whether the IDs are numbers and name everything once.
pub(super) fn well_formed(sent: &[NewQuestion]) -> bool {
    let ids = |ids: Vec<&String>| {
        let digits =
            |id: &&String| (1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit());
        ids.iter().all(digits) && unique(ids.iter())
    };
    let options = sent.iter().flat_map(|one| &one.options);
    sent.len() <= MAX_PROMPTS
        && sent.iter().all(|one| one.options.len() <= MAX_OPTIONS)
        && ids(sent.iter().filter_map(|one| one.id.as_ref()).collect())
        && ids(options.filter_map(|one| one.id.as_ref()).collect())
}

fn mark(option: &NewOption, emojis: &Emojis) -> Option<Option<Mark>> {
    let animated = option.emoji_animated;
    match (&option.emoji_id, &option.emoji_name) {
        (Some(id), name) => {
            let id = id
                .parse()
                .ok()
                .filter(|known: &i64| known.to_string() == *id)?;
            let (now, moves) = emojis.get(&id)?;
            let same = name.as_ref().is_none_or(|name| name == now)
                && animated.is_none_or(|animated| animated == *moves);
            same.then_some(Some(Mark::Custom(id)))
        }
        (None, Some(name)) if animated != Some(true) => {
            let emoji = Emoji::parse(name)?;
            Some(Some(Mark::Unicode(emoji.as_str().to_owned())))
        }
        (None, None) if animated != Some(true) => Some(None),
        _ => None,
    }
}

/// The number of something known, or zero.
fn known(id: &Option<String>, numbers: impl IntoIterator<Item = i64>) -> i64 {
    let mut numbers = numbers.into_iter();
    let found = id
        .as_ref()
        .and_then(|id| numbers.find(|one| one.to_string() == *id));
    found.unwrap_or(0)
}

/// Give what came without a known number that of its equal among `old`, if the
/// request names it nowhere. So a repeated save does not make everything new.
fn adopt<T: Clone>(
    sent: &mut [T],
    old: &[T],
    id: impl Fn(&T) -> i64,
    alike: impl Fn(&T, &T) -> bool,
) {
    let mut taken: HashSet<_> = sent.iter().map(&id).collect();
    for one in sent.iter_mut().filter(|one| id(one) == 0) {
        if let Some(equal) = old
            .iter()
            .find(|old| !taken.contains(&id(old)) && alike(one, old))
        {
            taken.insert(id(equal));
            *one = equal.clone();
        }
    }
}

/// The questions after a save, where zero stands for a number still to come.
pub(super) fn changed(
    sent: &[NewQuestion],
    before: &[Question],
    view: &View<'_>,
    emojis: &Emojis,
) -> Result<Vec<Question>, Failure> {
    let mut questions = Vec::new();
    for one in sent {
        let old = before.iter().find(|old| Some(old.id.to_string()) == one.id);
        let old_options = old.map_or(&[][..], |old| &old.options);
        let mut options = Vec::new();
        for option in &one.options {
            let channels = view.open_ones(&option.channel_ids)?;
            if channels.is_empty() || !option.role_ids.is_empty() {
                return Err(Failure::Invalid);
            }
            options.push(Choice {
                id: known(&option.id, old_options.iter().map(|old| old.id)),
                title: option.title.clone(),
                // Discord's own example has an empty one.
                description: option.description.clone().filter(|text| !text.is_empty()),
                emoji: mark(option, emojis).ok_or(Failure::Invalid)?,
                channels,
            });
        }
        let alike = |new: &Choice, old: &Choice| {
            *new == Choice {
                id: 0,
                ..old.clone()
            }
        };
        adopt(&mut options, old_options, |option| option.id, alike);
        questions.push(Question {
            id: old.map_or(0, |old| old.id),
            kind: one.kind,
            title: one.title.clone(),
            single: one.single_select,
            required: one.required,
            joining: one.in_onboarding,
            options,
        });
    }
    let alike = |new: &Question, old: &Question| new.unnumbered() == old.unnumbered();
    adopt(&mut questions, before, |one| one.id, alike);
    Ok(questions)
}

/// Number what is new.
pub(super) fn numbered(mut questions: Vec<Question>) -> MongoResult<Vec<Question>> {
    let mut used: HashSet<_> = numbers(&questions).into_iter().collect();
    for question in &mut questions {
        let options = question.options.iter_mut().map(|option| &mut option.id);
        for id in options.chain([&mut question.id]).filter(|id| **id == 0) {
            while !used.insert(*id) {
                *id = custom_emoji::new_id()?;
            }
        }
    }
    Ok(questions)
}
