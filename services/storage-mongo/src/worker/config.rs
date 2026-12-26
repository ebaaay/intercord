use super::{attachment, attachment_usage::Quota, digest};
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
    /// How long a file may wait for its message.
    pub(super) unused_hours: usize,
    pub(super) quota: Quota,
}

const DEFAULT_UNUSED_HOURS: usize = 24;
const MAX_UNUSED_HOURS: usize = 720;
const GIB: i64 = 1 << 30;
const DEFAULT_MEMBER_BYTES: i64 = GIB;
const DEFAULT_COMMUNITY_BYTES: i64 = 20 * GIB;
/// The largest whole number that JSON and JavaScript keep exact.
const MAX_QUOTA_BYTES: i64 = (1 << 53) - 1;

impl AttachmentLimits {
    /// Or the name of the setting that is not valid.
    pub(super) fn load() -> Result<Self, &'static str> {
        Self::from_env(|name| env::var_os(name))
    }

    fn from_env(env: impl Fn(&str) -> Option<OsString>) -> Result<Self, &'static str> {
        let read = |name, ceiling, default| match env(name) {
            None => Ok(default),
            Some(raw) => limit(raw, ceiling).ok_or(name),
        };
        let space = |name, default| match env(name) {
            None => Ok(Some(default)),
            Some(raw) => quota(raw).ok_or(name),
        };
        let (bytes, files) = (attachment::MAX_BYTES, attachment::MAX_REFERENCES);
        Ok(Self {
            max_file_bytes: read("INTERCORD_ATTACHMENT_MAX_BYTES", bytes, bytes)?,
            max_files_per_message: read("INTERCORD_ATTACHMENT_MAX_FILES", files, files)?,
            unused_hours: read(
                "INTERCORD_ATTACHMENT_UNUSED_HOURS",
                MAX_UNUSED_HOURS,
                DEFAULT_UNUSED_HOURS,
            )?,
            quota: Quota {
                member: space("INTERCORD_ATTACHMENT_MEMBER_BYTES", DEFAULT_MEMBER_BYTES)?,
                community: space(
                    "INTERCORD_ATTACHMENT_COMMUNITY_BYTES",
                    DEFAULT_COMMUNITY_BYTES,
                )?,
            },
        })
    }
}

/// Bytes, or 0 for no limit. The outer option is None for an invalid value.
fn quota(raw: OsString) -> Option<Option<i64>> {
    let raw = raw.into_string().ok()?;
    let value = raw.parse::<i64>().ok()?;
    if raw != value.to_string() || !(0..=MAX_QUOTA_BYTES).contains(&value) {
        return None;
    }
    Some((value > 0).then_some(value))
}

fn limit(raw: OsString, ceiling: usize) -> Option<usize> {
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
}

pub(super) fn connect() -> Result<Client, Problem> {
    let problem = || Problem::Setting("INTERCORD_MONGO_URI_FILE");
    let uri = read_uri().ok_or_else(problem)?;
    let socket = socket_path(&uri).ok_or_else(problem)?;
    match fs::symlink_metadata(&socket) {
        Ok(meta) if private(&meta, true) => client(&uri).ok_or_else(problem),
        Err(error) if error.kind() == ErrorKind::NotFound => Err(Problem::NoSocket(socket)),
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
    let mut options = ClientOptions::parse(uri).run().ok()?;
    options.connect_timeout = Some(Duration::from_secs(2));
    options.server_selection_timeout = Some(Duration::from_secs(2));
    options.max_pool_size = Some(3);
    options.write_concern = Some(WriteConcern::majority());
    Client::with_options(options).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operators_may_lower_each_limit_independently_using_canonical_decimal() {
        let default_quota = Quota {
            member: Some(1_073_741_824),
            community: Some(21_474_836_480),
        };
        for (bytes, expected) in [
            ("0", Some(None)),
            ("1", Some(Some(1))),
            ("9007199254740991", Some(Some(MAX_QUOTA_BYTES))),
            ("9007199254740992", None),
            ("-1", None),
            ("01", None),
            ("1GiB", None),
            ("", None),
        ] {
            let read = |setting| {
                AttachmentLimits::from_env(|name| (name == setting).then(|| bytes.into()))
                    .map(|limits| limits.quota)
            };
            let setting = "INTERCORD_ATTACHMENT_MEMBER_BYTES";
            let changed = expected.map(|member| Quota {
                member,
                ..default_quota
            });
            assert_eq!(read(setting), changed.ok_or(setting));
            let setting = "INTERCORD_ATTACHMENT_COMMUNITY_BYTES";
            let changed = expected.map(|community| Quota {
                community,
                ..default_quota
            });
            assert_eq!(read(setting), changed.ok_or(setting));
        }
        assert_eq!(
            AttachmentLimits::from_env(|_| None).unwrap(),
            AttachmentLimits {
                max_file_bytes: 8_388_608,
                max_files_per_message: 4,
                unused_hours: 24,
                quota: default_quota,
            }
        );
        assert_eq!(
            AttachmentLimits::from_env(|name| {
                (name == "INTERCORD_ATTACHMENT_MAX_BYTES").then(|| "1".into())
            })
            .unwrap(),
            AttachmentLimits {
                max_file_bytes: 1,
                max_files_per_message: 4,
                unused_hours: 24,
                quota: default_quota,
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
            assert_eq!(
                AttachmentLimits::from_env(|name| {
                    (name == "INTERCORD_ATTACHMENT_MAX_FILES").then(|| invalid.into())
                }),
                Err("INTERCORD_ATTACHMENT_MAX_FILES"),
                "{invalid:?}"
            );
        }
        for (hours, valid) in [("1", true), ("720", true), ("0", false), ("721", false)] {
            let limits = AttachmentLimits::from_env(|name| {
                (name == "INTERCORD_ATTACHMENT_UNUSED_HOURS").then(|| hours.into())
            });
            let hours = valid
                .then(|| hours.parse().unwrap())
                .ok_or("INTERCORD_ATTACHMENT_UNUSED_HOURS");
            assert_eq!(limits.map(|limits| limits.unused_hours), hours);
        }
        assert_eq!(
            AttachmentLimits::from_env(|name| {
                (name == "INTERCORD_ATTACHMENT_MAX_BYTES").then(|| "8388609".into())
            }),
            Err("INTERCORD_ATTACHMENT_MAX_BYTES")
        );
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
