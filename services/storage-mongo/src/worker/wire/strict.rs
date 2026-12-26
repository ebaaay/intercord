//! Every command refuses an unknown field, a repeated field and a missing
//! required field, in the command itself and in each object inside it. The
//! commands and their examples come from the features' own registrations.
use super::testing::accepted;
use crate::worker::commands;
use serde_json::{json, Value};

/// The JSON pointer of every object in a command, the command itself first.
pub(super) fn objects(value: &Value, at: String, found: &mut Vec<String>) {
    match value {
        Value::Object(fields) => {
            found.push(at.clone());
            for (name, field) in fields {
                objects(field, format!("{at}/{name}"), found);
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                objects(item, format!("{at}/{index}"), found);
            }
        }
        _ => {}
    }
}

/// The name used in the optional lists: `/channels/0/forum` + `tags` is
/// `channels.forum.tags`.
fn field_name(at: &str, field: &str) -> String {
    at.split('/')
        .chain([field])
        .filter(|part| !part.is_empty() && part.parse::<usize>().is_err())
        .collect::<Vec<_>>()
        .join(".")
}

#[test]
fn every_command_refuses_unknown_repeated_and_missing_fields() {
    for registered in commands() {
        let (op, optional) = (registered.op, registered.optional);
        let command = (registered.example)();
        assert!(accepted(&command), "refused a valid {op}");

        let mut found = vec![];
        objects(&command, String::new(), &mut found);
        for at in found {
            let fields = command.pointer(&at).unwrap().as_object().unwrap().clone();

            let mut extra = command.clone();
            extra.pointer_mut(&at).unwrap()["unexpected"] = json!(true);
            assert!(
                !accepted(&extra),
                "{op} accepted an unknown field at {at:?}"
            );

            for (field, value) in &fields {
                let name = field_name(&at, field);

                // A map cannot hold one key twice, so splice the text.
                let twice = Value::Object(fields.clone()).to_string().replacen(
                    '{',
                    &format!("{{{}:{value},", json!(field)),
                    1,
                );
                let mut body = command.clone();
                *body.pointer_mut(&at).unwrap() = json!("@twice");
                assert!(
                    !accepted(body.to_string().replace("\"@twice\"", &twice)),
                    "{op} accepted {name} twice"
                );

                let mut missing = command.clone();
                let object = missing.pointer_mut(&at).unwrap().as_object_mut().unwrap();
                object.remove(field);
                assert_eq!(
                    accepted(&missing),
                    optional.contains(&name.as_str()),
                    "{op} without {name}"
                );
            }
        }
    }
}

/// A misspelt entry in `optional` would otherwise go unnoticed.
#[test]
fn optional_fields_exist_in_the_example() {
    for command in commands() {
        let example = (command.example)();
        let mut found = vec![];
        objects(&example, String::new(), &mut found);
        let fields = found
            .iter()
            .flat_map(|at| {
                let object = example.pointer(at).unwrap().as_object().unwrap();
                object.keys().map(|field| field_name(at, field))
            })
            .collect::<Vec<_>>();
        for name in command.optional {
            assert!(
                fields.iter().any(|field| field == name),
                "{} {name}",
                command.op
            );
        }
    }
}
