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

// What the milestone also needs and no run shows. Each one keeps it from being accepted. To implement one, move its name
// to its group below, add its function and add a fault that it catches.
export const NOT_IMPLEMENTED = [
    // The host never stores a sign-in, so a restart of the gateway or its worker ends them all, and the member has to sign
    // in again before the call can go on. The group "restarts" checks that. Without a new sign-in nobody comes back.
    "client_comes_back_by_itself_after_a_restart_of_the_real_gateway"
];

// The checks of the runs with real parts, real-client.sh. Each group is a run of its own, so that they can go side by
// side on separate machines. Milestone 15 is accepted by all of them together, see verdict.mjs.
export const ACCEPTANCE = {
    // A call and its controls
    calls: [
        "clients_cannot_reach_each_other_directly",
        "clients_cannot_reach_the_sfu_directly",
        "relay_to_another_peer_is_refused",
        "offers_contain_only_relay_candidates",
        "a_hears_b_over_turn_udp",
        "b_falls_back_to_turn_tcp_when_udp_is_blocked",
        "mute_silences_and_unmute_restores",
        "deafen_stops_playback_and_sending",
        "undeafen_keeps_an_earlier_mute",
        "joining_muted_sends_nothing",
        "client_stays_out_after_leaving",
        "a_lost_connection_resumes_the_same_call",
        "a_kick_ends_the_call_and_closes_the_microphone",
        "a_kick_says_so_while_the_sfu_does_not_answer",
        "the_screens_join_show_the_room_and_leave",
        "a_call_goes_on_while_another_view_is_open",
        "every_way_out_closes_the_microphone_and_the_seat",
        "an_own_address_never_leaves_the_client",
        "the_page_never_got_a_bearer",
        "a_client_that_hears_nothing_of_its_kick_is_silent_too"
    ],
    // Who may join, and every way to lose the right
    access: [
        "join_is_denied_after_role_loss",
        "join_is_denied_after_channel_deny",
        "a_listen_seat_cannot_publish",
        "strangers_and_other_communities_are_refused",
        "kick_ends_media",
        "ban_ends_media",
        "timeout_ends_media",
        "role_loss_ends_media",
        "channel_deny_ends_media",
        "leaving_the_call_ends_media",
        "leaving_the_community_ends_media",
        "session_revoke_ends_media",
        "revocation_during_an_admission_leaves_no_seat",
        "unrelated_community_changes_keep_the_call",
        "channel_removal_ends_media"
    ],
    // A full room, and two devices of one member
    room: [
        "speaking_indicators_follow_the_audio",
        "a_second_join_replaces_the_earlier_seat",
        "an_automatic_retry_never_takes_the_seat_of_another_device",
        "a_full_room_refuses_the_next_one",
        "a_full_room_reuses_slots_correctly",
        "a_freed_slot_never_plays_another_speaker"
    ],
    // Grants and leases
    lease: [
        "grant_for_another_room_is_refused",
        "replayed_old_grant_is_refused",
        "a_reconnect_uses_a_new_grant",
        "losing_the_voice_capability_closes_the_call",
        "a_renewed_lease_keeps_the_call",
        "client_ends_the_call_itself_when_its_lease_runs_out",
        "clock_skew_neither_breaks_nor_extends_a_call",
        "lease_expiry_ends_media_with_the_gateway_stopped"
    ],
    // The end of the gateway and of its worker. Each one costs the 95 seconds that the gateway waits after its start
    restarts: [
        "sfu_closes_every_seat_after_losing_the_gateway",
        "a_gateway_restart_ends_the_call_and_a_sign_in_brings_it_back",
        "a_worker_restart_ends_the_call_and_a_sign_in_brings_it_back"
    ],
    // The ways between the clients and the host
    network: [
        "a_client_offering_direct_candidates_stays_relayed",
        "a_call_works_over_turn_with_tls_on_tcp",
        "a_network_change_keeps_the_call",
        "packet_loss_and_jitter_leave_the_call_audible",
        "a_silent_member_keeps_the_call",
        "client_reconnects_by_itself_after_an_sfu_restart",
        "client_reconnects_by_itself_after_a_coturn_restart",
        "a_call_works_through_https_with_a_checked_certificate"
    ],
    // One call for 16 minutes
    long: [
        "a_long_call_stays_up",
        "a_renewed_session_keeps_the_call"
    ]
};

// Wanted, but not part of the milestone's acceptance check, and there is no such control yet. No run reports these, and
// none of them stands in the way of accepting the milestone.
export const LATER = ["push_to_talk_sends_only_while_held"];

// The replaceable parts. A run names each one exactly once.
export const PARTS = ["sfu", "signaling", "page", "turn"];

// Where the real part of each kind has to live. A module elsewhere cannot declare itself real. parts/page.mjs is only the
// engine. The whole client is in client-page.mjs.
export const realPart = kind => fileURLToPath(new URL(`../parts/${kind === "page" ? "client-page" : kind}.mjs`, import.meta.url));
