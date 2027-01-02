defmodule Intercord.Gateway.BotSessionsTest do
  use ExUnit.Case, async: false

  alias Intercord.Gateway.BotSessions

  @who "fingerprint"

  setup context do
    start_supervised!({BotSessions, Keyword.merge([start_gap_ms: 0], context[:options] || [])})
    :ok
  end

  # Another connection, which stays until it is told to end.
  defp connection do
    test = self()

    pid =
      spawn(fn ->
        Process.monitor(test)
        loop(test)
      end)

    fn
      :stop ->
        monitor = Process.monitor(pid)
        Process.exit(pid, :kill)
        receive do: ({:DOWN, ^monitor, _, _, _} -> :sys.get_state(BotSessions))

      fun ->
        send(pid, {:run, fun})
        receive do: ({:ran, ^pid, result} -> result)
    end
  end

  defp loop(test) do
    receive do
      {:run, fun} -> send(test, {:ran, self(), fun.()})
      {:DOWN, _, _, _, _} -> exit(:normal)
      other -> send(test, {:told, self(), other})
    end

    loop(test)
  end

  defp session(connection, events) do
    connection.(fn ->
      {:ok, id} = BotSessions.start("bot", @who)
      :ok = BotSessions.keep(id, %{kept: true}, %{"a" => "100", "b" => :empty})
      :ok = BotSessions.record(id, [{1, :state}, {2, :state} | events])
      id
    end)
  end

  test "the next connection goes on after the last message that the client has" do
    one = connection()
    id = session(one, [{3, "a", "101"}, {4, "b", "201"}, {5, "a", "102"}, {6, :note}])
    one.(:stop)
    assert {:ok, %{kept: true}, %{"a" => "101", "b" => "201"}} = BotSessions.resume(id, "bot", @who, 4)
    # Numbers go on from there, and what was sent after it is forgotten.
    :ok = BotSessions.record(id, [{5, "a", "102"}])
    assert {:ok, _, %{"a" => "102", "b" => "201"}} = BotSessions.resume(id, "bot", @who, 5)
    assert {:ok, _, %{"a" => "100", "b" => :empty}} = BotSessions.resume(id, "bot", @who, 2)
  end

  test "nobody else resumes it, nor anybody who missed what cannot be sent again" do
    id = session(connection(), [{3, "a", "101"}])
    assert :error = BotSessions.resume(id, "other", @who, 3)
    assert :error = BotSessions.resume(id, "bot", "another token", 3)
    assert :error = BotSessions.resume("another", "bot", @who, 3)
    for seq <- [-1, 0, 1, 4], do: assert(:error = BotSessions.resume(id, "bot", @who, seq))
    assert {:ok, _, _} = BotSessions.resume(id, "bot", @who, 2)
  end

  test "the connection that lost its session records nothing more" do
    one = connection()
    id = session(one, [])
    assert {:ok, _, _} = BotSessions.resume(id, "bot", @who, 2)
    assert_receive {:told, _, :bot_replaced}
    assert :lost = one.(fn -> BotSessions.record(id, [{3, "a", "101"}]) end)
    assert :lost = one.(fn -> BotSessions.keep(id, %{}) end)
    one.(:stop)
    assert :ok = BotSessions.record(id, [{3, "a", "101"}])
    # A new one ends it for good.
    {:ok, other} = connection().(fn -> BotSessions.start("bot", @who) end)
    assert_receive :bot_replaced
    assert other != id
    assert :error = BotSessions.resume(id, "bot", @who, 3)
  end

  test "it keeps a thousand events and where each channel began before them" do
    id = session(connection(), for(n <- 3..1_500, do: {n, "a", Integer.to_string(n)}))
    assert :error = BotSessions.resume(id, "bot", @who, 499)
    assert %{sessions: %{"bot" => %{events: events}}} = :sys.get_state(BotSessions)
    assert map_size(events) == 1_000
    assert {:ok, _, %{"a" => "500", "b" => :empty}} = BotSessions.resume(id, "bot", @who, 500)
  end

  @tag options: [kept_ms: 50]
  test "after its time nobody can resume it, unless somebody has" do
    one = connection()
    id = session(one, [])
    one.(:stop)
    assert {:ok, _, _} = BotSessions.resume(id, "bot", @who, 2)
    Process.sleep(120)
    assert {:ok, _, _} = BotSessions.resume(id, "bot", @who, 2)
    two = connection()
    assert {:ok, _, _} = two.(fn -> BotSessions.resume(id, "bot", @who, 2) end)
    two.(:stop)
    Process.sleep(120)
    assert :error = BotSessions.resume(id, "bot", @who, 2)
    assert :sys.get_state(BotSessions).sessions == %{}
  end

  test "a time that ran out just before somebody came changes nothing" do
    id = session(connection(), [])
    send(BotSessions, {:over, id})
    assert {:ok, _, _} = BotSessions.resume(id, "bot", @who, 2)
  end

  @tag options: [start_gap_ms: 60_000]
  test "a bot signs in once in a while, and others do not wait for it" do
    assert {:ok, _} = BotSessions.start("bot", @who)
    assert {:error, :soon} = BotSessions.start("bot", @who)
    assert {:ok, _} = BotSessions.start("other", @who)
    assert {999, left, 1_000} = BotSessions.starts("bot")
    assert left in 86_000_000..86_400_000
  end

  test "a day has a thousand sign-ins" do
    for _ <- 1..1_000, do: assert({:ok, _} = BotSessions.start("bot", @who))
    assert {:error, :spent} = BotSessions.start("bot", @who)
    assert {0, _, _} = BotSessions.starts("bot")
  end

  # Returns the process behind the connection.
  defp arrive(connection) do
    connection.(fn ->
      :ok = BotSessions.arrive()
      self()
    end)
  end

  defp waiting, do: map_size(:sys.get_state(BotSessions).waiting)

  test "strangers have a limited number of places, and the oldest makes room" do
    [first, second, third | _] = connections = for _ <- 1..128, do: connection()
    pids = for connection <- connections, do: arrive(connection)
    refute_received {:told, _, _}
    # A place that somebody left is free.
    first.(:stop)
    arrive(connection())
    refute_received {:told, _, _}
    # Whoever has said who they are is no stranger, neither the second nor one that resumes.
    {:ok, id} = second.(fn -> BotSessions.start("bot", @who) end)
    :ok = second.(fn -> BotSessions.keep(id, %{}) end)
    assert {:ok, _, _} = third.(fn -> BotSessions.resume(id, "bot", @who, 0) end)
    assert_receive {:told, _, :bot_replaced}
    for _ <- 1..2, do: arrive(connection())
    assert waiting() == 128
    refute_received {:told, _, _}

    for n <- 3..40 do
      arrive(connection())
      pid = Enum.at(pids, n)
      assert_receive {:told, ^pid, :crowded_out}
    end

    assert waiting() == 128
    refute_received {:told, _, _}
  end

  test "one that is crowded out while it says who it is gets its session" do
    bot = connection()
    arrive(bot)
    for _ <- 1..128, do: arrive(connection())
    assert_receive {:told, _, :crowded_out}
    assert {:ok, id} = bot.(fn -> BotSessions.start("bot", @who) end)
    for _ <- 1..130, do: arrive(connection())
    assert :ok = bot.(fn -> BotSessions.record(id, [{1, :state}]) end)
    bot.(:stop)
    assert %{owner: nil} = :sys.get_state(BotSessions).sessions["bot"]
  end
end
