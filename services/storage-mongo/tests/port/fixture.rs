//! Private, synthetic, authenticated replica set. The caller supplies only the
//! pinned mongod executable, never a URI, existing data directory, or account.
use mongodb::{
    bson::{doc, Bson, Document},
    options::ClientOptions,
    sync::{Client, Database},
};
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{Read, Write},
    net::TcpListener,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{DirBuilderExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

pub const ORIGIN: &str = "https://intercord.test";
pub const COMMUNITY: &str = "0194ad36-298f-7b7a-aee5-a860e50fef23";

pub const NAME: &str = "Retro Games";
const DESCRIPTION: &str = "A community for classic games, hardware and high scores.";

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
    // A machine that starts several servers at once needs a while.
    options.server_selection_timeout = Some(Duration::from_secs(10));
    options.connect_timeout = Some(Duration::from_secs(2));
    Client::with_options(options).checked()
}

unsafe extern "C" {
    fn posix_openpt(flags: i32) -> i32;
    fn grantpt(terminal: i32) -> i32;
    fn unlockpt(terminal: i32) -> i32;
    fn ptsname_r(terminal: i32, name: *mut std::ffi::c_char, size: usize) -> i32;
}

/// A command whose stdout is a terminal, as on an operator's screen.
pub struct OnTerminal {
    pub child: Child,
    screen: File,
}

impl OnTerminal {
    pub fn spawn(mut cmd: Command) -> Self {
        const O_RDWR: i32 = 2;
        const O_NOCTTY: i32 = 0o400;
        const O_CLOEXEC: i32 = 0o2_000_000;
        // SAFETY: posix_openpt returns a new descriptor that nothing else owns.
        let screen = unsafe {
            let fd = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
            assert!(fd >= 0);
            File::from_raw_fd(fd)
        };
        let fd = screen.as_raw_fd();
        let mut name = [0; 64];
        // SAFETY: fd is open, and name is writable for the length given.
        unsafe {
            assert!(grantpt(fd) == 0 && unlockpt(fd) == 0);
            assert_eq!(ptsname_r(fd, name.as_mut_ptr(), name.len()), 0);
        }
        // SAFETY: ptsname_r ended the name with a zero.
        let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) };
        let terminal = OpenOptions::new()
            .write(true)
            .custom_flags(O_NOCTTY)
            .open(name.to_str().unwrap())
            .unwrap();
        let child = cmd
            .stdin(Stdio::null())
            .stdout(terminal)
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        Self { child, screen }
    }

    pub fn finish(mut self) -> Output {
        let mut output = self.child.wait_with_output().unwrap();
        // Reading fails, instead of ending, once no process has it open.
        let mut byte = [0];
        while matches!(self.screen.read(&mut byte), Ok(1)) {
            if byte[0] != b'\r' {
                output.stdout.push(byte[0]);
            }
        }
        output
    }
}

pub struct Fixture {
    pub dir: PathBuf,
    port: u16,
    server: Option<Child>,
    /// Manages users and roles. The worker never receives it.
    setup: String,
    faults: String,
    final_check: AtomicBool,
}

impl Fixture {
    /// A database with one community whose first member becomes the owner.
    pub fn create() -> Self {
        let fixture = Self::empty(&["enableTestCommands=1"]);
        assert!(fixture.open(COMMUNITY, NAME), "init failed");
        fixture
    }

    /// Run `--init`, then remove the owner invite. That leaves exactly what a
    /// community made before owner invites has.
    pub fn open(&self, community: &str, name: &str) -> bool {
        self.open_at(ORIGIN, community, name)
    }

    pub fn open_at(&self, origin: &str, community: &str, name: &str) -> bool {
        let mut cmd = self.init_command(community, name);
        cmd.env("INTERCORD_ORIGIN", origin);
        self.show(cmd).status.success()
            && self
                .database()
                .collection::<Document>("policies")
                .update_one(
                    doc! {"_id":{"origin":origin,"community":community}},
                    doc! {"$unset":{"owner_invite":""}},
                )
                .run()
                .checked()
                .modified_count
                == 1
    }

