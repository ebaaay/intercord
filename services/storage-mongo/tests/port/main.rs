//! The worker process against a real MongoDB server, one file per feature.
//! The integration workflow asks the compiled tests for their names.
#![cfg(target_os = "linux")]
mod access;
mod announcements;
mod attachment_permission;
mod attachments;
mod audit_log;
mod automod;
mod backup;
mod bans;
mod catalog;
mod channel_commands;
mod channel_permissions;
mod channel_readers;
mod community_icon;
mod community_settings;
mod consent_race;
mod deadlines;
mod desktop;
mod directory;
mod discord_api;
mod discord_guild;
mod discord_history;
mod faults;
mod fixture;
mod forum;
mod forum_limits;
mod forum_listing;
mod forum_numbers;
mod forum_paging;
mod hierarchy;
mod init;
mod invites;
mod member_lookup;
mod mention_counts;
mod mentions;
mod message_actions;
mod message_reactions;
mod messages;
mod moderation;
mod neighbours;
mod owner_invite;
mod pins;
mod profiles;
mod rate_limit_wait;
mod read_state;
mod removal_reason;
mod renewal;
mod restore;
mod restore_problems;
mod restore_removal;
mod role_commands;
mod roles;
mod schema;
mod search;
mod search_index;
mod sessions;
mod slowmode;
mod support;
mod text_threads;
mod timeout_removal;
mod timeout_rights;
mod transfers;
mod two_communities;
mod upgrade;
mod upload_flood;
mod verify;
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
