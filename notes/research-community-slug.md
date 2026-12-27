# Community address slug

The URI design follows RFC 3986's unreserved path characters, with a bounded
lowercase ASCII slug to keep discovery keys canonical and avoid escaping. The
discovery document remains a host-level mapping, like Matrix's well-known
discovery, while sign-in continues to bind only the operator origin and the
immutable community ID.

Sources:

- https://www.rfc-editor.org/rfc/rfc3986.txt
- https://spec.matrix.org/latest/server-server-api/

The chosen design stores `INTERCORD_COMMUNITY_SLUG` in the host environment,
defaults new host setup to `community`, and always retains `retro` as an alias
for the one existing member community. This avoids a database or sign-in
protocol change and keeps old saved addresses valid after an upgrade.
