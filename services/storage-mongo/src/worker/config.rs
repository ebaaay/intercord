use super::{attachment, digest, dispatch::MAX_RUNNING};
use crate::panics::while_starting;
use mongodb::{
    options::{ClientOptions, WriteConcern},
    sync::Client,
};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    time::Duration,
};
use zeroize::Zeroizing;

const PREFIX: &str = "mongodb://intercord_app:";
const SUFFIX: &str = "/intercord?authSource=intercord&replicaSet=intercord&directConnection=true";

#[derive(Debug, PartialEq, Eq)]
pub(super) struct AttachmentLimits {
    pub(super) max_file_bytes: usize,
    pub(super) max_files_per_message: usize,
}

impl AttachmentLimits {
    pub(super) fn load() -> Option<Self> {
        Self::from_env(|name| env::var_os(name))
    }

    fn from_env(env: impl Fn(&str) -> Option<OsString>) -> Option<Self> {
        Some(Self {
            max_file_bytes: limit(env("INTERCORD_ATTACHMENT_MAX_BYTES"), attachment::MAX_BYTES)?,
            max_files_per_message: limit(
                env("INTERCORD_ATTACHMENT_MAX_FILES"),
                attachment::MAX_REFERENCES,
            )?,
        })
    }
}

fn limit(raw: Option<OsString>, ceiling: usize) -> Option<usize> {
    let Some(raw) = raw else {
        return Some(ceiling);
    };
    let raw = raw.into_string().ok()?;
    let value = raw.parse::<usize>().ok()?;
    ((1..=ceiling).contains(&value) && raw == value.to_string()).then_some(value)
}

// Accept only an authenticated, direct connection to a private Mongo socket.
// No TCP, DNS, driver discovery, option injection or alternate database.
fn socket_path(uri: &str) -> Option<PathBuf> {
    let (password, encoded) = uri
        .strip_prefix(PREFIX)?
        .strip_suffix(SUFFIX)?
        .split_once('@')?;
    digest(password)?;
    let mut path = PathBuf::from("/");
    for part in encoded.strip_prefix("%2F")?.split("%2F") {
        if part.is_empty()
            || matches!(part, "." | "..")
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return None;
        }
        path.push(part);
    }
    let name = path.file_name()?.to_str()?;
    let port: u16 = name
        .strip_prefix("mongodb-")?
        .strip_suffix(".sock")?
        .parse()
        .ok()?;
    (port != 0 && name == format!("mongodb-{port}.sock")).then_some(path)
}

#[cfg(unix)]
fn private(meta: &fs::Metadata, socket: bool) -> bool {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    if socket {
        meta.file_type().is_socket() && meta.mode() & 0o077 == 0
    } else {
        meta.is_file() && meta.mode() & 0o337 == 0
    }
}

#[cfg(not(unix))]
fn private(_: &fs::Metadata, _: bool) -> bool {
    false
}

