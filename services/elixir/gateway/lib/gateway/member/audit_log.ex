defmodule Intercord.Gateway.Member.AuditLog do
  @moduledoc """
  What moderators did, one page at a time. The worker decides who may read it.
  The answer has Discord's field names, see docs/audit-log.md.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberProof, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [bearer: 1]

  @max_id Fields.max_sequence()
  @max_page 50
  @max_action 65_535
  @max_changes 25
  @max_value 256

  @impl true
  def dispatch(conn, _, "GET", {:community, "/audit-log"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, page} <- page(conn.query_string),
         {:ok, response} <- MemberStore.request(Map.merge(page, %{op: "audit_log", session: session})),
         true <- valid_page?(response, page) do
      {:ok, %{entries: Enum.map(response["entries"], &shown/1), next: response["next"]}}
    else
      # The page is checked, so only a worker without this command refuses it.
      {:error, 422} -> {:error, 404}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, "/audit-log"}), do: true
  def query?(_, _), do: false

  @impl true
  def changes, do: []

  # Each field at most once, and in its one form.
  defp page(""), do: {:ok, %{limit: @max_page}}

  defp page(query) do
    query
    |> String.split("&")
    |> Enum.reduce_while({:ok, %{}}, fn field, {:ok, page} ->
      with [name, value] <- String.split(field, "=", parts: 2),
           {key, value} when not is_map_key(page, key) <- field(name, value) do
        {:cont, {:ok, Map.put(page, key, value)}}
      else
        _ -> {:halt, {:error, 400}}
      end
    end)
    |> case do
      {:ok, page} -> {:ok, Map.put_new(page, :limit, @max_page)}
      error -> error
    end
  end

  defp field("before", value), do: if(number(value, @max_id), do: {:before, value})
  defp field("actor", value), do: if(MemberProof.member?(value), do: {:actor, value})
  defp field("action", value), do: with(n when is_integer(n) <- number(value, @max_action), do: {:action, n})
  defp field("limit", value), do: with(n when is_integer(n) <- number(value, @max_page), do: {:limit, n})
  defp field(_, _), do: nil

  defp number(value, max) do
    with true <- is_binary(value) and Regex.match?(~r/\A[1-9][0-9]{0,18}\z/, value),
         number when number <= max <- String.to_integer(value) do
      number
    else
      _ -> nil
    end
  end

  # `next` is the last entry that the worker looked at. Without a filter that is
  # the last one of the page.
  defp valid_page?(%{"entries" => entries, "next" => next} = response, page)
       when map_size(response) == 2 and is_list(entries) and length(entries) <= page.limit do
    before = if page[:before], do: String.to_integer(page.before), else: @max_id + 1

    if Enum.all?(entries, &valid_entry?(&1, page)) do
      ids = Enum.map(entries, &String.to_integer(&1["id"]))
      last = List.last(ids, before)
      filtered = is_map_key(page, :actor) or is_map_key(page, :action)

      Fields.strictly_increasing?(Enum.reverse([before | ids])) and
        (is_nil(next) or valid_next?(number(next, @max_id), last, ids, filtered))
    else
      false
    end
  end

  defp valid_page?(_, _), do: false

  defp valid_next?(nil, _, _, _), do: false
  defp valid_next?(next, last, ids, false), do: ids != [] and next == last
  defp valid_next?(next, last, [], true), do: next < last
  defp valid_next?(next, last, _, true), do: next <= last

  defp valid_entry?(%{"id" => id, "action" => action, "actor" => actor} = entry, page) do
    is_integer(number(id, @max_id)) and is_integer(action) and action in 1..@max_action and
      (is_nil(actor) or MemberProof.member?(actor)) and
      action == Map.get(page, :action, action) and actor == Map.get(page, :actor, actor) and
      entry |> Map.drop(["id", "action", "actor"]) |> Enum.all?(&valid_field?/1)
  end

  defp valid_entry?(_, _), do: false

  defp valid_field?({name, value}) when name in ["target", "channel"], do: Fields.valid_id?(value)
  defp valid_field?({"reason", value}), do: Fields.valid_reason?(value)
  defp valid_field?({"count", value}), do: is_integer(value) and value in 1..@max_id
  defp valid_field?({"cut", value}), do: value == true

  defp valid_field?({"changes", value}),
    do: is_list(value) and length(value) in 1..@max_changes and Enum.all?(value, &valid_change?/1)

  defp valid_field?(_), do: false

  defp valid_change?(%{"key" => key} = change) do
    # Not only today's keys: a newer worker may write others.
    is_binary(key) and Regex.match?(~r/\A[$A-Za-z0-9_]{1,64}\z/, key) and
      (is_map_key(change, "old") or is_map_key(change, "new")) and
      Enum.all?(change, fn
        {"key", _} -> true
        {name, value} when name in ["id", "about"] -> Fields.valid_id?(value)
        {name, value} when name in ["old", "new"] -> valid_value?(value)
        _ -> false
      end)
  end

  defp valid_change?(_), do: false

  defp valid_value?(value) when is_binary(value),
    do: byte_size(value) <= 4 * @max_value and length(String.to_charlist(value)) <= @max_value

  defp valid_value?(value), do: is_boolean(value) or (is_integer(value) and abs(value) <= @max_id)

  defp shown(entry) do
    options =
      for {from, to, show} <- [{"channel", :channel_id, & &1}, {"count", :count, &Integer.to_string/1}],
          is_map_key(entry, from),
          into: %{},
          do: {to, show.(entry[from])}

    %{id: entry["id"], action_type: entry["action"], user_id: entry["actor"], target_id: entry["target"]}
    |> Map.merge(if options == %{}, do: %{}, else: %{options: options})
    |> Map.merge(renamed(entry, %{"reason" => :reason, "cut" => :cut}))
    |> then(fn shown ->
      changes = Enum.map(Map.get(entry, "changes", []), &change/1)
      if changes == [], do: shown, else: Map.put(shown, :changes, changes)
    end)
  end

  defp change(change) do
    renamed(change, %{
      "key" => :key,
      "id" => :target_id,
      "about" => :about_id,
      "old" => :old_value,
      "new" => :new_value
    })
  end

  defp renamed(fields, names),
    do: for({from, to} <- names, is_map_key(fields, from), into: %{}, do: {to, fields[from]})
end
