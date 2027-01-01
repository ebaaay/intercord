defmodule Intercord.Gateway.Member.Pins do
  @moduledoc "List, pin and unpin messages in a member's channel."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore, RequestBody}
  alias Intercord.Gateway.Member.{ChannelMessages, Directory, Fields, Mentions, Messages}
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]

  @page 50

  def path?(path), do: Regex.match?(~r/\A[^\/]+\/pins(\/|\z)/, path)

  @impl true
  def dispatch(conn, config, method, {:community, "/channels/" <> path}) do
    case {method, String.split(path, "/")} do
      {"GET", [channel, "pins"]} ->
        list(conn, channel)

      {method, [channel, "pins", id]} when method in ~w(PUT DELETE) ->
        write(conn, config, channel, id, method == "PUT")

      _ ->
        {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, path}), do: Regex.match?(~r/\A\/channels\/[^\/]+\/pins\z/, path)
  def query?(_, _), do: false

  @impl true
  def changes do
    for method <- ~w(PUT DELETE),
        do: {method, {:community, "/channels/:id/pins/:id"}, :keeps_voice}
  end

  defp list(conn, channel) do
    with {:ok, session} <- bearer(conn),
         true <- Fields.valid_id?(channel) || {:error, 404},
         {:ok, page} <- query(conn.query_string),
         :ok <- Directory.pins_available(),
         :ok <- Mentions.available(MemberStore.message_stickers?(), is_map_key(page, :stickers)),
         {:ok, reply} <-
           MemberStore.request(Map.merge(page, %{op: "pins", session: session, channel: channel})),
         true <- valid_page?(reply, page[:before], is_map_key(page, :stickers)) do
      {:ok, reply}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp write(conn, config, channel, id, pinned) do
    with {:ok, session} <- bearer(conn),
         true <- (Fields.valid_id?(channel) and ChannelMessages.message_id?(id)) || {:error, 404},
         {:ok, ""} <- RequestBody.read(conn, 1),
         :ok <- Directory.pins_available() do
      case MemberStore.request(%{
             op: "pin",
             session: session,
             channel: channel,
             message: id,
             pinned: pinned
           }) do
        {:ok, %{"changed" => false} = reply} when map_size(reply) == 1 ->
          {:ok, :empty}

        {:ok, %{"changed" => true} = reply} when map_size(reply) == 1 ->
          announce({:ok, :empty}, config, channel)

        {:error, _} = error ->
          announce(error, config, channel)

        _ ->
          announce({:error, 503}, config, channel)
      end
    else
      {:error, _} = error -> error
      _ -> {:error, 400}
    end
  end

  defp announce(result, config, channel),
    do: ChannelMessages.announce(result, config, channel, :update)

  defp query(""), do: {:ok, %{}}

  defp query("before=" <> value) when byte_size(value) <= 72 do
    before = URI.decode(value)
    if valid_time?(before), do: {:ok, %{before: before}}, else: {:error, 400}
  end

  # Stickers only for a client that asks, as in a page of messages.
  defp query("with=stickers"), do: {:ok, %{stickers: true}}

  defp query("with=stickers&before=" <> value) do
    with {:ok, page} <- query("before=" <> value), do: {:ok, Map.put(page, :stickers, true)}
  end

  defp query(_), do: {:error, 400}

  defp valid_page?(%{"pins" => pins, "more" => more} = page, before, stickers)
       when map_size(page) == 2 and is_boolean(more) and is_list(pins) and length(pins) <= @page do
    (not more or pins != []) and
      Enum.all?(pins, &valid_pin?(&1, stickers)) and
      Fields.strictly_increasing?(
        Enum.reverse(Enum.map(pins, & &1["pinnedAt"])) ++ List.wrap(before)
      ) and
      length(Enum.uniq_by(pins, & &1["message"]["id"])) == length(pins)
  end

  defp valid_page?(_, _, _), do: false

  defp valid_pin?(%{"pinnedAt" => time, "by" => by, "message" => %{"id" => id} = message} = pin, stickers)
       when map_size(pin) == 3 do
    valid_time?(time) and MemberProof.member?(by) and ChannelMessages.message_id?(id) and
      ChannelMessages.valid_with_stickers?(message, stickers)
  end

  defp valid_pin?(_, _), do: false

  # The worker stores timestamps from the Unix epoch through year 9999.
  defp valid_time?(time), do: Messages.valid_time?(time) and time >= "1970-01-01T00:00:00.000Z"
end
