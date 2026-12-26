// The exact names a run must report. A name that is missing, repeated or unknown fails the run.
export const IMPLEMENTED = [
    "clients_cannot_reach_each_other_directly",
    "clients_cannot_reach_the_sfu_directly",
    "relay_to_another_peer_is_refused",
    "offers_contain_only_relay_candidates",
    "a_hears_b_over_turn_udp",
    "b_hears_a_over_turn_tcp",
    "mute_silences_and_unmute_restores",
    "removal_stops_media_at_the_sfu",
    "media_returns_after_an_sfu_restart",
    "media_returns_after_a_coturn_restart"
];

// These need the gateway, signed grants and MongoDB. They are reported, and they can never pass from here.
// To implement one, move its name up and add its function in run.mjs.
export const NOT_IMPLEMENTED = [
    "role_loss_ends_media",
    "channel_deny_ends_media",
    "timeout_ends_media",
    "kick_ends_media",
    "leave_ends_media",
    "session_revoke_ends_media",
    "lease_expiry_ends_media_with_the_gateway_stopped",
    "replayed_old_grant_is_refused",
    "grant_for_another_room_is_refused"
];
