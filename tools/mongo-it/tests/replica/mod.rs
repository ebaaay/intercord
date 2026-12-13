//! Bootstrap only the fresh, loopback-only processes started by run-mongo-it.sh.

use mongodb::{
    bson::{doc, oid::ObjectId, Document},
    error::Result,
    options::ClientOptions,
    sync::{Client, Database},
};
use std::{
    env,
    path::PathBuf,
    thread::sleep,
    time::{Duration, Instant},
};

const SET: &str = "intercord-it";

fn hello(node: &Database) -> Result<Document> {
    node.run_command(doc! { "hello": 1 }).run()
}

pub fn start(phase: &str) -> Result<(Client, PathBuf)> {
    assert_eq!(env::var("INTERCORD_MONGO_TEST").as_deref(), Ok("1"));
    let dir = PathBuf::from(env::var("INTERCORD_MONGO_DIR").unwrap());
    assert!(dir.is_absolute());
    let temp = PathBuf::from(env::var("RUNNER_TEMP").unwrap());
    assert_eq!(dir.parent(), Some(temp.as_path()));
    let suffix = dir
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .strip_prefix("intercord-mongo.")
        .unwrap();
    assert_eq!(suffix.len(), 10);
    assert!(suffix.bytes().all(|byte| byte.is_ascii_alphanumeric()));

    let mut nodes = Vec::new();
    let mut members = Vec::new();
    for (index, port) in (27017..=27019).enumerate() {
        let node = Client::with_uri_str(format!(
            "mongodb://127.0.0.1:{port}/?directConnection=true&serverSelectionTimeoutMS=5000"
        ))?
        .database("admin");
        let opts = node.run_command(doc! { "getCmdLineOpts": 1 }).run()?;
        let parsed = opts.get_document("parsed").unwrap();
        let path = parsed
            .get_document("storage")
            .unwrap()
            .get_str("dbPath")
            .unwrap();
        assert_eq!(PathBuf::from(path), dir.join(phase).join(port.to_string()));
        let state = hello(&node)?;
        assert_eq!(state.get_bool("isreplicaset"), Ok(true));
        assert!(!state.contains_key("setName"));
        nodes.push(node);
        members.push(doc! { "_id": index as i32, "host": format!("localhost:{port}") });
    }

    nodes[0]
        .run_command(doc! {
            "replSetInitiate": { "_id": SET, "members": members }
        })
        .run()?;
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        let mut primaries = 0;
        let mut secondaries = 0;
        for node in &nodes {
            let state = hello(node)?;
            if state.get_str("setName") == Ok(SET) {
                primaries += usize::from(state.get_bool("isWritablePrimary") == Ok(true));
                secondaries += usize::from(state.get_bool("secondary") == Ok(true));
            }
        }
        if (primaries, secondaries) == (1, 2) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "replica set did not become ready"
        );
        sleep(Duration::from_millis(250));
    }

    Ok((
        Client::with_options(options()?)?,
        dir.join("admission.bson"),
    ))
}

pub(super) fn options() -> Result<ClientOptions> {
    ClientOptions::parse(format!(
        "mongodb://localhost:27017,localhost:27018,localhost:27019/?replicaSet={SET}\
        &serverSelectionTimeoutMS=10000&readConcernLevel=majority&w=majority"
    ))
    .run()
}

pub fn id(client: &Client) -> Result<ObjectId> {
    let reply = client
        .database("admin")
        .run_command(doc! { "replSetGetConfig": 1 })
        .run()?;
    Ok(reply
        .get_document("config")
        .unwrap()
        .get_document("settings")
        .unwrap()
        .get_object_id("replicaSetId")
        .unwrap())
}
