//! The channel catalog.
use super::*;

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn owner_can_replace_channel_catalog_and_restart_preserves_it() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "catalog-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "catalog-member", Some(0)))["revision"] == 1);

    let initial = port.send(json!({"op":"channels","session":hash("catalog-owner")}));
    assert_eq!(initial["revision"], 0);
    assert_eq!(initial["channels"].as_array().unwrap().len(), 1);

    let replacement = json!({
        "op":"replace_channels","session":hash("catalog-owner"),"revision":0,
        "channels":[
            {"id":"news","name":"News","type":"category","parentId":null,
             "position":0,"topic":null,"slowmode":0,"overwrites":[]},
            {"id":"announcements","name":"announcements","type":"announcement","parentId":"news",
             "position":1,"topic":"Official updates","slowmode":30,"overwrites":[]},
            {"id":"chat","name":"chat","type":"text","parentId":null,
             "position":2,"topic":"Open discussion","slowmode":30,"overwrites":[]},
            {"id":"general","name":"general","type":"text","parentId":null,
             "position":3,"topic":"Community chat","slowmode":0,"overwrites":[]}
        ]
    });
    assert_eq!(port.send(replacement), json!({"ok":true,"revision":1}));

    let role_update = json!({
        "op":"replace_roles","session":hash("catalog-owner"),"revision":1,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,"permissions":"2048"}
        ],
        "assignments":[],
        "channels":[{"id":"chat","overwrites":[]}]
    });
    assert_eq!(port.send(role_update), json!({"ok":true,"revision":2}));
    let catalog = port.send(json!({"op":"channels","session":hash("catalog-owner")}));
    assert_eq!(catalog["revision"], 2);
    assert_eq!(catalog["channels"][0]["id"], "news");
    assert_eq!(catalog["channels"][2]["topic"], "Open discussion");
    assert_eq!(catalog["channels"][2]["slowmode"], 30);

    let mut chat_post = post("catalog-owner", "chat message");
    chat_post["channel"] = json!("chat");
    chat_post["nonce"] = json!("chat-message");
    assert_eq!(port.send(chat_post)["ok"], true);
    let chat_history =
        port.send(json!({"op":"history","session":hash("catalog-owner"),"channel":"chat"}));
    assert_eq!(chat_history["messages"].as_array().unwrap().len(), 1);
    let mut member_chat = post("catalog-member", "member chat");
    member_chat["channel"] = json!("chat");
    member_chat["nonce"] = json!("member-chat");
    assert_eq!(port.send(member_chat)["ok"], true);
    let mut member_retry = post("catalog-member", "member chat again");
    member_retry["channel"] = json!("chat");
    member_retry["nonce"] = json!("member-chat-second");
    assert_eq!(
        port.send(member_retry),
        json!({"ok":false,"error":"rate_limited"})
    );
    port.reject(
        json!({
            "op":"replace_channels","session":hash("catalog-member"),"revision":2,
            "channels":[{"id":"chat","name":"chat","type":"text","parentId":null,
                         "position":0,"topic":"Open discussion","slowmode":0,"overwrites":[]}]
        }),
        "denied",
    );

    drop(port);
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "catalog-owner-restart", None))["active"] == true);
    let persisted = port.send(json!({"op":"channels","session":hash("catalog-owner-restart")}));
    assert_eq!(persisted["revision"], 2);
    assert_eq!(persisted["channels"][0]["id"], "news");
    assert_eq!(persisted["channels"][1]["type"], "announcement");
    assert_eq!(persisted["channels"][1]["slowmode"], 30);

    let removal = json!({
        "op":"replace_channels","session":hash("catalog-owner-restart"),"revision":2,
        "channels":[
            {"id":"news","name":"News","type":"category","parentId":null,
             "position":0,"topic":null,"slowmode":0,"overwrites":[]},
            {"id":"chat","name":"chat","type":"text","parentId":null,
             "position":1,"topic":"Open discussion","slowmode":30,"overwrites":[]},
            {"id":"general","name":"general","type":"text","parentId":null,
             "position":2,"topic":"Community chat","slowmode":0,"overwrites":[]}
        ]
    });
    assert_eq!(port.send(removal), json!({"ok":true,"revision":3}));
    drop(port);
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "catalog-owner-tombstone-restart", None))["active"] == true);
    let tombstone = fixture
        .database()
        .collection::<Document>("channel_tombstones")
        .find_one(doc! {"_id.channel":"announcements"})
        .run()
        .unwrap()
        .unwrap();
    assert_eq!(tombstone.get_i64("revision").unwrap(), 3);
    port.reject(
        json!({
            "op":"replace_channels","session":hash("catalog-owner-tombstone-restart"),"revision":3,
            "channels":[
                {"id":"news","name":"News","type":"category","parentId":null,
                 "position":0,"topic":null,"slowmode":0,"overwrites":[]},
                {"id":"announcements","name":"announcements","type":"announcement",
                 "parentId":"news","position":1,"topic":"Official updates","slowmode":30,
                 "overwrites":[]},
                {"id":"chat","name":"chat","type":"text","parentId":null,
                 "position":2,"topic":"Open discussion","slowmode":30,"overwrites":[]},
                {"id":"general","name":"general","type":"text","parentId":null,
                 "position":3,"topic":"Community chat","slowmode":0,"overwrites":[]}
            ]
        }),
        "conflict",
    );
}
