defmodule Intercord.Gateway.CleanUpTest do
  use ExUnit.Case, async: false
  import ExUnit.CaptureLog

  alias Intercord.Gateway.{CleanUp, MemberStore}

  # The test process stands in for the storage worker.
  setup do
    Process.register(self(), MemberStore)
    :ok
  end

  defp start(opts), do: start_supervised!({CleanUp, opts})

  defp answer(reply) do
    assert_receive {:"$gen_call", from, {_deadline, bytes, _max}}, 1_000
    assert Jason.decode!(bytes) == %{"op" => "clean_up"}
    GenServer.reply(from, reply)
  end

  defp counts(aside, removed, kept, more),
    do: %{"ok" => true, "setAside" => aside, "removed" => removed, "kept" => kept, "more" => more}

  test "it goes on soon while there is progress, and otherwise waits" do
    log =
      capture_log(fn ->
        pid = start(first: 1, more: 1, pause: 60_000)
        answer(counts(50, 0, 0, true))
        answer(counts(0, 3, 1, true))
        # Nothing moved, so asking again at once would not help.
        answer(counts(0, 0, 50, true))
        refute_receive {:"$gen_call", _, _}, 100
        assert Process.alive?(pid)
      end)

    assert log =~ "50 set aside, 0 removed, 0 kept"
    assert log =~ "0 set aside, 3 removed, 1 kept"
  end

  test "no answer, an old worker or a strange answer only waits for the next turn" do
    pid = start(first: 1, more: 60_000, pause: 1)

    log =
      capture_log(fn ->
        for reply <- [
              nil,
              :not_sent,
              %{"ok" => false, "error" => "invalid"},
              %{"ok" => false, "error" => "unavailable"},
              %{"ok" => true},
              %{counts(1, 1, 1, true) | "removed" => "many"},
              Map.put(counts(1, 1, 1, true), "file", "secret.txt"),
              counts(0, 0, 0, false)
            ],
            do: answer(reply)

        answer(counts(0, 0, 0, false))
      end)

    refute log =~ "clean-up"
    refute log =~ "secret"
    assert Process.alive?(pid)
  end
end
