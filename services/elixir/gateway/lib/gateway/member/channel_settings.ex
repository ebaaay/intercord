defmodule Intercord.Gateway.Member.ChannelSettings do
  @moduledoc """
  Creating, changing, moving and deleting one channel or category.

  The worker decides who may do this and for which channels. A request names
  what the member saw, so the worker can tell when someone else was faster.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.{CommunityText, Directory, Fields}
  import Fields, only: [valid_id?: 1]
  import MemberGateway, only: [bearer: 1, body: 1]

  @prefix "/channel-settings"
  @types ~w(category text announcement forum voice)
  @convertible ~w(text announcement)
  @max_name 100
  @max_topic 1024
  @max_slowmode 21_600

  @impl true
  def dispatch(conn, _, "GET", {:community, @prefix <> "/" <> id}) do
    with {:ok, session} <- bearer(conn),
         true <- valid_id?(id) || {:error, 404},
         {:ok, response} <- MemberStore.request(%{op: "channel_settings", session: session, channel: id}),
         true <- valid_settings?(response, id) do
      {:ok, response}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "POST", {:community, @prefix}),
    do: change(conn, config, &create/1)

  def dispatch(conn, config, method, {:community, @prefix <> "/" <> rest}) do
    case {method, String.split(rest, "/")} do
      {"PATCH", [id]} -> change(conn, config, &update(&1, id), id)
      # Not a DELETE, because the content of one has no defined meaning.
      {"POST", [id, "delete"]} -> change(conn, config, &delete(&1, id), id)
      {"POST", [id, "move"]} -> change(conn, config, &move(&1, id), id)
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  # Deleting a voice channel must end its calls. No other change takes a right
  # from anyone: a moved channel keeps its permissions.
  @impl true
  def changes do
    [
      {"POST", {:community, @prefix}, :keeps_voice},
      {"PATCH", {:community, @prefix <> "/:id"}, :keeps_voice},
      {"POST", {:community, @prefix <> "/:id/move"}, :keeps_voice},
      {"POST", {:community, @prefix <> "/:id/delete"}, :ends_voice}
    ]
  end

  defp change(conn, config, command, id \\ nil) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         true <- is_nil(id) or valid_id?(id) or {:error, 404},
         %{request_id: request} = fields <- command.(fields),
         true <- valid_id?(request) or {:error, 422} do
      result = MemberStore.request(Map.put(fields, :session, session))
      answer(config, fields.op, id, result)
    else
      :invalid -> {:error, 422}
      {:error, _} = error -> error
    end
  end

  # Connected members reload when something changed, and when the answer was lost
  # and something may have. A repeated request wrote nothing.
  defp answer(config, op, id, result) do
    case result do
      {:ok, %{"channel" => channel, "retry" => retry} = response}
      when map_size(response) == 2 and is_boolean(retry) and id in [nil, channel] ->
        if valid_id?(channel) do
          if not retry, do: tell(config, op)
          {:ok, response}
        else
          {:error, 503}
        end

      {:error, 503} = error ->
        tell(config, op)
        error

      {:error, _} = error ->
        error

      _ ->
        tell(config, op)
        {:error, 503}
    end
  end

  # MemberGateway announces a deletion itself, after it has ended the calls.
  defp tell(_, "delete_channel"), do: :ok
  defp tell(config, _), do: LiveFeed.publish_catalog(config.origin, config.community)

  defp create(%{"name" => name, "type" => type, "parent" => parent, "request_id" => request} = fields)
       when type in @types do
    command = %{op: "create_channel", name: name, type: type, parent: parent, request_id: request}
    placed = is_nil(parent) or (type != "category" and valid_id?(parent))

    case Map.drop(fields, ~w(name type parent request_id)) do
      %{"forum" => forum} = rest when map_size(rest) == 1 and type == "forum" ->
        if placed and valid_name?(name) and valid_forum?(forum), do: Map.put(command, :forum, forum), else: :invalid

      rest when map_size(rest) == 0 and type != "forum" ->
        if placed and valid_name?(name), do: command, else: :invalid

      _ ->
        :invalid
    end
  end

  defp create(_), do: :invalid

  defp update(%{"changes" => changes, "request_id" => request} = fields, id)
       when map_size(fields) == 2 and is_map(changes) and map_size(changes) > 0 do
    if Enum.all?(changes, &valid_change?/1),
      do: %{op: "update_channel", channel: id, changes: changes, request_id: request},
      else: :invalid
  end

  defp update(_, _), do: :invalid

  # The old value comes from the host, perhaps from before a rule changed, so
  # only its type matters. The worker compares it with what is stored.
  defp valid_change?({field, %{"from" => from, "to" => to} = change}) when map_size(change) == 2 do
    case field do
      "name" -> is_binary(from) and valid_name?(to)
      "type" -> from in @convertible and to in @convertible
      "topic" -> (is_nil(from) or is_binary(from)) and (is_nil(to) or CommunityText.displayable?(to, @max_topic))
      "slowmode" -> slowmode?(from) and slowmode?(to)
      "guidelines" -> is_binary(from) and valid_forum?(%{"guidelines" => to, "tags" => [sample_tag()]})
      "tags" -> is_list(from) and valid_forum?(%{"guidelines" => "Rules", "tags" => to})
      _ -> false
    end
  end

  defp valid_change?(_), do: false

  defp move(%{"from" => from, "to" => to, "request_id" => request} = fields, id) when map_size(fields) == 3 do
    if place?(from) and place?(to) and to["after"] != id,
      do: %{op: "move_channel", channel: id, from: from, to: to, request_id: request},
      else: :invalid
  end

  defp move(_, _), do: :invalid

  defp place?(%{"parent" => parent, "after" => above} = place) when map_size(place) == 2,
    do: Enum.all?([parent, above], &(is_nil(&1) or valid_id?(&1)))

  defp place?(_), do: false

  defp delete(_, "general"), do: :invalid

  defp delete(%{"name" => name, "request_id" => request} = fields, id) when map_size(fields) == 2 and is_binary(name),
    do: %{op: "delete_channel", channel: id, name: name, request_id: request}

  defp delete(_, _), do: :invalid

  defp valid_name?(name), do: CommunityText.displayable?(name, @max_name)
  defp slowmode?(value), do: is_integer(value) and value in 0..@max_slowmode
  defp sample_tag, do: %{"id" => "tag", "name" => "Tag", "required" => false, "restricted" => false}

  defp valid_forum?(%{"guidelines" => guidelines, "tags" => tags} = forum) do
    Directory.valid_forum?(forum) and CommunityText.displayable?(guidelines, 2000) and
      Enum.all?(tags, &CommunityText.displayable?(&1["name"], 40))
  end

  defp valid_forum?(_), do: false

  defp valid_settings?(
         %{
           "id" => id,
           "name" => name,
           "type" => type,
           "parent" => parent,
           "topic" => topic,
           "slowmode" => slowmode,
           "forum" => forum,
           "synced" => synced
         } = settings,
         id
       ) do
    map_size(settings) == 8 and is_binary(name) and type in @types and (is_nil(parent) or valid_id?(parent)) and
      (is_nil(topic) or is_binary(topic)) and slowmode?(slowmode) and is_boolean(synced) and
      if(type == "forum", do: Directory.valid_forum?(forum), else: is_nil(forum))
  end

  defp valid_settings?(_, _), do: false
end
