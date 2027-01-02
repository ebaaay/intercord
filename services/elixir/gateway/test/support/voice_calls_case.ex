defmodule Intercord.Gateway.VoiceCallsCase do
  @moduledoc """
  `VoiceCalls` with the real leases. The test plays the SFU and the worker, and
  `VoiceClient` stands in for each socket.
  """
  use ExUnit.CaseTemplate

  alias Intercord.Gateway.{VoiceCalls, VoiceClient, VoiceGrant, VoiceLeases, VoiceSfu, VoiceTurn}
  import VoiceClient, only: [person: 0, run: 2]

  @origin "https://intercord.test"
  @scope {@origin, "community"}
  @config %{origin: @origin, community: "community", key: :binary.copy(<<7>>, 32)}
  @turn %VoiceTurn{urls: ["turn:turn.example.org:3478?transport=udp"], secret: String.duplicate("a", 64)}

  using do
    quote do
      import Intercord.Gateway.VoiceCallsCase
      import Intercord.Gateway.VoiceClient, only: [person: 0, run: 2]
      alias Intercord.Gateway.{VoiceCalls, VoiceClient, VoiceLeases, VoiceSfu}

      @scope {"https://intercord.test", "community"}
    end
  end

  def options, do: [config: @config, turn: @turn]

  # A stand-in does not ask for its changes by itself. With the tag `:real_pace` it is
  # cut off for that, as a real client is.
  setup context do
    start_supervised!(VoiceLeases)
    sfu = start_sfu(self(), :sfu)
    options = if context[:real_pace], do: options(), else: [{:slow_ms, 600_000} | options()]
    calls = start_supervised!({VoiceCalls, options}, restart: :temporary)
    {:ok, calls: calls, sfu: sfu}
  end

  @doc "An SFU that passes every request on to the test. It stops before the next test."
  def start_sfu(test, id) do
    parent = self()

    play = fn ->
      Process.register(self(), VoiceSfu)
      send(parent, {:playing, self()})
      play_sfu(test)
    end

    sfu = start_supervised!({Task, play}, id: id)
    assert_receive {:playing, ^sfu}
    sfu
  end

  defp play_sfu(test) do
    receive do
      {:"$gen_call", from, :subscribe} -> GenServer.reply(from, {:ok, self()})
      {:"$gen_call", from, {:request, request}} -> send(test, {:sfu, from, request})
      {:sync, from, ref} -> send(from, {:synced, ref})
      _ -> :ok
    end

    play_sfu(test)
  end

  def event(calls, event), do: send(calls, {:voice_sfu, event})

  @doc "The state, after every request so far has reached the test."
  def settle(calls) do
    state = :sys.get_state(calls)
    ref = make_ref()
    send(VoiceSfu, {:sync, self(), ref})
    assert_receive {:synced, ^ref}
    state
  end

  def nothing_asked(calls), do: settle(calls) && refute_received({:sfu, _, _})

  # A person in the room, with the slots at the SFU. `hears` and `heard_by` are
  # `{seat, slot}` pairs.
  def join(name, changes \\ %{}, hears \\ [], heard_by \\ []) do
    seat = enter(name, changes)
    offer(seat)
    {from, request} = opened(seat)
    answer(from, seat, hears, heard_by)
    assert_receive {^name, {:answer, "answer", view}}
    Map.merge(seat, %{view: view, request: request})
  end

  @doc "A camera or screen of somebody in the room, sent or watched, as far as its answer."
  def show(name, person, source, seat \\ "send", changes \\ %{}) do
    picture = enter(name, Map.merge(%{person: Map.take(person, [:member, :session]), source: source, seat: seat}, changes))
    offer(picture)
    {from, request} = opened(picture)
    answer(from, picture)
    assert_receive {^name, {:answer, "answer", nil}}
    Map.put(picture, :request, request)
  end

  def enter(name, changes \\ %{}) do
    pid = VoiceClient.start(name)
    person = changes[:person] || person()
    assert {:ok, lease, ready} = VoiceClient.enter(pid, @scope, person, changes)
    Map.merge(person, %{name: name, pid: pid, id: lease.seat_id, lease: lease, ready: ready})
  end

  def offer(seat, sdp \\ "offer"), do: run(seat.pid, fn -> VoiceCalls.offer(seat.id, sdp) end)
  def flag(seat, flag, value), do: run(seat.pid, fn -> VoiceCalls.flag(seat.id, flag, value) end)

  def opened(%{id: id}) do
    assert_receive {:sfu, from, {:open, %{seat_id: ^id} = request}}
    {from, request}
  end

  def answer(from, seat, hears \\ [], heard_by \\ []) do
    places = &for {other, slot} <- &1, do: %{seat_id: other.id, slot: slot}
    answer = %{seat_id: seat.id, expires_at: 9, sdp: "answer", hears: places.(hears), heard_by: places.(heard_by)}
    GenServer.reply(from, {:ok, answer})
  end

  def claims(grant) do
    {:ok, claims} = VoiceGrant.verify(VoiceGrant.public_key(@config), grant)
    claims
  end

  def live?(seat), do: match?({:ok, _}, VoiceLeases.held(@scope, seat.lease.token))
end
