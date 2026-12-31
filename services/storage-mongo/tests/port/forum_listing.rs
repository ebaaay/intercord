//! Forum lists: filters, order and cursors.
use super::*;

fn legacy_forum_cursor(cursor: &str) -> String {
    let bytes = hex::decode(cursor.strip_prefix("vfc1.").expect("vfc1 cursor")).unwrap();
    assert!(bytes.len() >= 2);
    let mut legacy = vec![bytes[0]];
    legacy.extend_from_slice(&bytes[2..]);
    format!("vfc1.{}", hex::encode(legacy))
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_listing_filters_sorts_and_binds_cursors() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "forum-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "forum-member", Some(0)))["revision"] == 1);
    let tags = forum_tags(&[
        ("bug", "Bug", false, false),
        ("help", "Help", false, false),
        ("question", "Question", false, false),
    ]);
    assert_eq!(
        port.send(replace_channels(
            "forum-owner",
            0,
            forum_channels("Listing guidelines.", tags)
        )),
        json!({"ok":true,"revision":1})
    );

    let thread_ids_for = |port: &mut Port, requests: &[(&str, &str, &[&str])]| -> Vec<String> {
        requests
            .iter()
            .map(|(nonce, title, tags)| {
                let response = port.send(forum_post(
                    "forum-member",
                    "help",
                    nonce,
                    title,
                    tags,
                    &format!("body for {title}"),
                ));
                assert_eq!(response["ok"], true, "post {nonce}: {response}");
                response["thread"]["id"].as_str().unwrap().to_owned()
            })
            .collect()
    };

    let mut ids = thread_ids_for(
        &mut port,
        &[
            ("p1", "Alpha", &["bug"]),
            ("p2", "Bravo", &["help"]),
            ("p3", "Charlie", &["bug", "help"]),
        ],
    );
    let t1 = ids.remove(0);
    let t2 = ids.remove(0);
    let t3 = ids.remove(0);

    // Pinning t2 moves it to the front of every list regardless of sort.
    assert_eq!(
        port.send(forum_update(
            "forum-owner",
            &t2,
            &test_nonce(),
            Some(true),
            None,
            None,
        ))["thread"]["pinned"],
        true
    );
    let later = thread_ids_for(
        &mut port,
        &[("p4", "Delta", &["bug"]), ("p5", "Echo", &["help"])],
    );
    let t4 = later[0].clone();
    let t5 = later[1].clone();
    assert_eq!(
        port.send(forum_update(
            "forum-owner",
            &t3,
            &test_nonce(),
            None,
            None,
            Some(true),
        ))["thread"]["archived"],
        true
    );
    let tail = thread_ids_for(&mut port, &[("p6", "Foxtrot", &["bug"])]);
    let t6 = tail[0].clone();
    let numbers = [&t1, &t2, &t3, &t4, &t5, &t6].map(|id| number(&json!(id)));
    assert!(numbers.is_sorted_by(|left, right| *left + 1 < *right));
    let latest = port.send(forum_reply(
        "forum-member",
        &t1,
        &test_nonce(),
        "Latest activity.",
    ));
    let last = number(&latest["message"]["id"]);
    assert!(last > numbers[5] + 1);
    let second_starter = format!("fmsg-{}", numbers[1] + 1);

    // Default latest order is pinned-first, then activity descending, with
    // archived posts omitted and each summary carrying its starter.
    let default = port.send(forum_list("forum-member", "help"));
    assert_eq!(
        thread_ids(&default),
        vec![t2.clone(), t1.clone(), t6.clone(), t5.clone(), t4.clone()]
    );
    assert_eq!(default["nextCursor"], Value::Null);
    assert_eq!(default["threads"][0]["starter"]["id"], second_starter);
    assert_eq!(
        default["threads"][1]["starter"]["content"],
        "body for Alpha"
    );
    assert!(default["threads"]
        .as_array()
        .unwrap()
        .iter()
        .all(|thread| thread["thread"]["id"] != t3));
    assert_eq!(default["replay"], false);
    let explicit_open = port.send(forum_list_archived(
        "forum-member",
        "help",
        false,
        None,
        None,
    ));
    assert_eq!(thread_ids(&explicit_open), thread_ids(&default));
    assert_eq!(explicit_open["threads"][0]["starter"]["id"], second_starter);

    // Explicit created order keeps pinned first and sorts the rest by created.
    let created = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        Some("created"),
        None,
        None,
    ));
    assert_eq!(
        thread_ids(&created),
        vec![t2.clone(), t6.clone(), t5.clone(), t4.clone(), t1.clone()]
    );
    assert_eq!(created["nextCursor"], Value::Null);

    // Keyset pagination never repeats or skips rows across pages.
    for (sort, expected_pages) in [
        (
            "latest",
            vec![
                vec![t2.clone(), t1.clone()],
                vec![t6.clone(), t5.clone()],
                vec![t4.clone()],
            ],
        ),
        (
            "created",
            vec![
                vec![t2.clone(), t6.clone()],
                vec![t5.clone(), t4.clone()],
                vec![t1.clone()],
            ],
        ),
    ] {
        let mut cursor: Option<String> = None;
        let mut seen: Vec<String> = Vec::new();
        for expected in &expected_pages {
            let page = port.send(forum_list_page(
                "forum-member",
                "help",
                None,
                Some(sort),
                Some(2),
                cursor.as_deref(),
            ));
            assert_eq!(&thread_ids(&page), expected, "sort {sort}");
            seen.extend(thread_ids(&page));
            cursor = page["nextCursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        assert!(cursor.is_none(), "sort {sort} must terminate");
        assert_eq!(seen.len(), 5);
        let mut unique = seen.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), 5);
    }

    // Tag filters narrow the same ordering and reject unknown tags.
    let bug_page = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("bug"),
        None,
        Some(2),
        None,
    ));
    assert_eq!(thread_ids(&bug_page), vec![t1.clone(), t6.clone()]);
    let bug_cursor = bug_page["nextCursor"].as_str().unwrap().to_owned();
    let bug_next = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("bug"),
        None,
        Some(2),
        Some(&bug_cursor),
    ));
    assert_eq!(thread_ids(&bug_next), vec![t4.clone()]);
    assert_eq!(bug_next["nextCursor"], Value::Null);
    let help_list = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("help"),
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&help_list), vec![t2.clone(), t5.clone()]);
    let empty = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("question"),
        None,
        None,
        None,
    ));
    assert_eq!(empty["threads"], json!([]));
    assert_eq!(empty["nextCursor"], Value::Null);
    port.reject(
        forum_list_page("forum-member", "help", Some("missing"), None, None, None),
        "invalid",
    );

    // A cursor is bound to its channel, sort, and tag filter.
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("help"),
            None,
            Some(2),
            Some(&bug_cursor),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            None,
            None,
            Some(2),
            Some(&bug_cursor),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("bug"),
            Some("created"),
            Some(2),
            Some(&bug_cursor),
        ),
        "invalid",
    );
    let tampered = bug_cursor.replace("68656c70", "68656c6c");
    assert_ne!(tampered, bug_cursor);
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("bug"),
            None,
            Some(2),
            Some(&tampered),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("bug"),
            None,
            Some(2),
            Some("vfc1.00"),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page("forum-member", "help", None, None, Some(0), None),
        "invalid",
    );
    port.reject(
        forum_list_page("forum-member", "help", None, None, Some(51), None),
        "invalid",
    );
    port.reject(
        forum_list_page("forum-member", "help", None, Some("oldest"), None, None),
        "invalid",
    );

    // Archived threads stay readable by exact detail. Only moderators can
    // discover them with the archived list filter; ordinary members remain
    // denied, and cursors cannot cross the open/archive boundary.
    let archived_detail = port.send(forum_thread("forum-member", &t3));
    assert_eq!(archived_detail["thread"]["id"], t3);
    assert_eq!(archived_detail["thread"]["archived"], true);
    let archived_list = port.send(forum_list_archived("forum-owner", "help", true, None, None));
    assert_eq!(thread_ids(&archived_list), vec![t3.clone()]);
    assert_eq!(archived_list["threads"][0]["thread"]["archived"], true);
    port.reject(
        forum_list_archived("forum-member", "help", true, None, None),
        "denied",
    );
    let open_cursor = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        None,
        Some(1),
        None,
    ));
    let open_cursor = open_cursor["nextCursor"].as_str().unwrap().to_owned();
    port.reject(
        forum_list_archived("forum-owner", "help", true, Some(1), Some(&open_cursor)),
        "invalid",
    );
    // Cursors issued before the flags byte are still accepted for open
    // public lists and produce the same page as the current encoding.
    let current_second = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        None,
        Some(1),
        Some(&open_cursor),
    ));
    let legacy_open = legacy_forum_cursor(&open_cursor);
    let legacy_second = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        None,
        Some(1),
        Some(&legacy_open),
    ));
    assert_eq!(legacy_second, current_second);
    port.reject(
        forum_list_archived("forum-owner", "help", true, Some(1), Some(&legacy_open)),
        "invalid",
    );
    assert_eq!(
        port.send(forum_list("forum-member", "general")),
        json!({"ok":true, "threads":[], "nextCursor":null, "replay":false}),
    );
    port.reject(forum_list("forum-member", "missing"), "denied");
    port.reject(forum_thread("forum-member", "thread-0"), "invalid");
    port.reject(forum_thread("forum-member", "thread-999"), "not_found");
    assert_eq!(counter_next(&fixture.database()), last);
}