    /// A server with an account for the worker and nothing else.
    pub fn empty(parameters: &[&str]) -> Self {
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
            setup: String::new(),
            faults: String::new(),
            final_check: AtomicBool::new(true),
        };
        fs::create_dir(fixture.dir.join("data")).unwrap();
        DirBuilder::new()
            .mode(0o700)
            .create(fixture.dir.join("objects"))
            .unwrap();
        secret(&fixture.dir.join("key"), &random());
        let extra: Vec<_> = parameters
            .iter()
            .flat_map(|parameter| ["--setParameter", parameter])
            .collect();
        fixture.start_with(&extra);
        fixture.initialize();
        fixture
    }

    pub fn socket(&self) -> PathBuf {
        self.dir.join(format!("mongodb-{}.sock", self.port))
    }

    pub fn process_id(&self) -> u32 {
        self.server.as_ref().unwrap().id()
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
        // After a restart the server elects itself again. A worker that starts
        // before that refuses to run.
        if !self.setup.is_empty() {
            wait_primary(&client(&self.setup).database("admin"));
        }
    }

    fn initialize(&mut self) {
        let socket = self.socket().to_str().unwrap().replace('/', "%2F");
        let admin = client(&format!("mongodb://{socket}/?directConnection=true")).database("admin");
        // The socket exists before a busy machine lets the server answer.
        let deadline = Instant::now() + Duration::from_secs(30);
        while admin.run_command(doc! {"hello":1}).run().is_err() {
            assert!(
                self.server.as_mut().unwrap().try_wait().unwrap().is_none(),
                "mongod exited"
            );
            assert!(Instant::now() < deadline, "mongod does not answer");
            thread::sleep(Duration::from_millis(100));
        }
        admin.run_command(doc!{"replSetInitiate":{"_id":"intercord","members":[{"_id":0,"host":format!("localhost:{}",self.port)}]}}).run().checked();
        wait_primary(&admin);
        // The localhost exception only allows the initial administrator
        // on admin. This random secret never leaves the synthetic fixture;
        // the worker receives only the database-scoped readWrite account.
        let bootstrap = random();
        admin.run_command(doc!{"createUser":"setup","pwd":&bootstrap,"roles":[{"db":"admin","role":"userAdminAnyDatabase"}]}).run().checked();
        self.setup = format!("mongodb://setup:{bootstrap}@{socket}/admin?directConnection=true");
        let faults = random();
        client(&self.setup)
            .database("admin")
            .run_command(doc! {"createUser":"faults","pwd":&faults,"roles":["root"]})
            .run()
            .checked();
        self.faults = format!("mongodb://faults:{faults}@{socket}/admin?directConnection=true");
        let password = random();
        client(&self.setup)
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

        // Reads the profiler, which the worker's account must not.
        let watcher = random();
        client(&self.setup)
            .database("intercord")
            .run_command(doc! {"createUser":"watcher","pwd":&watcher,
            "roles":[{"db":"intercord","role":"dbAdmin"}]})
            .run()
            .checked();
        secret(
            &self.dir.join("watcher"),
            &format!(
                "mongodb://watcher:{watcher}@{socket}/intercord?authSource=intercord&replicaSet=intercord&directConnection=true"
            ),
        );
    }

    /// Run `intercord-mongo --init` for one more community.
    pub fn init(&self, community: &str, name: &str) -> Output {
        self.show(self.init_command(community, name))
    }

    /// Run a command as an operator does, on a terminal.
    pub fn show(&self, cmd: Command) -> Output {
        OnTerminal::spawn(cmd).finish()
    }

    pub fn init_command(&self, community: &str, name: &str) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
        cmd.env_clear();
        self.configure(&mut cmd);
        cmd.env("INTERCORD_COMMUNITY_ID", community)
            .args(["--init", "--join", "open", "--name", name])
            .args(["--description", DESCRIPTION]);
        cmd
    }

    /// Let the worker's account do only these actions, or give it the built-in
    /// readWrite role again.
    pub fn grant(&self, actions: Option<&[&str]>) {
        let db = client(&self.setup).database("intercord");
        let role = match actions {
            None => Bson::from(doc! {"db":"intercord","role":"readWrite"}),
            Some(actions) => {
                let name = format!("only-{}", &random()[..12]);
                let actions: Vec<_> = actions.iter().map(|action| Bson::from(*action)).collect();
                db.run_command(doc! {"createRole":&name,"roles":[],"privileges":[
                {"resource":{"db":"intercord","collection":""},"actions":actions}]})
                    .run()
                    .checked();
                Bson::from(name)
            }
        };
        db.run_command(doc! {"updateUser":"intercord_app","roles":[role]})
            .run()
            .checked();
    }

    pub fn database(&self) -> Database {
        let db = client(&fs::read_to_string(self.dir.join("uri")).unwrap()).database("intercord");
        wait_primary(&db);
        db
    }

    /// Configure the server's `failCommand` fail point. The worker never sees
    /// this account.
    pub fn fail_commands(&self, mode: impl Into<Bson>, data: Document) {
        self.fail_point("failCommand", mode, data);
    }

    /// End what killed processes left open, which the server does by itself only
    /// after a while.
    pub fn end_sessions(&self) {
        let admin = client(&self.faults).database("admin");
        let ended = admin.run_command(doc! {"killAllSessions":[]});
        ended.run().checked();
    }

    /// Let the server's log go on at a later time, as if its clock had been set
    /// back since. The next write has that time.
    pub fn advance_time(&self, time: mongodb::bson::Timestamp) {
        // Only this role may name a time that no server has signed.
        let password = random();
        let setup = client(&self.setup).database("admin");
        let user = doc! {"createUser":"clock","pwd":&password,"roles":["__system"]};
        setup.run_command(user).run().checked();
        let uri = self.setup.split_once('@').unwrap().1;
        let admin = client(&format!("mongodb://clock:{password}@{uri}")).database("admin");
        let unsigned = doc! {"hash": mongodb::bson::Binary {
        subtype: mongodb::bson::spec::BinarySubtype::Generic, bytes: vec![0; 20] },
        "keyId": 0_i64};
        let note = doc! {"appendOplogNote": 1, "data": {"note": "time"},
        "$clusterTime": {"clusterTime": time, "signature": unsigned}};
        admin.run_command(note).run().checked();
    }

    pub fn fail_point(&self, name: &str, mode: impl Into<Bson>, data: Document) {
        client(&self.faults)
            .database("admin")
            .run_command(doc! {"configureFailPoint": name, "mode": mode.into(), "data": data})
            .run()
            .checked();
    }

    /// Hold the next command of this name for a while, and run `meanwhile` once
    /// `first` has reached it. Returns the result of `first`.
    pub fn during<T: Send>(
        &self,
        command: &str,
        first: impl FnOnce() -> T + Send,
        meanwhile: impl FnOnce(),
    ) -> T {
        let admin = client(&self.faults).database("admin");
        let set = admin
            .run_command(doc! {
                "configureFailPoint": "failCommand", "mode": {"times": 1},
                "data": {"failCommands": [command], "blockConnection": true, "blockTimeMS": 3_000}
            })
            .run()
            .checked();
        let entered = match set.get("count") {
            Some(Bson::Int64(count)) => *count,
            Some(Bson::Int32(count)) => i64::from(*count),
            _ => 0,
        };
        thread::scope(|scope| {
            let running = scope.spawn(first);
            admin
                .run_command(doc! {"waitForFailPoint": "failCommand",
                "timesEntered": entered + 1, "maxTimeMS": 20_000})
                .run()
                .checked();
            meanwhile();
            running.join().unwrap()
        })
    }

    pub fn admin(&self) -> Database {
        client(&fs::read_to_string(self.dir.join("uri")).unwrap()).database("admin")
    }

    /// Everything that `work` makes the server do, as MongoDB's profiler
    /// records it.
    pub fn profiled(&self, work: impl FnOnce()) -> Vec<Document> {
        let db =
            client(&fs::read_to_string(self.dir.join("watcher")).unwrap()).database("intercord");
        let entries = db.collection::<Document>("system.profile");
        entries.drop().run().checked();
        db.run_command(doc! {"profile": 2}).run().checked();
        work();
        db.run_command(doc! {"profile": 0}).run().checked();
        entries
            .find(doc! {"ns": {"$ne": "intercord.system.profile"}})
            .run()
            .checked()
            .map(|entry| entry.checked())
            .collect()
    }

    /// The updates that the last `profiled_reads` or `profiled` recorded.
    pub fn profiled_updates(&self, collection: &str) -> Vec<Document> {
        client(&fs::read_to_string(self.dir.join("watcher")).unwrap())
            .database("intercord")
            .collection::<Document>("system.profile")
            .find(doc! {"op": "update", "ns": format!("intercord.{collection}")})
            .run()
            .checked()
            .map(|entry| entry.checked())
            .collect()
    }

    /// The reads of one collection that `work` causes.
    pub fn profiled_reads(&self, collection: &str, work: impl FnOnce()) -> Vec<Document> {
        let ns = format!("intercord.{collection}");
        let mut entries = self.profiled(work);
        entries
            .retain(|entry| entry.get_str("op") == Ok("query") && entry.get_str("ns") == Ok(&ns));
        entries
    }

    /// Rename a collection, which keeps its rows and indexes.
    pub fn rename(&self, from: &str, to: &str) {
        self.admin()
            .run_command(doc! {
                "renameCollection": format!("intercord.{from}"), "to": format!("intercord.{to}")
            })
            .run()
            .checked();
    }

    pub fn configure(&self, cmd: &mut Command) {
        cmd.env("INTERCORD_MONGO_URI_FILE", self.dir.join("uri"))
            .env("INTERCORD_ORIGIN", ORIGIN)
            .env("INTERCORD_COMMUNITY_ID", COMMUNITY)
            .env("INTERCORD_ATTACHMENT_OBJECT_DIR", self.dir.join("objects"));
    }

    /// Every test ends with `--verify`, so a feature that stores something
    /// `--verify` does not know fails its own tests. A test that damages rows
    /// itself opts out and says why.
    pub fn skip_final_check(&self, _why: &str) {
        self.final_check.store(false, Ordering::Relaxed);
    }

    /// What `--verify` finds wrong with the community that the test leaves.
    fn final_check(&self) -> Result<(), String> {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
        cmd.env_clear();
        self.configure(&mut cmd);
        let output = cmd.arg("--verify").output().unwrap();
        let errors = String::from_utf8_lossy(&output.stderr);
        // Some tests never make a community.
        if output.status.success() || errors.contains("This community does not exist.") {
            return Ok(());
        }
        let report = String::from_utf8_lossy(&output.stdout);
        Err(format!(
            "--verify at the end of this test:\n{report}{errors}"
        ))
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
        // Not after a failure, or when the test stopped the server.
        let wanted = *self.final_check.get_mut() && self.server.is_some() && !thread::panicking();
        let found = if wanted { self.final_check() } else { Ok(()) };
        self.stop();
        fs::remove_dir_all(&self.dir).unwrap();
        if let Err(report) = found {
            panic!("{report}");
        }
    }
}
