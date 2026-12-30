//! Every signed-in command looks its member up by Discord ID.
use super::*;
use std::time::Instant;

const MEMBER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// Prints the time with `--nocapture`. The assertions are on rows, which do not
/// depend on the machine.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn finding_a_member_reads_one_row_in_a_large_community() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds members by hand");
    let mut port = Port::start(&fixture);
    let owner = format!("m_{}", "a".repeat(43));
    for (member, seed) in [(owner.as_str(), "owner"), (MEMBER, "member")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["active"], true);
    }
    // Written straight to the database: the admission limit is lower. Some have
    // no Discord ID, as rows from before proofs carried one.
    let others = (0..2_000).map(|n| {
        let id = format!("m_{n:043}");
        let mut row = doc! {"_id":member_key(&id),"active":true,"generation":1_i64,
        "receipt":{"previous":0_i64,"direct":true}};
        if n % 10 != 0 {
            row.insert("discord_id", canonical(&id));
        }
        row
    });
    fixture
        .database()
        .collection::<Document>("members")
        .insert_many(others)
        .run()
        .checked();

    let auth = json!({"op":"auth","session":hash("member")});
    let start = Instant::now();
    for _ in 0..200 {
        assert_eq!(port.send(auth.clone())["active"], true);
    }
    println!("auth with 2,000 members: {:?}", start.elapsed() / 200);

    let reads = fixture.profiled_reads("members", || {
        assert_eq!(port.send(auth.clone())["active"], true);
        assert_eq!(port.send(proof(MEMBER, "again", None))["active"], true);
    });
    let by_discord_id = reads
        .iter()
        .filter(|read| {
            let filter = read.get_document("command").unwrap().get_document("filter");
            filter.unwrap().contains_key("discord_id")
        })
        .count();
    assert_eq!(by_discord_id, 2, "one for each command");
    for read in &reads {
        let plan = read.get_str("planSummary").unwrap();
        let docs = read.get("docsExamined").unwrap();
        let docs = docs
            .as_i64()
            .or_else(|| docs.as_i32().map(i64::from))
            .unwrap();
        assert!(docs <= 1, "{plan} read {docs} rows");
    }
}
