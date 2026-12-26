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

issue = fn config, lifetime, at ->
  lease = %{member: "m_member", channel: "voice", seat: "publish", expires_at: at + lifetime}
  {:ok, turn} = VoiceTurn.issue(config, lease, at)
  turn
end

File.write!(
  Path.join(dir, "credentials.json"),
  Jason.encode!(%{
    valid: issue.(config, 120_000, now),
    quota: issue.(config, 120_000, now),
    short: issue.(config, 20_000, now),
    # A real credential from ten minutes ago, for a lease that has ended.
    expired: issue.(config, 60_000, now - 600_000),
    wrong_secret: issue.(load.("other-secret"), 120_000, now)
  })
)
