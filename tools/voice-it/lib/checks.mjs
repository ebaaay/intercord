import { fileURLToPath } from "node:url";

// The exact names a run must report. A name that is missing, repeated or unknown fails the run.
export const IMPLEMENTED = [
    "clients_cannot_reach_each_other_directly",
    "clients_cannot_reach_the_sfu_directly",
    "relay_to_another_peer_is_refused",
    "offers_contain_only_relay_candidates",
    "a_hears_b_over_turn_udp",
    "b_falls_back_to_turn_tcp_when_udp_is_blocked",
    "mute_silences_and_unmute_restores",
    "removal_stops_media_at_the_sfu_and_only_for_that_seat",
    "media_returns_after_an_sfu_restart",
    "media_returns_after_a_coturn_restart",
    "media_returns_after_a_gateway_restart",
    "a_dropped_socket_keeps_the_call",
    "deafen_stops_playback_and_sending",
    "undeafen_keeps_an_earlier_mute",
    "joining_muted_sends_nothing",
    "packet_loss_and_jitter_leave_the_call_audible",
    "client_reconnects_by_itself_after_an_sfu_restart",
    "client_reconnects_by_itself_after_a_coturn_restart",
    "client_reconnects_by_itself_after_a_gateway_restart",
    "client_stays_out_after_leaving",
    "every_end_stops_the_microphone"
];

// What docs/voice-chat.md and the milestone 15 audit also require of a real call. Most of it needs the gateway,
// signed grants and MongoDB, the rest the plugin's own voice code. Each is reported, and none can pass from here.
// To implement one, move its name up, add its function in run.mjs and add a fault that it catches.
export const NOT_IMPLEMENTED = [
    // What other members see
    "speaking_indicators_follow_the_audio",
    "a_freed_slot_never_plays_another_speaker",
    "a_full_room_reuses_slots_correctly",
    // Who may join, and as what
    "join_is_denied_after_role_loss",
    "join_is_denied_after_channel_deny",
    "a_listen_seat_cannot_publish",
    "a_second_join_replaces_the_earlier_seat",
    "an_automatic_retry_never_takes_the_seat_of_another_device",
    "a_client_offering_direct_candidates_stays_relayed",
    "replayed_old_grant_is_refused",
    "grant_for_another_room_is_refused",
    // Losing access during a call
    "role_loss_ends_media",
    "channel_deny_ends_media",
    "channel_removal_ends_media",
    "timeout_ends_media",
    "kick_ends_media",
    "leaving_the_call_ends_media",
    "leaving_the_community_ends_media",
    "session_revoke_ends_media",
    "revocation_during_an_admission_leaves_no_seat",
    "lease_expiry_ends_media_with_the_gateway_stopped",
    "client_ends_the_call_itself_when_its_lease_runs_out",
    "sfu_closes_every_seat_after_losing_the_gateway",
    "losing_the_voice_capability_closes_the_call",
    // Keeping a call that should go on
    "a_renewed_lease_keeps_the_call",
    "a_renewed_session_keeps_the_call",
    "unrelated_community_changes_keep_the_call",
    "a_network_change_keeps_the_call",
    "a_long_call_stays_up",
    "a_call_works_over_turn_with_tls_on_tcp",
    "clock_skew_neither_breaks_nor_extends_a_call",
    // Recovery without help from the harness
    "a_reconnect_uses_a_new_grant"
];

// Wanted, but not part of the milestone's acceptance check, and there is no such control yet. No run reports these, and
// none of them stands in the way of accepting the milestone.
export const LATER = ["push_to_talk_sends_only_while_held"];

// The replaceable parts. A run names each one exactly once.
export const PARTS = ["sfu", "signaling", "page", "turn"];

// Where the real part of each kind has to live. A module elsewhere cannot declare itself real.
export const realPart = kind => fileURLToPath(new URL(`../parts/${kind}.mjs`, import.meta.url));
