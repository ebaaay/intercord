defmodule Intercord.Gateway.VoiceSignal do
  @moduledoc """
  Strict decoder for the versioned voice signaling wire format.

  This module validates wire shape only. It does not admit a member, issue a
  lease, or select an SFU. `docs/voice-chat.md` defines the messages. The
  client decoder in `apps/vencord/plugin/voiceSignal.ts` has the same limits, and
  `packages/protocol/voice-signal-vectors.json` tests both. Limits count UTF-8 bytes.
  `voice-signal-v2-vectors.json` beside it does so for version 2, with camera and screen.
  """

  # Receive slots in every offer, and the most people who can publish in a room.
  @max_slots 16
  @max_participants 64
  # The session part, then one audio section to send and one for each slot.
  @max_sdp 4_096 + (1 + @max_slots) * 1_536
  # JSON escaping at most doubles a valid description.
  @max_signal 2 * @max_sdp + 1_024
  @max_candidate 4_096
  @max_sdp_mid 256
  @max_turn_urls 4
  @max_lease_ms 60_000
  @max_seq 9_007_199_254_740_991

  # 32 random bytes. The last character has only sixteen canonical values.
  @token ~r/\A[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z/

  @closed_reasons ~w(leave session denied expired authority full replaced unavailable protocol)
  # Only for a viewer: the picture was not stopped, and may come back.
  @closed_reasons_v2 ["lost" | @closed_reasons]

  @doc """
  Decode one text frame. `from` is the sender and `seq` the next number expected
  from it: 1 for its first frame, then one more each time. Close the connection
  on any error.

  `versions` are the ones that may arrive now. All messages of a connection have the
  version of its `join`.
  """
  def decode(data, from, seq, versions \\ [1])

  def decode(data, from, seq, versions)
      when is_binary(data) and byte_size(data) in 1..@max_signal and from in [:client, :gateway] and
             is_integer(seq) and seq in 1..@max_seq and is_list(versions) do
    with {:ok, %Jason.OrderedObject{} = document} <- Jason.decode(data, objects: :ordered_objects),
         {:ok, %{"version" => version, "seq" => ^seq, "type" => type} = message} <- normalize(document),
         true <- version in [1, 2] and version in versions,
         fields = Map.drop(message, ["version", "seq", "type"]),
         true <- if(version == 2, do: valid_v2?(from, type, fields), else: valid?(from, type, fields)) do
      {:ok, message}
    else
      _ -> {:error, :invalid}
    end
  end

  def decode(_, _, _, _), do: {:error, :invalid}

  @doc false
  # Ordered objects as maps, or `:error` for a duplicate key at any depth.
  def normalize(%Jason.OrderedObject{values: pairs}) do
    keys = Enum.map(pairs, &elem(&1, 0))

    if length(keys) == length(Enum.uniq(keys)) do
      Enum.reduce_while(pairs, {:ok, %{}}, fn {key, value}, {:ok, map} ->
        case normalize(value) do
          {:ok, normalized} -> {:cont, {:ok, Map.put(map, key, normalized)}}
          :error -> {:halt, :error}
        end
      end)
    else
      :error
    end
  end

  def normalize(values) when is_list(values) do
    Enum.reduce_while(values, {:ok, []}, fn value, {:ok, normalized} ->
      case normalize(value) do
        {:ok, value} -> {:cont, {:ok, [value | normalized]}}
        :error -> {:halt, :error}
      end
    end)
    |> case do
      {:ok, values} -> {:ok, Enum.reverse(values)}
      :error -> :error
    end
  end

  def normalize(value), do: {:ok, value}

  # Version 2 adds a `join` for one camera or screen, and says in `participants` who
  # shows one. Everything else is as in version 1.
  defp valid_v2?(
         :client,
         "join",
         %{"channel_id" => channel, "source" => source, "seat" => seat, "takeover" => takeover, "resume" => resume} = fields
       )
       when map_size(fields) == 5 and is_boolean(takeover) and (resume == false or not takeover),
       do:
         matches?(channel, ~r/\A[A-Za-z0-9_-]{1,128}\z/) and source in ["camera", "screen"] and
           seat in ["send", "watch"] and (resume == false or matches?(resume, @token))

  defp valid_v2?(:gateway, "participants", %{"set" => set} = fields) when is_list(set) do
    shown = for %{"camera" => camera, "screen" => screen} <- set, do: {camera, screen}

    length(shown) == length(set) and Enum.all?(shown, fn {camera, screen} -> is_boolean(camera) and is_boolean(screen) end) and
      Enum.count(shown, &elem(&1, 0)) <= 1 and Enum.count(shown, &elem(&1, 1)) <= 1 and
      valid?(:gateway, "participants", %{fields | "set" => Enum.map(set, &Map.drop(&1, ["camera", "screen"]))})
  end

  defp valid_v2?(:gateway, "closed", %{"reason" => reason} = fields) when map_size(fields) == 1, do: reason in @closed_reasons_v2
  defp valid_v2?(from, type, fields), do: valid?(from, type, fields)

  # The last argument holds every field except version, seq and type.
  defp valid?(
         :client,
         "join",
         %{
           "channel_id" => channel,
           "seat" => seat,
           "muted" => muted,
           "deafened" => deafened,
           "takeover" => takeover,
           "resume" => resume
         } = fields
       )
       when map_size(fields) == 6 and is_boolean(muted) and is_boolean(deafened) and
              is_boolean(takeover) and (resume == false or not takeover),
       do:
         matches?(channel, ~r/\A[A-Za-z0-9_-]{1,128}\z/) and seat in ["listen", "publish"] and
           (resume == false or matches?(resume, @token))

  defp valid?(from, type, %{"sdp" => sdp} = fields)
       when {from, type} in [{:client, "offer"}, {:gateway, "answer"}] and map_size(fields) == 1,
       do: bounded_text?(sdp, @max_sdp)

  # A browser cannot add a candidate that names no section.
  defp valid?(_, "candidate", %{"candidate" => candidate} = fields) when map_size(fields) > 1 do
    Enum.all?(Map.keys(fields), &(&1 in ["candidate", "sdp_mid", "sdp_mline_index"])) and
      bounded_text?(candidate, @max_candidate) and not String.contains?(candidate, "://") and
      (not Map.has_key?(fields, "sdp_mid") or bounded_text?(fields["sdp_mid"], @max_sdp_mid)) and
      (not Map.has_key?(fields, "sdp_mline_index") or
         integer?(fields["sdp_mline_index"], 0, @max_slots))
  end

  defp valid?(:client, "mute", %{"muted" => muted} = fields) when map_size(fields) == 1,
    do: is_boolean(muted)

  defp valid?(:client, "deafen", %{"deafened" => deafened} = fields) when map_size(fields) == 1,
    do: is_boolean(deafened)

  defp valid?(:client, type, fields) when type in ["renew", "leave"] and map_size(fields) == 0,
    do: true

  defp valid?(
         :gateway,
         "ready",
         %{"expires_in_ms" => expires, "resumed" => resumed, "resume_token" => token, "turn" => turn} = fields
       )
       when map_size(fields) == 4 and is_boolean(resumed),
       do: integer?(expires, 1, @max_lease_ms) and matches?(token, @token) and valid_turn?(turn, expires)

  defp valid?(:gateway, "participants", %{"set" => set, "left" => left} = fields)
       when map_size(fields) == 2 do
    unique_list?(set, 0, @max_participants, &valid_participant?/1) and
      unique_list?(left, 0, @max_participants, &valid_member?/1) and set ++ left != [] and
      unique?(for %{"slot" => slot} <- set, slot != nil, do: slot) and
      unique?(Enum.map(set, & &1["member"]) ++ left)
  end

  defp valid?(:gateway, "speaking", %{"members" => members} = fields) when map_size(fields) == 1,
    do: unique_list?(members, 0, @max_slots, &valid_member?/1)

  # Only in a stage.
  defp valid?(:gateway, "stage", %{"hands" => hands, "invited" => invited} = fields) when map_size(fields) == 2 do
    unique_list?(hands, 0, @max_participants, &valid_member?/1) and
      unique_list?(invited, 0, @max_participants, &valid_member?/1) and unique?(hands ++ invited)
  end

  defp valid?(:gateway, "closed", %{"reason" => reason} = fields) when map_size(fields) == 1,
    do: reason in @closed_reasons

  defp valid?(_, _, _), do: false

  defp valid_turn?(
         %{"urls" => urls, "username" => username, "credential" => credential} = turn,
         lease_ms
       )
       when map_size(turn) == 4 do
    unique_list?(urls, 1, @max_turn_urls, &valid_turn_url?/1) and
      matches?(username, ~r/\A[0-9]{10}:[A-Za-z0-9_-]{1,64}\z/) and
      matches?(credential, ~r/\A[A-Za-z0-9+\/=_-]{16,128}\z/) and
      integer?(turn["expires_in_ms"], 1, lease_ms)
  end

  defp valid_turn?(_, _), do: false

  defp valid_turn_url?(url) when is_binary(url) do
    pattern = ~r/\A(turns?):([a-z0-9.-]{1,253}):([1-9][0-9]{0,4})\?transport=(udp|tcp)\z/

    case Regex.run(pattern, url, capture: :all_but_first) do
      ["turns", _, _, "udp"] ->
        false

      [_, host, port, _] ->
        String.to_integer(port) <= 65_535 and
          Enum.all?(
            String.split(host, "."),
            &matches?(&1, ~r/\A[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\z/)
          )

      nil ->
        false
    end
  end

  defp valid_turn_url?(_), do: false

  defp valid_participant?(
         %{"member" => member, "muted" => muted, "deafened" => deafened, "slot" => slot} = entry
       )
       when map_size(entry) == 4 and is_boolean(muted) and is_boolean(deafened),
       do:
         valid_member?(member) and (slot == nil or integer?(slot, 0, @max_slots - 1))

  defp valid_participant?(_), do: false

  # The last character of 32 encoded bytes has only sixteen canonical values.
  defp valid_member?(value),
    do: matches?(value, ~r/\Am_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z/)

  defp unique_list?(values, minimum, maximum, valid) do
    is_list(values) and length(values) in minimum..maximum and Enum.all?(values, valid) and
      unique?(values)
  end

  defp unique?(values), do: length(values) == length(Enum.uniq(values))

  defp integer?(value, minimum, maximum), do: is_integer(value) and value in minimum..maximum

  defp matches?(value, pattern), do: is_binary(value) and Regex.match?(pattern, value)

  defp bounded_text?(value, maximum) when is_binary(value) do
    byte_size(value) > 0 and byte_size(value) <= maximum and
      not String.contains?(value, <<0>>) and
      Enum.all?(String.to_charlist(value), fn codepoint ->
        codepoint >= 0x20 or codepoint in [0x09, 0x0A, 0x0D]
      end)
  end

  defp bounded_text?(_, _), do: false
end
