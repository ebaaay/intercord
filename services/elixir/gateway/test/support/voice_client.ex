defmodule Intercord.Gateway.VoiceClient do
  @moduledoc """
  Stands in for the process that keeps one client's socket. Everything that
  `VoiceCalls` tells it goes to the test as `{name, message}`.
  """

  alias Intercord.Gateway.{MemberProof, VoiceCalls, VoiceLeases}

  def start(name) do
    test = self()

    # Not linked, because `VoiceCalls` kills a client that is too slow.
    spawn(fn ->
      Process.monitor(test)
      loop(name, test)
    end)
  end

  defp loop(name, test) do
    receive do
      {:voice, message} -> send(test, {name, message})
      {:run, from, fun} -> send(from, {:ran, self(), fun.()})
      {:DOWN, _, :process, ^test, _} -> exit(:normal)
    end

    loop(name, test)
  end

  @doc "Call `VoiceCalls` as this client."
  def run(pid, fun) do
    send(pid, {:run, self(), fun})

    receive do
      {:ran, ^pid, result} -> result
    after
      5_000 -> raise "the client does not answer"
    end
  end

  def stop(pid) do
    monitor = Process.monitor(pid)
    Process.exit(pid, :kill)
    receive do: ({:DOWN, ^monitor, _, _, _} -> :ok)
  end

  def person, do: %{member: "m_" <> MemberProof.mint(), session: MemberProof.digest(MemberProof.mint())}

  @doc """
  Join as the worker has allowed it. `changes` overrides the seat and the options.
  With a token in `resume` the client comes back.
  """
  def enter(pid, scope, person, changes \\ %{}) do
    place = VoiceCalls.place(Map.merge(%{member: person.member}, Map.take(changes, [:source, :seat])))

    with :ok <- VoiceCalls.spend(if(changes[:resume], do: :resume, else: :join), place),
         do: admitted(pid, scope, person, changes)
  end

  defp admitted(pid, scope, person, changes) do
    {:ok, reservation} = VoiceLeases.reserve(scope, person.session)
    expires = System.system_time(:millisecond) + 900_000
    seat = %{member: person.member, generation: 3, channel: "voice", seat: "publish", session_expires: expires}
    seat = Map.merge(seat, Map.take(changes, [:source]))
    options = %{muted: false, deafened: false, takeover: false, resume: false, session: person.session}
    VoiceCalls.enter(reservation, override(seat, changes), override(options, changes), pid)
  end

  defp override(map, changes), do: Map.merge(map, Map.take(changes, Map.keys(map)))
end
