defmodule Intercord.Gateway.VoiceSfuWire do
  @moduledoc """
  Strict encoder and decoder for the messages between the gateway and the SFU.

  `docs/sfu-protocol.md` defines them and `services/sfu/src/wire.rs` is the other
  side. The SFU ends the connection over a message that it cannot read, so
  `encode/3` refuses every value outside the documented limits.
  """

  alias Intercord.Gateway.VoiceSignal

  @max_slots 16
  @max_room 64
  @max_sdp 4_096 + (1 + @max_slots) * 1_536
  # JSON escaping at most doubles a description. The rest has room for a grant.
  @max_frame 2 * @max_sdp + 16_384
  @max_grant 8_192
  @max_seats 1_024
  @max_integer 9_007_199_254_740_991

  @codes %{
    "grant" => :grant,
    "ended" => :ended,
    "offer" => :offer,
    "limit" => :limit,
    "unsynced" => :unsynced,
    "unknown" => :unknown
  }
  @reasons %{"expired" => :expired, "media" => :media, "unconfirmed" => :unconfirmed}

  @doc "The largest body in either direction."
  def max_frame, do: @max_frame

  @doc """
  Encode one request for the community `{origin, community}`. `{:error, :offer}` is the
  client's fault and `{:error, :invalid}` the gateway's.
  """
  def encode(id, scope, request) do
    with %{} = fields <- fields(request, scope),
         body = fields |> Map.merge(%{version: 1, id: id}) |> Jason.encode!(),
         true <- byte_size(body) <= @max_frame do
      {:ok, body}
    else
      :offer -> {:error, :offer}
      _ -> {:error, :invalid}
    end
  end

  defp fields(
         {:open,
          %{seat_id: seat, channel_id: channel, grant: grant, muted: muted, deafened: deafened, sdp: sdp}},
         {origin, community}
       )
       when is_boolean(muted) and is_boolean(deafened) do
    # The seat ID is inside the grant. The answer must name the same one.
    if seat?(seat) and channel?(channel) and grant?(grant) do
      body = %{
        type: "open",
        origin: origin,
        community: community,
        channel_id: channel,
        grant: grant,
        muted: muted,
        deafened: deafened,
        sdp: sdp
      }

      if sdp?(sdp), do: body, else: :offer
    end
  end

  defp fields({:restart, seat, sdp}, _),
    do: if(seat?(seat), do: if(sdp?(sdp), do: %{type: "restart", seat_id: seat, sdp: sdp}, else: :offer))

  defp fields({:renew, seat, grant}, _),
    do: if(seat?(seat) and grant?(grant), do: %{type: "renew", seat_id: seat, grant: grant})

  defp fields({:set, seat, muted, deafened}, _) when is_boolean(muted) and is_boolean(deafened),
    do: if(seat?(seat), do: %{type: "set", seat_id: seat, muted: muted, deafened: deafened})

  defp fields({:close, seat}, _), do: if(seat?(seat), do: %{type: "close", seat_id: seat})

  defp fields({:close_community, before, keep}, {origin, community}),
    do: %{type: "close_community", origin: origin, community: community, before: before, keep: keep}

  defp fields({:health}, _), do: %{type: "health"}
  defp fields(_, _), do: nil

  @doc "Decode one body. Anything but the exact format is `:error`."
  def decode("{" <> _ = body) when byte_size(body) <= @max_frame do
    with {:ok, %Jason.OrderedObject{} = document} <- Jason.decode(body, objects: :ordered_objects),
         {:ok, %{"version" => 1, "type" => type} = message} <- VoiceSignal.normalize(document) do
      case Map.drop(message, ["version", "type"]) do
        %{"id" => id} = fields when is_integer(id) and id in 0..@max_integer ->
          if reply = reply(type, Map.delete(fields, "id")), do: {:reply, id, reply}, else: :error

        fields ->
          if event = event(type, fields), do: {:event, event}, else: :error
      end
    else
      _ -> :error
    end
  end

  def decode(_), do: :error

  defp reply(
         "answer",
         %{"seat_id" => seat, "expires_at" => expires, "sdp" => sdp, "hears" => hears, "heard_by" => heard_by} =
           fields
       )
       when map_size(fields) == 5 do
    if seat?(seat) and integer?(expires) and sdp?(sdp) and places?(hears, @max_slots, seat) and
         places?(heard_by, @max_room - 1, seat) and hears |> Enum.map(& &1["slot"]) |> distinct_slots?() do
      {:answer,
       %{seat_id: seat, expires_at: expires, sdp: sdp, hears: places(hears), heard_by: places(heard_by)}}
    end
  end

  defp reply("restarted", %{"sdp" => sdp} = fields) when map_size(fields) == 1,
    do: if(sdp?(sdp), do: {:restarted, sdp})

  defp reply("renewed", %{"expires_at" => expires} = fields) when map_size(fields) == 1,
    do: if(integer?(expires), do: {:renewed, expires})

  defp reply("done", fields) when map_size(fields) == 0, do: :done

  defp reply(
         "health",
         %{"seats" => seats, "connected" => connected, "rooms" => rooms, "max_seats" => max_seats} = fields
       )
       when map_size(fields) == 4 do
    if Enum.all?([seats, connected, rooms, max_seats], &integer?/1),
      do: {:health, %{seats: seats, connected: connected, rooms: rooms, max_seats: max_seats}}
  end

  defp reply("refused", %{"code" => code} = fields)
       when map_size(fields) == 1 and is_map_key(@codes, code),
       do: {:refused, @codes[code]}

  defp reply(_, _), do: nil

  defp event("hello", %{"seats" => seats} = fields) when map_size(fields) == 1 and is_list(seats) do
    if length(seats) <= @max_seats and Enum.all?(seats, &seat?/1) and unique?(seats), do: {:hello, seats}
  end

  defp event("connected", %{"seat_id" => seat} = fields) when map_size(fields) == 1,
    do: if(seat?(seat), do: {:connected, seat})

  defp event("speaking", %{"seat_id" => seat, "speaking" => speaking} = fields)
       when map_size(fields) == 2 and is_boolean(speaking),
       do: if(seat?(seat), do: {:speaking, seat, speaking})

  defp event("slot", %{"seat_id" => seat, "speaker_id" => speaker, "slot" => slot} = fields)
       when map_size(fields) == 3,
       do: if(seat?(seat) and seat?(speaker) and seat != speaker and slot?(slot), do: {:slot, seat, speaker, slot})

  defp event("seat_closed", %{"seat_id" => seat, "reason" => reason} = fields)
       when map_size(fields) == 2 and is_map_key(@reasons, reason),
       do: if(seat?(seat), do: {:closed, seat, @reasons[reason]})

  defp event(_, _), do: nil

  # A slot is null while the listener's free ones rest.
  defp places?(places, maximum, own) do
    is_list(places) and length(places) <= maximum and
      Enum.all?(places, fn
        %{"seat_id" => seat, "slot" => slot} = place when map_size(place) == 2 ->
          seat?(seat) and seat != own and (slot == nil or slot?(slot))

        _ ->
          false
      end) and unique?(Enum.map(places, & &1["seat_id"]))
  end

  defp places(places), do: for(%{"seat_id" => seat, "slot" => slot} <- places, do: %{seat_id: seat, slot: slot})

  # The new seat hears everyone at once, each in a slot of their own.
  defp distinct_slots?(slots), do: nil not in slots and unique?(slots)

  defp unique?(values), do: length(values) == length(Enum.uniq(values))
  defp slot?(value), do: is_integer(value) and value in 0..(@max_slots - 1)
  defp integer?(value), do: is_integer(value) and value in 0..@max_integer
  defp channel?(id), do: is_binary(id) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, id)

  # The last character of 16 encoded bytes has only four canonical values.
  defp seat?(id), do: is_binary(id) and Regex.match?(~r/\A[A-Za-z0-9_-]{21}[AQgw]\z/, id)

  defp grant?(grant),
    do:
      is_binary(grant) and byte_size(grant) <= @max_grant and
        Regex.match?(~r/\Aicvg[23]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}\z/, grant)

  defp sdp?(sdp),
    do: is_binary(sdp) and byte_size(sdp) in 1..@max_sdp and Regex.match?(~r/\A[\r\n\x20-\x7E]+\z/, sdp)
end
