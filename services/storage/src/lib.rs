//! Host configuration, admission and ownership rules shared by the future database adapters.
pub mod admission;
pub mod channels;
pub mod moderation;
pub mod ownership;
pub mod roles;

#[derive(Debug, PartialEq, Eq)]
pub enum Backend {
    MongoDb,
    ScyllaDb,
}

impl std::str::FromStr for Backend {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "mongodb" => Ok(Self::MongoDb),
            "scylladb" => Ok(Self::ScyllaDb),
            _ => Err("STORAGE_BACKEND must be mongodb or scylladb"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Backend;

    #[test]
    fn requires_an_explicit_supported_backend() {
        assert_eq!("mongodb".parse(), Ok(Backend::MongoDb));
        assert_eq!("scylladb".parse(), Ok(Backend::ScyllaDb));
        assert!("".parse::<Backend>().is_err());
    }
}
