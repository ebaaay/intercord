//! The worker process against a real MongoDB server, one file per feature.
//! `port/tests.txt` lists every test for the integration workflow.
#![cfg(target_os = "linux")]
#[path = "port/announcements.rs"]
mod announcements;
#[path = "port/attachment_permission.rs"]
mod attachment_permission;
#[path = "port/attachments.rs"]
mod attachments;
#[path = "port/catalog.rs"]
mod catalog;
#[path = "port/consent_race.rs"]
mod consent_race;
#[path = "port/desktop.rs"]
mod desktop;
#[path = "port/fixture.rs"]
mod fixture;
#[path = "port/forum.rs"]
mod forum;
#[path = "port/forum_limits.rs"]
mod forum_limits;
#[path = "port/forum_listing.rs"]
mod forum_listing;
#[path = "port/hierarchy.rs"]
mod hierarchy;
#[path = "port/init.rs"]
mod init;
#[path = "port/messages.rs"]
mod messages;
#[path = "port/moderation.rs"]
mod moderation;
#[path = "port/owner_invite.rs"]
mod owner_invite;
#[path = "port/roles.rs"]
mod roles;
#[path = "port/schema.rs"]
mod schema;
#[path = "port/sessions.rs"]
mod sessions;
#[path = "port/support.rs"]
mod support;
#[path = "port/two_communities.rs"]
mod two_communities;
#[path = "port/upgrade.rs"]
mod upgrade;
#[path = "port/voice.rs"]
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
