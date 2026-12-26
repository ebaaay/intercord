//! The worker process against a real MongoDB server, one file per feature.
//! The integration workflow asks the compiled tests for their names.
#![cfg(target_os = "linux")]
mod access;
mod announcements;
mod attachment_permission;
mod attachment_usage;
mod attachments;
mod catalog;
mod clean_up;
mod consent_race;
mod desktop;
mod directory;
mod faults;
mod fixture;
mod forum;
mod forum_limits;
mod forum_listing;
mod forum_paging;
mod hierarchy;
mod init;
mod messages;
mod moderation;
mod owner_invite;
mod rate_limit_wait;
mod roles;
mod schema;
mod sessions;
mod support;
mod two_communities;
mod upgrade;
mod voice;

use fixture::{key, Checked, Fixture, COMMUNITY, ORIGIN};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, DateTime, Document},
    sync::Database,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, process::Stdio};
use support::*;
