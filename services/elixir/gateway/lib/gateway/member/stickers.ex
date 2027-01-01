defmodule Intercord.Gateway.Member.Stickers do
  @moduledoc """
  The community's stickers on Discord's v10 routes, with the rights of custom emoji.

  The rules are in docs/expressions.md. An upload is a form with a file, as in
  Discord. Every sticker is a still picture, so `format_type` is always 1.
  """

  alias Intercord.Gateway.{MemberStore, RequestBody}
  alias Intercord.Gateway.Member.{CommunityText, DiscordApi, Expressions}
  import Intercord.Gateway.MemberGateway, only: [form_body: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]
  import Phoenix.Controller, only: [json: 2]
  import Plug.Conn, only: [put_status: 2]

  @most 5
  # The bytes of the upload, and the longest side of what is kept.
  @limits {524_288, 320}
  @max_fields 8_192
  @words ["name", "tags", "description"]

  def dispatch(conn, _, "GET", guild, ids) when length(ids) <= 1 do
    with {:ok, session} <- Expressions.access(conn, guild, MemberStore.stickers?()),
         {:ok, %{stickers: stickers}} <- list(session, guild) do
      case ids do
        [] -> {:ok, Enum.map(stickers, &shown(&1, guild))}
        [id] -> with {:ok, sticker} <- find(stickers, id), do: {:ok, shown(sticker, guild)}
      end
    end
  end

  def dispatch(conn, config, "POST", guild, []) do
    with {:ok, change} <- Expressions.uploader(conn, guild, MemberStore.stickers?()),
         {:ok, %{stickers: stickers, adds: adds, me: me}} <- list(change.session, guild, change.deadline),
         true <- adds || {:error, :missing_permissions},
         true <- length(stickers) < @most || {:error, :too_many_stickers},
         {:ok, fields} <- form(conn),
         {:ok, words, file} <- new(fields),
         {:ok, picture} <- Expressions.file(file, change, config, @limits),
         command = %{op: "sticker_add", words: words, data: picture.data},
         {:ok, %{"sticker" => id, "changed" => true}} <- Expressions.change(command, change, config),
         true <- snowflake?(id) do
      sticker = Map.merge(words, %{"id" => id, "user" => me})
      # The body was read, so the answer belongs on the connection that knows it.
      {:reply, conn |> RequestBody.finish() |> put_status(201) |> json(shown(sticker, guild))}
    else
      # Somebody else took the last place.
      {:error, 409} -> {:error, :too_many_stickers}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "PATCH", guild, [id]) do
    with {:ok, change} <- Expressions.member(conn, guild, MemberStore.stickers?()),
         {:ok, %{stickers: stickers, me: me}} <- list(change.session, guild, change.deadline),
         {:ok, sticker} <- find(stickers, id),
         # Nobody for whoever may change none. The worker decides about this one.
         true <- me != nil || {:error, :missing_permissions},
         {:ok, fields} <- Expressions.small_body(conn, @max_fields),
         {:ok, fields} <- changes(fields) do
      case update(sticker, fields, guild, change, config) do
        # Somebody else changed it. As in Discord, the last one wins.
        {:error, 409} ->
          with {:ok, sticker} <- one(change, guild, id), do: update(sticker, fields, guild, change, config)

        result ->
          result
      end
    end
  end

  def dispatch(conn, config, "DELETE", guild, [id]) do
    with {:ok, change} <- Expressions.member(conn, guild, MemberStore.stickers?()),
         {:ok, %{"id" => id}} <- one(change, guild, id) do
      case Expressions.change(%{op: "sticker_remove", sticker: id}, change, config) do
        {:ok, %{"sticker" => ^id}} -> {:ok, :empty}
        {:ok, _} -> {:error, 503}
        error -> gone(error)
      end
    end
  end

  def dispatch(_, _, _, _, _), do: {:error, 404}

  @doc "As in `c:Intercord.Gateway.MemberGateway.changes/0`."
  def changes do
    [
      {"POST", {:discord, "guilds/:id/stickers"}, :keeps_voice},
      {"PATCH", {:discord, "guilds/:id/stickers/:id"}, :keeps_voice},
      {"DELETE", {:discord, "guilds/:id/stickers/:id"}, :keeps_voice}
    ]
  end

  @doc "The stickers in a message, as the worker sends them."
  def sent?(stickers) when is_list(stickers) and length(stickers) in 1..3 do
    Enum.all?(stickers, fn
      %{"id" => id, "name" => name} = sticker -> map_size(sticker) == 2 and snowflake?(id) and line?(name, 2, 30)
      _ -> false
    end) and length(Enum.uniq_by(stickers, & &1["id"])) == length(stickers)
  end

  def sent?(_), do: false

  @doc "What the worker stores as the text of a message that has only these stickers."
  def names(stickers), do: if(sent?(stickers), do: Enum.map_join(stickers, " ", &":#{&1["name"]}:"))

  defp form(conn) do
    case form_body(conn) do
      {:error, 415} -> {:error, 400}
      result -> result
    end
  end

  defp new(%{"name" => name, "tags" => tags, "file" => file} = fields) do
    words = %{"name" => name, "tags" => tags, "description" => described(fields["description"])}
    if Map.keys(fields) -- ["file" | @words] == [] and words?(words), do: {:ok, words, file}, else: {:error, 400}
  end

  defp new(_), do: {:error, 400}

  # Each field is optional, as in Discord, but there has to be one.
  defp changes(fields) when map_size(fields) > 0 do
    fields = if is_map_key(fields, "description"), do: Map.update!(fields, "description", &described/1), else: fields
    sound = Map.merge(%{"name" => "ab", "tags" => "a", "description" => nil}, fields)
    if Map.keys(fields) -- @words == [] and words?(sound), do: {:ok, fields}, else: {:error, 400}
  end

  defp changes(_), do: {:error, 400}

  # An empty description is none.
  defp described(""), do: nil
  defp described(text), do: text

  defp words?(%{"name" => name, "tags" => tags, "description" => text}),
    do: line?(name, 2, 30) and line?(tags, 1, 200) and (is_nil(text) or line?(text, 2, 100))

  defp line?(text, least, most) do
    CommunityText.showable?(text, most) and text == String.trim(text) and length(String.codepoints(text)) >= least
  end

  defp one(change, guild, id) do
    with {:ok, %{stickers: stickers}} <- list(change.session, guild, change.deadline), do: find(stickers, id)
  end

  defp update(%{"id" => id} = sticker, fields, guild, change, config) do
    from = Map.take(sticker, @words)
    command = %{op: "sticker_update", sticker: id, from: from, words: Map.merge(from, fields)}

    case Expressions.change(command, change, config) do
      {:ok, %{"sticker" => ^id}} -> {:ok, sticker |> Map.merge(fields) |> shown(guild)}
      {:ok, _} -> {:error, 503}
      error -> gone(error)
    end
  end

  defp gone({:error, 404}), do: {:error, :unknown_sticker}
  defp gone(error), do: error

  defp list(session, guild, deadline \\ nil) do
    case MemberStore.request(%{op: "stickers", session: session, guild: guild}, deadline) do
      {:ok, %{"stickers" => stickers, "canAdd" => adds, "me" => me} = reply}
      when map_size(reply) == 3 and is_list(stickers) and is_boolean(adds) ->
        sound =
          (is_nil(me) or DiscordApi.person?(me)) and not (adds and is_nil(me)) and
            Enum.all?(stickers, &sticker?/1) and
            length(Enum.uniq_by(stickers, & &1["id"])) == length(stickers)

        if sound, do: {:ok, %{stickers: stickers, adds: adds, me: me}}, else: {:error, 503}

      {:error, 404} ->
        {:error, :unknown_guild}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp sticker?(%{"user" => user} = sticker),
    do: DiscordApi.person?(user) and sticker?(Map.delete(sticker, "user"))

  defp sticker?(%{"id" => id, "name" => _, "tags" => _, "description" => _} = sticker),
    do: map_size(sticker) == 4 and snowflake?(id) and words?(sticker)

  defp sticker?(_), do: false

  defp find(stickers, id) do
    case Enum.find(stickers, &(&1["id"] == id)) do
      nil -> {:error, :unknown_sticker}
      sticker -> {:ok, sticker}
    end
  end

  # `type` 2 is one of a community.
  defp shown(sticker, guild),
    do: Map.merge(sticker, %{"type" => 2, "format_type" => 1, "available" => true, "guild_id" => guild})
end
