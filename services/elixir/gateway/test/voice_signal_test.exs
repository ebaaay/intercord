defmodule Intercord.Gateway.VoiceSignalTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{VoiceResume, VoiceSignal}

  @path Path.expand("../../../../packages/protocol/voice-signal-vectors.json", __DIR__)
  @external_resource @path
  @vectors @path |> File.read!() |> Jason.decode!()

  test "classifies each shared resume outcome after decoding join" do
    seat = %{session: "one", member: "one", generation: 1, channel_id: "voice", seat: "publish", token: "one"}

    join = %{
      version: 1,
      seq: 1,
      type: "join",
      muted: false,
      deafened: false,
      takeover: false,
      resume: String.duplicate("r", 42) <> "A"
    }

    for %{"name" => name, "changes" => changes, "outcome" => expected} <- @vectors["resume"] do
      {exists, changes} = Map.pop(changes, "exists", true)
      changes = Map.new(changes, fn {key, value} -> {String.to_existing_atom(key), value} end)
      {deadlines, request} = Map.split(changes, [:hold_until, :lease_until, :answered])

      wire =
        join
        |> Map.merge(seat)
        |> Map.merge(request)
        |> Map.take(Map.keys(join) ++ [:channel_id, :seat])

      assert {:ok, %{"resume" => "rrr" <> _} = decoded} =
               VoiceSignal.decode(Jason.encode!(wire), :client, 1)

      assert decoded["channel_id"] == wire.channel_id
      assert decoded["seat"] == wire.seat
      state = Map.merge(%{hold_until: 1_200, lease_until: 2_000, answered: true}, deadlines)
      held = if exists, do: Map.merge(seat, state)
      request = seat |> Map.put(:bearer_until, 2_000) |> Map.merge(request)
      assert to_string(VoiceResume.decision(held, request, 1_000)) == expected, name
    end
  end

  test "matches every shared vector" do
    frames =
      for %{"name" => name, "seq" => seq, "ok" => ok, "frame" => frame} = vector <-
            @vectors["frames"] do
        text = expand(frame)
        result = VoiceSignal.decode(text, from(vector), seq)

        assert {name, result} ==
                 {name, if(ok, do: {:ok, Jason.decode!(text)}, else: {:error, :invalid})}

        "#{name}\t#{vector["from"]}\t#{seq}\t#{match?({:ok, _}, result)}\t#{sha256(text)}"
      end

    streams =
      for %{"name" => name, "accepted" => accepted, "frames" => frames} = vector <-
            @vectors["streams"] do
        texts = Enum.map(frames, &expand/1)

        count =
          texts
          |> Enum.with_index(1)
          |> Enum.take_while(fn {text, seq} ->
            match?({:ok, _}, VoiceSignal.decode(text, from(vector), seq))
          end)
          |> length()

        assert {name, count} == {name, accepted}
        "#{name}\t#{vector["from"]}\t#{count}\t#{sha256(Enum.join(texts, "\n"))}"
      end

    # A vector that was skipped, removed or read differently changes this hash.
    # The client suite checks the same one.
    assert sha256(Enum.join(frames ++ streams, "\n")) == @vectors["digest"]
  end

  test "refuses bytes and arguments that the shared text vectors cannot hold" do
    leave = ~s({"version":1,"seq":1,"type":"leave"})
    assert {:ok, %{"type" => "leave"}} = VoiceSignal.decode(leave, :client, 1)
    offer = fn text -> ~s({"version":1,"seq":1,"type":"offer","sdp":") <> text <> ~s("}) end

    for {data, from, seq} <- [
          {offer.(<<0xFF>>), :client, 1},
          # A lone surrogate and an overlong slash, written as raw bytes.
          {offer.(<<0xED, 0xA0, 0x80>>), :client, 1},
          {offer.(<<0xC0, 0xAF>>), :client, 1},
          {leave <> <<0xFF>>, :client, 1},
          {%{"version" => 1, "seq" => 1, "type" => "leave"}, :client, 1},
          {leave, "client", 1},
          {leave, :server, 1},
          {leave, :client, 1.0},
          {leave, :client, nil}
        ] do
      assert {:error, :invalid} = VoiceSignal.decode(data, from, seq)
    end
  end

  defp from(%{"from" => "client"}), do: :client
  defp from(%{"from" => "gateway"}), do: :gateway

  defp expand(frame) do
    Regex.replace(~r/<<(.+?)\*([0-9]+)>>/su, frame, fn _, text, count ->
      Enum.map_join(0..(String.to_integer(count) - 1), fn index ->
        String.replace(text, "{i}", String.pad_leading("#{index}", 2, "0"))
      end)
    end)
  end

  defp sha256(text), do: Base.encode16(:crypto.hash(:sha256, text), case: :lower)
end
