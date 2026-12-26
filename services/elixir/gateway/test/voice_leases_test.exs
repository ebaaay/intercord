defmodule Intercord.Gateway.VoiceLeasesTest do
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{LiveFeed, VoiceLeases}

  setup do
    start_supervised!(VoiceLeases)
    start_supervised!(LiveFeed)
    :ok
  end

  test "leases are bound to scope and session and expire on renewal" do
    scope = {"https://intercord.test", "community"}
    assert {:ok, lease} = VoiceLeases.admit(scope, "session-a", "m_member", "voice", "publish", 1_000)
    assert lease.channel == "voice"
    assert lease.seat == "publish"
    assert lease.expires_at == 61_000
    assert {:ok, _} = VoiceLeases.lookup(scope, lease.token, "session-a", 1_001)
    assert {:error, :expired} = VoiceLeases.lookup(scope, lease.token, "session-b", 1_001)
    assert {:error, :expired} = VoiceLeases.lookup({"other", "community"}, lease.token, "session-a", 1_001)
    assert {:ok, renewed} = VoiceLeases.renew(scope, lease.token, "session-a", 2_000)
    assert renewed.expires_at == 62_000
    assert :ok = VoiceLeases.revoke(scope, lease.token, "session-a")
    assert {:error, :expired} = VoiceLeases.lookup(scope, lease.token, "session-a", 2_001)
  end

  test "revoking a session removes every seat lease" do
    scope = {"https://intercord.test", "community"}
    assert {:ok, listen} = VoiceLeases.admit(scope, "session-a", "m_member", "voice", "listen", 1_000)
    assert {:ok, publish} = VoiceLeases.admit(scope, "session-a", "m_member", "voice", "publish", 1_000)
    assert :ok = VoiceLeases.revoke_session(scope, "session-a")
    assert {:error, :expired} = VoiceLeases.lookup(scope, listen.token, "session-a", 1_001)
    assert {:error, :expired} = VoiceLeases.lookup(scope, publish.token, "session-a", 1_001)
  end

  test "catalog invalidation revokes every lease in its community scope" do
    scope = {"https://intercord.test", "community"}
    assert {:ok, lease} = VoiceLeases.admit(scope, "session-a", "m_member", "voice", "listen", 1_000)

    LiveFeed.publish_catalog(elem(scope, 0), elem(scope, 1))

    assert {:error, :expired} = VoiceLeases.lookup(scope, lease.token, "session-a", 1_001)
  end
end
