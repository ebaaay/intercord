//! Sends the same requests to the parser before and after the split and
//! compares the answers. Removed by the next commit.
use super::{legacy, strict};
use serde_json::{json, Value};

/// The reply frames, and whether the request reached dispatch.
fn answers(body: &str) -> [(Vec<u8>, bool); 2] {
    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
    frame.extend(body.as_bytes());
    let mut old = (vec![], false);
    let mut new = (vec![], false);
    legacy::serve(frame.as_slice(), &mut old.0, |_| {
        old.1 = true;
        Ok(json!({"ok":true}))
    })
    .unwrap();
    super::serve(frame.as_slice(), &mut new.0, |_| {
        new.1 = true;
        Ok(json!({"ok":true}))
    })
    .unwrap();
    [old, new]
}

/// Whether both parsers accepted the request, after checking that they agree.
fn same(body: &str) -> bool {
    let [old, new] = answers(body);
    assert_eq!(old, new, "{body}");
    new.1
}

#[test]
fn both_parsers_give_the_same_answers() {
    let (mut accepted, mut refused) = (0, 0);
    let mut check = |body: String| {
        if same(&body) {
            accepted += 1;
        } else {
            refused += 1;
        }
    };
    for (op, mut command, _) in strict::samples() {
        command["op"] = json!(op);
        check(command.to_string());
        let mut found = vec![];
        strict::objects(&command, String::new(), &mut found);
        for at in found {
            let fields = command.pointer(&at).unwrap().as_object().unwrap().clone();
            let with = |object: Value| {
                let mut body = command.clone();
                *body.pointer_mut(&at).unwrap() = object;
                body
            };
            let mut extra = fields.clone();
            extra.insert("unexpected".into(), json!(true));
            check(with(Value::Object(extra)).to_string());
            // Serde also reads a struct from its values in order.
            check(with(fields.values().cloned().collect()).to_string());
            for (field, value) in &fields {
                let text = Value::Object(fields.clone()).to_string();
                let twice = text.replacen('{', &format!("{{{}:{value},", json!(field)), 1);
                check(with(json!("@")).to_string().replace("\"@\"", &twice));
                let mut missing = fields.clone();
                missing.remove(field);
                check(with(Value::Object(missing)).to_string());
                for other in [
                    Value::Null,
                    json!(true),
                    json!(0),
                    json!(1),
                    json!(-1),
                    json!(1.5),
                    json!(51),
                    json!(u64::MAX),
                    json!(""),
                    json!("1"),
                    json!("x"),
                    json!("listen"),
                    json!("a".repeat(64)),
                    json!("A".repeat(64)),
                    json!([]),
                    json!(["x"]),
                    json!([1]),
                    json!({}),
                    json!({"x":1}),
                ] {
                    let mut changed = fields.clone();
                    changed.insert(field.clone(), other);
                    check(with(Value::Object(changed)).to_string());
                }
            }
        }
        // The whole command as a list: the operation, then its fields in the
        // order in which the command declares them.
        for order in orders(op, &command) {
            check(order.to_string());
        }
    }
    for body in [
        "{}",
        "[]",
        "null",
        "1",
        "\"ping\"",
        r#"{"op":null}"#,
        r#"{"op":"?"}"#,
        r#"["ping"]"#,
        r#"["ping",1]"#,
        r#"{"op":0}"#,
        r#"["auth"]"#,
    ] {
        check(body.to_owned());
    }
    println!("{accepted} accepted and {refused} refused by both");
    assert!(accepted > 500 && refused > 3000);
}

fn orders(op: &str, command: &Value) -> Vec<Value> {
    let declared = include_str!("legacy.rs");
    let rename = format!("rename = \"{op}\")]\n");
    let start = match declared.find(&rename) {
        Some(at) => at + rename.len(),
        None => {
            let name = op[..1].to_uppercase() + &op[1..];
            declared.find(&format!("\n    {name} {{")).unwrap() + 1
        }
    };
    let end = declared[start..]
        .find("\n    }")
        .map_or(start, |at| start + at);
    let mut list = vec![json!(op)];
    let mut rename = None;
    if !matches!(op, "ping" | "settings") {
        for line in declared[start..end].lines().skip(1).map(str::trim) {
            if let Some(name) = line.strip_prefix("#[serde(rename = \"") {
                rename = name.split('"').next();
            } else if !line.starts_with('#') {
                let name = rename.take().unwrap_or(line.split(':').next().unwrap());
                list.push(command[name].clone());
            }
        }
    }
    let mut longer = list.clone();
    longer.push(json!(true));
    let shorter = list[..list.len() - 1].to_vec();
    [list, longer, shorter].map(Value::Array).to_vec()
}
