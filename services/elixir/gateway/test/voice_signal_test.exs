defmodule Intercord.Gateway.VoiceSignalTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{VoiceResume, VoiceSignal}

  @path Path.expand("../../../../packages/protocol/voice-signal-vectors.json", __DIR__)
  @external_resource @path
  @vectors @path |> File.read!() |> Jason.decode!()
  @path_v2 Path.expand("../../../../packages/protocol/voice-signal-v2-vectors.json", __DIR__)
  @external_resource @path_v2
  @vectors_v2 @path_v2 |> File.read!() |> Jason.decode!()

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
    check(@vectors, [1])
    check(@vectors_v2, [2])
  end

  test "version 2 changes nothing but the join of a picture, the participants and one reason" do
    same =
      for %{"name" => name, "seq" => seq, "ok" => ok, "frame" => frame} = vector <- @vectors["frames"],
          text = expand(frame),
          reduce: 0 do
        same ->
          result = VoiceSignal.decode(text, from(vector), seq)
          # A connection that may still choose reads both, and a chosen one only its own.
          assert {name, VoiceSignal.decode(text, from(vector), seq, [1, 2])} == {name, widened(text, result, vector)}
          if ok, do: assert({name, VoiceSignal.decode(text, from(vector), seq, [2])} == {name, {:error, :invalid}})

          if text =~ ~s("version":1,) do
            # A member in there lacks who shows a picture.
            expected = ok and not (text =~ ~s("type":"participants","set":[{))
            in_v2 = String.replace(text, ~s("version":1), ~s("version":2))
            assert {name, match?({:ok, _}, VoiceSignal.decode(in_v2, from(vector), seq, [2]))} == {name, expected}
            if expected, do: same + 1, else: same
          else
            same
          end
      end

    assert same > 20
  end

  # One vector of version 1 is a frame of version 2.
  defp widened(text, _, %{"name" => "version 2"} = vector), do: VoiceSignal.decode(text, from(vector), 1, [2])
  defp widened(_, result, _), do: result

  defp check(vectors, versions) do
    frames =
      for %{"name" => name, "seq" => seq, "ok" => ok, "frame" => frame} = vector <-
            vectors["frames"] do
        text = expand(frame)
        result = VoiceSignal.decode(text, from(vector), seq, versions)

        assert {name, result} ==
                 {name, if(ok, do: {:ok, Jason.decode!(text)}, else: {:error, :invalid})}

        "#{name}\t#{vector["from"]}\t#{seq}\t#{match?({:ok, _}, result)}\t#{sha256(text)}"
      end

    streams =
      for %{"name" => name, "accepted" => accepted, "frames" => frames} = vector <-
            vectors["streams"] do
        texts = Enum.map(frames, &expand/1)

        count =
          texts
          |> Enum.with_index(1)
          |> Enum.take_while(fn {text, seq} ->
            match?({:ok, _}, VoiceSignal.decode(text, from(vector), seq, versions))
          end)
          |> length()

        assert {name, count} == {name, accepted}
        "#{name}\t#{vector["from"]}\t#{count}\t#{sha256(Enum.join(texts, "\n"))}"
      end

    # A vector that was skipped, removed or read differently changes this hash.
    # The client suite checks the same one.
    assert sha256(Enum.join(frames ++ streams, "\n")) == vectors["digest"]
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

    for versions <- [[], [2], [3], nil, 1], do: assert({:error, :invalid} = VoiceSignal.decode(leave, :client, 1, versions))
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
