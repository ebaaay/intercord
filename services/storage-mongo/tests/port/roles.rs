//! Roles, assignments and overwrites.
use super::*;

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_roles_update_permissions_atomically() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "role-a", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&b, "role-b", Some(0)))["revision"] == 1);

    // Only the current ownership row member can replace roles.
    let denied = role_replace("role-b", 0, json!([]), json!([]));
    port.reject(denied, "denied");

    let owner_assignments = json!([{"member":a,"generation":1,"roleIds":["writer"]}]);
    assert_eq!(
        port.send(role_replace(
            "role-a",
            0,
            owner_assignments.clone(),
            json!([])
        )),
        json!({"ok":true,"revision":1})
    );
    port.reject(post("role-b", "denied"), "denied");
    assert!(port.send(post("role-a", "allowed"))["ok"] == true);
    let roles = port.send(json!({"op":"roles","session":hash("role-a")}));
    assert_eq!(roles["revision"], 1);
    assert_eq!(roles["effectivePermissions"][0]["canSend"], true);

    // A per-member allow overwrite grants send without assigning the role.
    let member_allow = json!([{"type":"member","id":b,"generation":1,"allow":"2048","deny":"0"}]);
    assert_eq!(
        port.send(role_replace("role-a", 1, owner_assignments, member_allow)),
        json!({"ok":true,"revision":2})
    );
    let allowed = port.send(post("role-b", "member allowed"));
    assert!(allowed["ok"] == true && allowed["replay"] == false);
    port.reject(json!({"op":"roles","session":hash("role-b")}), "denied");
    let channels = port.send(json!({"op":"channels","session":hash("role-b")}));
    assert_eq!(channels["revision"], 2);
    assert_eq!(channels["channels"][0]["canSend"], true);

    // Recreate the worker while MongoDB keeps running. In-memory grants are
    // lost, but durable roles and member overwrites must still enforce.
    drop(port);
    let mut port = Port::start(&fixture);
    port.reject(history("role-a"), "unauthorized");
    assert!(port.send(proof(&a, "role-a-restart", None))["active"] == true);
    assert!(port.send(proof(&b, "role-b-restart", None))["active"] == true);
    port.reject(
        json!({"op":"roles","session":hash("role-b-restart")}),
        "denied",
    );
    let channels = port.send(json!({"op":"channels","session":hash("role-b-restart")}));
    assert_eq!(channels["revision"], 2);
    assert_eq!(channels["channels"][0]["canSend"], true);
    let mut persisted = post("role-b-restart", "persisted allow");
    persisted["nonce"] = json!("after-restart");
    let posted = port.send(persisted);
    assert!(posted["ok"] == true && posted["replay"] == false);

    // The current owner bypasses a channel deny even when no assigned role
    // grants send, and the role read reports that same effective permission.
    let no_send = json!({
        "op":"replace_roles","session":hash("role-a-restart"),"revision":2,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,"permissions":"0"}],
        "assignments":[{"member":a,"generation":1,"roleIds":["writer"]}],
        "channels":[{"id":"general","overwrites":[
            {"type":"role","id":"everyone","generation":null,"allow":"0","deny":"2048"}]}]
    });
    assert_eq!(port.send(no_send), json!({"ok":true,"revision":3}));
    let owner_roles = port.send(json!({"op":"roles","session":hash("role-a-restart")}));
    assert_eq!(owner_roles["effectivePermissions"][0]["canSend"], true);
    port.reject(
        json!({"op":"roles","session":hash("role-b-restart")}),
        "denied",
    );
    let member_channels = port.send(json!({"op":"channels","session":hash("role-b-restart")}));
    assert_eq!(member_channels["channels"][0]["canSend"], false);
    let mut denied = post("role-b-restart", "member denied");
    denied["nonce"] = json!("member-denied");
    port.reject(denied, "denied");
    let mut owner_post = post("role-a-restart", "owner bypass");
    owner_post["nonce"] = json!("owner-bypass");
    let posted = port.send(owner_post);
    assert!(posted["ok"] == true && posted["replay"] == false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn departure_strips_assignments_and_member_overwrites() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "leave-a", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&b, "leave-b", Some(0)))["revision"] == 1);
    let assignments = json!([
        {"member":a,"generation":1,"roleIds":["writer"]},
        {"member":b,"generation":1,"roleIds":["writer"]}
    ]);
    let overwrites = json!([
        {"type":"role","id":"everyone","generation":null,"allow":"0","deny":"2048"},
        {"type":"role","id":"writer","generation":null,"allow":"2048","deny":"0"},
        {"type":"member","id":b,"generation":1,"allow":"2048","deny":"0"}
    ]);
    assert_eq!(
        port.send(role_replace("leave-a", 0, assignments, overwrites)),
        json!({"ok":true,"revision":1})
    );
    assert!(port.send(json!({"op":"leave","session":hash("leave-b")}))["ok"] == true);

    // The owner's read re-validates the aggregate against active members, so
    // a retained generation-bound assignment/overwrite would fail closed.
    let roles = port.send(json!({"op":"roles","session":hash("leave-a")}));
    assert_eq!(roles["revision"], 2);
    let assignments = roles["assignments"].as_array().unwrap();
    assert_eq!(assignments.len(), 1);
    assert_eq!(assignments[0]["member"], a);
    let overwrites = roles["channels"][0]["overwrites"].as_array().unwrap();
    assert_eq!(overwrites.len(), 2);
    assert!(overwrites.iter().all(|entry| entry["type"] == "role"));
    assert_eq!(roles["effectivePermissions"][0]["canSend"], true);
    port.reject(history("leave-b"), "unauthorized");
    let mut owner_post = post("leave-a", "owner still writes");
    owner_post["nonce"] = json!("owner-after-leave");
    assert!(port.send(owner_post)["ok"] == true);
}
