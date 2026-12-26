//! Private, synthetic, authenticated replica set. The caller supplies only the
//! pinned mongod executable, never a URI, existing data directory, or account.
use mongodb::{
    bson::{doc, Document},
    options::{ClientOptions, IndexOptions},
    sync::{Client, Database},
    IndexModel,
};
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub const ORIGIN: &str = "https://intercord.test";
pub const COMMUNITY: &str = "0194ad36-298f-7b7a-aee5-a860e50fef23";

pub fn key() -> Document {
    doc! {"origin":ORIGIN,"community":COMMUNITY}
}

fn random() -> String {
    let mut bytes = [0u8; 32];
    File::open("/dev/urandom")
        .unwrap()
        .read_exact(&mut bytes)
        .unwrap();
    hex::encode(bytes)
}

fn secret(path: &Path, body: &str) {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o400)
        .open(path)
        .unwrap();
    file.write_all(body.as_bytes()).unwrap();
}

// Driver diagnostics can contain key material. Report the call site only.
pub trait Checked<T> {
    fn checked(self) -> T;
}

impl<T> Checked<T> for mongodb::error::Result<T> {
    #[track_caller]
    fn checked(self) -> T {
        use mongodb::error::ErrorKind;
        match self {
            Ok(result) => result,
            Err(error) => match error.kind.as_ref() {
                ErrorKind::Command(c) => panic!("fixture command failed with code {}", c.code),
                ErrorKind::Authentication { .. } => panic!("fixture authentication failed"),
                ErrorKind::ServerSelection { .. } => panic!("fixture server unavailable"),
                _ => panic!("fixture operation failed"),
            },
        }
    }
}

fn client(uri: &str) -> Client {
    let mut options = ClientOptions::parse(uri).run().checked();
    options.server_selection_timeout = Some(Duration::from_secs(2));
    options.connect_timeout = Some(Duration::from_secs(2));
    Client::with_options(options).checked()
}

pub struct Fixture {
    pub dir: PathBuf,
    port: u16,
    server: Option<Child>,
}

impl Fixture {
    pub fn create() -> Self {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let dir = env::temp_dir().join(format!("ic-{}", &random()[..12]));
        DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let mut fixture = Self {
            dir,
            port,
            server: None,
        };
        fs::create_dir(fixture.dir.join("data")).unwrap();
        DirBuilder::new()
            .mode(0o700)
            .create(fixture.dir.join("objects"))
            .unwrap();
        secret(&fixture.dir.join("key"), &random());
        fixture.start();
        fixture.initialize();
        fixture
    }

    fn socket(&self) -> PathBuf {
        self.dir.join(format!("mongodb-{}.sock", self.port))
    }

    pub fn start(&mut self) {
        self.start_with(&[]);
    }

