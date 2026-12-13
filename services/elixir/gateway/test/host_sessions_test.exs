defmodule Intercord.Gateway.HostSessionsTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.HostSessions

  @origin "https://chat.example"
  @community "retro"

  setup do
    clock = :atomics.new(1, [])
    store = start_supervised!({HostSessions, clock: fn -> :atomics.get(clock, 1) end})
    %{store: store, clock: clock}
  end

  test "tokens are opaque and only digests are retained", %{store: store} do
    {:ok, token} = HostSessions.issue(store, @origin, @community, "alice")
    assert {:ok, <<_::256>>} = Base.url_decode64(token, padding: false)
    digest = :crypto.hash(:sha256, token)
    state = :sys.get_state(store)
    assert %{sessions: %{^digest => %{subject: "alice"}}} = state
    assert :nomatch = :binary.match(:erlang.term_to_binary(state), token)
  end

  test "revoking a session leaves other devices and members signed in", %{store: store} do
    {:ok, first} = HostSessions.issue(store, @origin, @community, "alice")
    {:ok, second} = HostSessions.issue(store, @origin, @community, "alice")
    {:ok, bob} = HostSessions.issue(store, @origin, @community, "bob")
    refute first == second
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, @community, first)
    assert :ok = HostSessions.revoke(store, @origin, @community, first)
    assert {:error, :unauthorized} = HostSessions.authenticate(store, @origin, @community, first)
    assert {:error, :unauthorized} = HostSessions.leave(store, @origin, @community, first)
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, @community, second)
    assert {:ok, "bob"} = HostSessions.authenticate(store, @origin, @community, bob)
  end

  test "leaving affects exactly one member in one host and community", %{store: store} do
    other = "https://other.example"
    {:ok, first} = HostSessions.issue(store, @origin, @community, "alice")
    {:ok, second} = HostSessions.issue(store, @origin, @community, "alice")
    {:ok, bob} = HostSessions.issue(store, @origin, @community, "bob")
    {:ok, elsewhere} = HostSessions.issue(store, other, @community, "alice")
    {:ok, arcade} = HostSessions.issue(store, @origin, "arcade", "alice")

    for {host, id} <- [{other, @community}, {@origin, "arcade"}] do
      assert {:error, :unauthorized} = HostSessions.authenticate(store, host, id, first)
      assert {:error, :unauthorized} = HostSessions.revoke(store, host, id, first)
      assert {:error, :unauthorized} = HostSessions.leave(store, host, id, first)
    end

    assert :ok = HostSessions.leave(store, @origin, @community, first)

    # A fresh admission can issue a new token, never revive the previous ones.
    {:ok, fresh} = HostSessions.issue(store, @origin, @community, "alice")
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, @community, fresh)

    for token <- [first, second] do
      assert {:error, :unauthorized} =
               HostSessions.authenticate(store, @origin, @community, token)
    end

    assert {:ok, "bob"} = HostSessions.authenticate(store, @origin, @community, bob)
    assert {:ok, "alice"} = HostSessions.authenticate(store, other, @community, elsewhere)
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, "arcade", arcade)
  end

  test "restarting the store forgets issued sessions", %{store: store} do
    {:ok, token} = HostSessions.issue(store, @origin, @community, "alice")
    stop_supervised!(HostSessions)
    restarted = start_supervised!(HostSessions)

    assert {:error, :unauthorized} =
             HostSessions.authenticate(restarted, @origin, @community, token)
  end

  test "the default 15-minute lifetime does not slide on use", %{store: store, clock: clock} do
    {:ok, token} = HostSessions.issue(store, @origin, @community, "alice")
    :atomics.put(clock, 1, 899_999)
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, @community, token)
    :atomics.put(clock, 1, 900_000)
    assert {:error, :unauthorized} = HostSessions.authenticate(store, @origin, @community, token)
  end

  test "expiry is exclusive and independent of housekeeping", %{store: store, clock: clock} do
    {:ok, short} = HostSessions.issue(store, @origin, @community, "alice", 1)
    {:ok, long} = HostSessions.issue(store, @origin, @community, "alice", 3600)
    :atomics.put(clock, 1, 999)
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, @community, short)
    :atomics.put(clock, 1, 1000)
    assert {:error, :unauthorized} = HostSessions.authenticate(store, @origin, @community, short)
    assert {:error, :unauthorized} = HostSessions.revoke(store, @origin, @community, short)
    assert {:error, :unauthorized} = HostSessions.leave(store, @origin, @community, short)

    send(store, :cleanup)
    assert map_size(:sys.get_state(store).sessions) == 1
    assert {:ok, "alice"} = HostSessions.authenticate(store, @origin, @community, long)
  end

  test "only canonical hosts, valid IDs and bounded TTLs are accepted", %{store: store} do
    for origin <- [
          "http://chat.example",
          "https://CHAT.example",
          "https://chat.example:443",
          "https://chat.example/",
          "https://chat.example/retro",
          "https://127.0.0.1",
          "https://bad-.example",
          nil
        ] do
      assert {:error, :invalid_session} = HostSessions.issue(store, origin, @community, "alice")
    end

    for ttl <- [0, -1, 1.5, 3601, nil] do
      assert {:error, :invalid_session} =
               HostSessions.issue(store, @origin, @community, "alice", ttl)
    end

    for id <- ["", "a b", String.duplicate("a", 129), nil] do
      assert {:error, :invalid_session} = HostSessions.issue(store, @origin, id, "alice")
      assert {:error, :invalid_session} = HostSessions.issue(store, @origin, @community, id)
    end

    assert {:error, :invalid_session} = HostSessions.issue(store, @origin, @community, "guest")
    assert {:error, :unauthorized} = HostSessions.authenticate(store, @origin, @community, nil)
    assert :sys.get_state(store).sessions == %{}
  end
end
