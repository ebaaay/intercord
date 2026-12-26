# mix run --no-start deploy/coturn/test/credentials.exs DIRECTORY
#
# Lets the gateway's own code read DIRECTORY/secret and issue credentials for
# the relay test. Nothing here derives a password by itself.
alias Intercord.Gateway.VoiceTurn

[dir] = System.argv()

load = fn name ->
  settings = %{
    "INTERCORD_TURN_URLS" =>
      "turn:turn.intercord.test:3478?transport=udp,turns:turn.intercord.test:5349?transport=tcp",
    "INTERCORD_TURN_SECRET_FILE" => Path.join(dir, name)
  }

  {:ok, config} = VoiceTurn.load(&Map.get(settings, &1))
  config
end

config = load.("secret")
now = System.system_time(:millisecond)

id = VoiceTurn.new_relay_id()
quota_id = VoiceTurn.new_relay_id()

issue = fn config, id, lifetime, at ->
  lease = %{member: "m_member", channel: "voice", seat: "publish", expires_at: at + lifetime}
  {:ok, turn} = VoiceTurn.issue(config, lease, id, {at, at})
  turn
end

File.write!(
  Path.join(dir, "credentials.json"),
  Jason.encode!(%{
    valid: issue.(config, id, 180_000, now),
    # One member before and after a renewal.
    quota: for(lifetime <- [120_000, 180_000], do: issue.(config, quota_id, lifetime, now)),
    # More members than the relay has room for.
    crowd: for(_ <- 1..40, do: issue.(config, VoiceTurn.new_relay_id(), 180_000, now)),
    short: issue.(config, VoiceTurn.new_relay_id(), 25_000, now),
    # A real credential from ten minutes ago, for a lease that has ended.
    expired: issue.(config, id, 60_000, now - 600_000),
    wrong_secret: issue.(load.("other-secret"), id, 180_000, now)
  })
)
