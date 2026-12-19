defmodule Intercord.Gateway.DiscordHistory do
  @moduledoc "Discord's message representation for the Retro Games directory."

  @epoch 1_420_070_400_000
  @scale 4_194_304
  # Guest posts follow all of the November 7 fixtures, even after a clock rollback.
  @guest_floor (DateTime.to_unix(~U[2025-11-08 00:00:00Z], :millisecond) - @epoch) * @scale

  # LabStore calls this in durable sequence order. Old tombstones have no timestamp.
  def next_guest_id(nil, previous), do: (previous || @guest_floor) + 1

  def next_guest_id(created_at, previous) do
    max(timestamp_bits(created_at), (previous || @guest_floor) + 1)
  end

  defp timestamp_bits(timestamp) do
    {:ok, datetime, 0} = DateTime.from_iso8601(timestamp)
    (DateTime.to_unix(datetime, :millisecond) - @epoch) * @scale
  end

  def fixture_ids(channel, fixtures) do
    # Fixtures in different channels share creation times.
    suffix = :erlang.phash2(channel.id, @scale)
    Map.new(fixtures, &{&1.id, {timestamp_bits(&1.createdAt) + suffix, false}})
  end

  def page(channel, members, fixtures, recent, guest_ids, limit, before) do
    ids = fixture_ids(channel, fixtures)
    older = Enum.take_while(fixtures, fn row -> is_nil(before) or elem(ids[row.id], 0) < before end)

    (older ++ recent)
    |> Enum.take(-limit)
    |> Enum.reverse()
    |> project(channel, members, ids, guest_ids)
  end

  def project(rows, channel, members, fixtures, guest_ids) do
    authors = Map.new(members, &{&1.id, Intercord.Gateway.DiscordGuild.user(&1)})
    ids = Map.merge(fixtures, guest_ids)

    Enum.map(rows, &message(&1, channel.discordId, authors, ids))
  end

  defp message(row, channel_id, authors, ids) do
    {id, false} = Map.fetch!(ids, row.id)

    message = %{
      id: Integer.to_string(id),
      channel_id: channel_id,
      author: Map.fetch!(authors, row.authorId),
      content: row.content,
      timestamp: row.createdAt,
      edited_timestamp: row[:editedAt],
      type: 0,
      flags: 0,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      mention_everyone: false,
      intercord_id: row.id
    }

    if parent = row[:replyTo] do
      {parent_id, deleted} = Map.fetch!(ids, parent)

      reference = %{
        channel_id: channel_id,
        message_id: Integer.to_string(parent_id),
        intercord_id: parent
      }

      reply = Map.merge(message, %{type: 19, message_reference: reference})
      if deleted, do: Map.put(reply, :referenced_message, nil), else: reply
    else
      message
    end
  end
end
