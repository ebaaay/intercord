# Automatic moderation

Community metadata advertises `"autoModeration": {"version": 1}` when the worker supports reading and replacing rules.

`GET /v1/communities/{id}/automod` returns HTTP 200 with `{"revision": 0, "rules": []}` for an unconfigured community. Both routes require a member bearer and Manage Guild. A missing or invalid session returns 401 and insufficient permission returns 403. An older worker returns 404 on a rules read and 422 on a save.

`PUT /v1/communities/{id}/automod` takes `{"revision": 0, "rules": [], "request_id": "save-1"}` and replaces the whole list. It returns HTTP 200 with `revision` and boolean `retry`. An unchanged list keeps its revision. A save does not notify other open AutoMod pages. A stale revision returns 409, so the editor reads the newer rules before resolving the conflict. If the result is unclear, repeat the identical request with the same request ID. The gateway checks the session before reading the body. The gateway and nginx accept bodies up to 512 KiB, sufficient for the largest rules in compact JSON. Malformed JSON returns 400, oversized bodies 413, a missing JSON content type 415, invalid fields 422 and unusable worker replies 503.

Rules have `id`, `name`, `enabled`, `trigger_type`, `keyword_filter`, `allow_list`, `exempt_roles` and `exempt_channels`. Up to six word rules (type 1) can each set 1–100 keywords and up to 100 allowed patterns, each up to 60 Unicode code points. One mention rule (type 5) has empty word lists and a required `mention_total_limit` of 1–50. Mentions inside code do not count. Each rule can exempt up to 20 roles and 50 channels and carry an optional `custom_message` of up to 150 UTF-16 code units.

Blocked message posts, edits, forum posts and forum replies return HTTP 422 with `{"error": "Unprocessable Entity", "code": "automod"}` and a `message` field when the rule supplies one. An HTTP 503 means the gateway could not confirm the result. Discord assigns the blocked-message refusal numeric code `200000` in its API. [Discord JSON error codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes#json-json-error-codes)
