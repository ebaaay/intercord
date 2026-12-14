use super::digest;
use mongodb::{
    options::{ClientOptions, WriteConcern},
    sync::Client,
};
use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use zeroize::Zeroizing;

const PREFIX: &str = "mongodb://intercord_app:";
const SUFFIX: &str = "/intercord?authSource=intercord&replicaSet=intercord&directConnection=true";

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

pub(super) fn connect() -> Option<Client> {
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
    if uri.len() > 1024 || !private(&fs::symlink_metadata(socket_path(&uri)?).ok()?, true) {
        return None;
    }
    let mut options = ClientOptions::parse(uri.as_str()).run().ok()?;
    options.connect_timeout = Some(Duration::from_secs(2));
    options.server_selection_timeout = Some(Duration::from_secs(2));
    options.max_pool_size = Some(3);
    options.write_concern = Some(WriteConcern::majority());
    Client::with_options(options).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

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