/// Why the configuration cannot be used. The worker only stops, but `--init`
/// tells the operator.
pub(super) enum Problem {
    /// This setting is missing or not valid.
    Setting(&'static str),
    /// The setting is valid, but no server has made the socket.
    NoSocket(PathBuf),
    /// The server runs as another system user, so this one cannot connect.
    OtherUser,
}

// The socket is private, so only its owner and root can open it.
#[cfg(unix)]
fn usable(socket: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    fs::metadata("/proc/self").is_ok_and(|me| me.uid() == 0 || me.uid() == socket.uid())
}

#[cfg(not(unix))]
fn usable(_: &fs::Metadata) -> bool {
    false
}

pub(super) fn connect() -> Result<Client, Problem> {
    let problem = || Problem::Setting("INTERCORD_MONGO_URI_FILE");
    let uri = read_uri().ok_or_else(problem)?;
    let socket = socket_path(&uri).ok_or_else(problem)?;
    match fs::symlink_metadata(&socket) {
        Ok(meta) if private(&meta, true) && !usable(&meta) => Err(Problem::OtherUser),
        Ok(meta) if private(&meta, true) => client(&uri).ok_or_else(problem),
        Err(error) if error.kind() == ErrorKind::NotFound => Err(Problem::NoSocket(socket)),
        // The folder of the socket is closed to this user.
        Err(error) if error.kind() == ErrorKind::PermissionDenied => Err(Problem::OtherUser),
        _ => Err(problem()),
    }
}

fn read_uri() -> Option<Zeroizing<String>> {
    let file = env::var_os("INTERCORD_MONGO_URI_FILE")?;
    if !Path::new(&file).is_absolute() {
        return None;
    }
    let handle = fs::File::open(file).ok()?;
    if !private(&handle.metadata().ok()?, false) {
        return None;
    }
    let mut uri = Zeroizing::new(String::new());
    handle.take(1025).read_to_string(&mut uri).ok()?;
    (uri.len() <= 1024).then_some(uri)
}

fn client(uri: &str) -> Option<Client> {
    while_starting(|| driver(uri))
}

fn driver(uri: &str) -> Option<Client> {
    let mut options = ClientOptions::parse(uri).run().ok()?;
    options.connect_timeout = Some(Duration::from_secs(2));
    options.server_selection_timeout = Some(Duration::from_secs(2));
    options.max_pool_size = Some(MAX_RUNNING as u32);
    options.write_concern = Some(WriteConcern::majority());
    Client::with_options(options).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operators_may_lower_each_limit_independently_using_canonical_decimal() {
        assert_eq!(
            AttachmentLimits::from_env(|_| None).unwrap(),
            AttachmentLimits {
                max_file_bytes: 8_388_608,
                max_files_per_message: 4,
            }
        );
        assert_eq!(
            AttachmentLimits::from_env(|name| {
                (name == "INTERCORD_ATTACHMENT_MAX_BYTES").then(|| "1".into())
            })
            .unwrap(),
            AttachmentLimits {
                max_file_bytes: 1,
                max_files_per_message: 4
            }
        );
        for invalid in [
            "",
            "0",
            "01",
            "+1",
            "-1",
            "1 ",
            " 1",
            "1.0",
            "1KiB",
            "5",
            "9999999999999999999999",
        ] {
            assert!(
                AttachmentLimits::from_env(|name| {
                    (name == "INTERCORD_ATTACHMENT_MAX_FILES").then(|| invalid.into())
                })
                .is_none(),
                "{invalid:?}"
            );
        }
        assert!(AttachmentLimits::from_env(|name| {
            (name == "INTERCORD_ATTACHMENT_MAX_BYTES").then(|| "8388609".into())
        })
        .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn pinned_driver_uses_only_the_requested_unix_socket() {
        use mongodb::options::ServerAddress;
        let uri = format!(
            "{PREFIX}{}@%2Frun%2Fmongo%2Fmongodb-27017.sock{SUFFIX}",
            "b".repeat(64)
        );
        let options = ClientOptions::parse(&uri)
            .run()
            .unwrap_or_else(|_| panic!("expected a valid socket URI"));
        assert_eq!(
            options.hosts,
            [ServerAddress::Unix {
                path: PathBuf::from("/run/mongo/mongodb-27017.sock")
            }]
        );
        assert_eq!(options.direct_connection, Some(true));
        assert_eq!(options.repl_set_name.as_deref(), Some("intercord"));
    }

    #[test]
    fn no_credential_or_address_fallback() {
        let uri = format!(
            "{PREFIX}{}@%2Frun%2Fmongo%2Fmongodb-27017.sock{SUFFIX}",
            "a".repeat(64)
        );
        assert_eq!(
            socket_path(&uri).unwrap(),
            Path::new("/run/mongo/mongodb-27017.sock")
        );
        for bad in [
            uri.replace("%2Frun%2Fmongo%2Fmongodb-27017.sock", "127.0.0.1:27017"),
            uri.replace("%2Frun", "%2F.."),
            uri.replace("intercord_app", "root"),
            uri.replace("true", "false"),
            uri.replace("27017", "65536"),
            format!("{uri}&tls=false"),
            format!("{uri}\n"),
        ] {
            assert!(socket_path(&bad).is_none());
        }
    }
}