    pub fn start_with(&mut self, extra: &[&str]) {
        assert!(self.server.is_none());
        let bin =
            PathBuf::from(env::var_os("INTERCORD_TEST_MONGOD").expect("pinned mongod required"));
        assert!(bin.is_absolute() && self.socket().as_os_str().len() < 107);
        let proc = Command::new(bin)
            .current_dir(&self.dir)
            .env_clear()
            .args([
                "--replSet",
                "intercord",
                "--port",
                &self.port.to_string(),
                "--bind_ip",
                "127.0.0.1",
                "--dbpath",
                "data",
                "--oplogSize",
                "64",
                "--wiredTigerCacheSizeGB",
                "0.25",
                "--auth",
                "--keyFile",
                "key",
                "--filePermissions",
                "0700",
                "--unixSocketPrefix",
            ])
            .arg(&self.dir)
            .args(extra)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        self.server = Some(proc);
        let deadline = Instant::now() + Duration::from_secs(30);
        while !self.socket().exists() {
            assert!(
                self.server.as_mut().unwrap().try_wait().unwrap().is_none(),
                "mongod exited"
            );
            assert!(
                Instant::now() < deadline,
                "mongod startup exceeded deadline"
            );
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn initialize(&self) {
        let socket = self.socket().to_str().unwrap().replace('/', "%2F");
        let admin = client(&format!("mongodb://{socket}/?directConnection=true")).database("admin");
        admin.run_command(doc!{"replSetInitiate":{"_id":"intercord","members":[{"_id":0,"host":format!("localhost:{}",self.port)}]}}).run().checked();
        wait_primary(&admin);
        // The localhost exception only allows the initial administrator
        // on admin. This random secret never leaves the synthetic fixture;
        // the worker receives only the database-scoped readWrite account.
        let bootstrap = random();
        admin.run_command(doc!{"createUser":"setup","pwd":&bootstrap,"roles":[{"db":"admin","role":"userAdminAnyDatabase"}]}).run().checked();
        let setup = client(&format!(
            "mongodb://setup:{bootstrap}@{socket}/admin?directConnection=true"
        ));
        let password = random();
        setup
            .database("intercord")
            .run_command(doc! {"createUser":"intercord_app","pwd":&password,
            "roles":[{"db":"intercord","role":"readWrite"}]})
            .run()
            .checked();
        secret(
            &self.dir.join("uri"),
            &format!(
                "mongodb://intercord_app:{password}@{socket}/intercord?authSource=intercord&replicaSet=intercord&directConnection=true"
            ),
        );

        let db = self.database();
        for name in [
            "policies",
            "ownership",
            "ownership_consents",
            "member_timeouts",
            "community_settings",
            "role_config",
            "channel_tombstones",
            "members",
            "audit",
            "invites",
            "proofs",
            "messages",
            "nonces",
            "chat_counters",
            "forum_threads",
            "forum_messages",
            "forum_nonces",
            "outbox",
            "attachments",
            "attachment_nonces",
        ] {
            db.create_collection(name).run().checked();
        }
        db.collection::<Document>("proofs")
            .create_index(
                IndexModel::builder()
                    .keys(doc! {"expires":1})
                    .options(IndexOptions::builder().expire_after(Duration::ZERO).build())
                    .build(),
            )
            .run()
            .checked();
        db.collection::<Document>("members")
            .create_index(
                IndexModel::builder()
                    .keys(doc! {"_id.origin":1,"_id.community":1,"discord_id":1})
                    .options(
                        IndexOptions::builder()
                            .unique(true)
                            .partial_filter_expression(doc! {
                                "discord_id": {"$type": "string"}
                            })
                            .build(),
                    )
                    .build(),
            )
            .run()
            .checked();
        db.collection::<Document>("messages")
            .create_index(
                IndexModel::builder()
                    .keys(doc! {
                        "_id.origin":1,"_id.community":1,"_id.channel":1,"author":1,"createdAt":-1
                    })
                    .build(),
            )
            .run()
            .checked();
        db.collection::<Document>("messages")
            .create_index(
                IndexModel::builder()
                    .keys(doc! {
                        "_id.origin":1,"_id.community":1,"_id.channel":1,
                        "bucket":1,"messageId":-1
                    })
                    .build(),
            )
            .run()
            .checked();
        db.collection::<Document>("audit")
            .create_index(
                IndexModel::builder()
                    .keys(doc! {
                        "_id.origin":1,"_id.community":1,"channel":1,"actor":1,
                        "event":1,"createdAt":-1
                    })
                    .build(),
            )
            .run()
            .checked();
        db.collection::<Document>("policies")
            .insert_one(doc! {"_id":key(),"direct":true,"joins":0_i64})
            .run()
            .checked();
        db.collection::<Document>("community_settings")
            .insert_one(doc! {"_id":key(),"name":"Retro Games",
            "description":"A community for classic games, hardware and high scores.",
            "icon":null,"revision":0_i64})
            .run()
            .checked();
        db.collection::<Document>("chat_counters")
            .insert_one(doc! {"_id":key(),"next":0_i64})
            .run()
            .checked();
        db.collection::<Document>("role_config")
            .insert_one(doc! {"_id":key(),"revision":0_i64,
                "roles":[{"id":"everyone","name":"@everyone","position":0_i32,"color":null,"hoist":false,"permissions":"68608"}],
                "assignments":[],"channels":[{"id":"general","name":"general","type":"text",
                    "parentId":null,"position":0_i32,"topic":null,"slowmode":0_i64,
                    "permissionsMode":"custom","overwrites":[]}]})
            .run()
            .checked();
    }

    pub fn database(&self) -> Database {
        let db = client(&fs::read_to_string(self.dir.join("uri")).unwrap()).database("intercord");
        wait_primary(&db);
        db
    }

    pub fn configure(&self, cmd: &mut Command) {
        cmd.env("INTERCORD_MONGO_URI_FILE", self.dir.join("uri"))
            .env("INTERCORD_ORIGIN", ORIGIN)
            .env("INTERCORD_COMMUNITY_ID", COMMUNITY)
            .env("INTERCORD_ATTACHMENT_OBJECT_DIR", self.dir.join("objects"));
    }

    pub fn stop(&mut self) {
        if let Some(mut proc) = self.server.take() {
            // Deliberate crash, not a graceful flush. A restart must recover
            // majority-acknowledged writes from this same data directory.
            proc.kill().unwrap();
            proc.wait().unwrap();
        }
    }
}

fn wait_primary(db: &Database) {
    let deadline = Instant::now() + Duration::from_secs(45);
    while !db
        .run_command(doc! {"hello":1})
        .run()
        .is_ok_and(|d| d.get_bool("isWritablePrimary") == Ok(true))
    {
        assert!(Instant::now() < deadline, "fixture primary not ready");
        thread::sleep(Duration::from_millis(100));
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop();
        fs::remove_dir_all(&self.dir).unwrap();
    }
}
