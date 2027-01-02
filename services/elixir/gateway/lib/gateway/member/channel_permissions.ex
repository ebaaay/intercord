defmodule Intercord.Gateway.Member.ChannelPermissions do
  @moduledoc """
  Reading and changing what roles and members may do in one channel or category.

  The worker decides who may do this and which permissions they may change.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.ChannelChange
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]
  import MemberGateway, only: [bearer: 1, body: 1]

  @prefix "/channel-permissions"
  @types ~w(category text announcement forum voice stage)
  @targets ~w(role member)
  # The limits of the worker.
  @max_changes 50
  @max_rules 1000
  @max_bits 18_446_744_073_709_551_615

  @impl true
  def dispatch(conn, _, method, {:community, @prefix <> "/" <> rest}) do
    case {method, String.split(rest, "/")} do
      {"GET", [id]} -> read(conn, id)
      {"PATCH", [id]} -> change(conn, id, &update/1)
      {"POST", [id, "sync"]} -> change(conn, id, &sync/1)
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  # Both can take the right to connect or speak from someone. The worker names
  # the voice channels.
  @impl true
  def changes do
    [
      {"PATCH", {:community, @prefix <> "/:id"}, :channels},
      {"POST", {:community, @prefix <> "/:id/sync"}, :channels}
    ]
  end

  defp read(conn, id) do
    with {:ok, session} <- bearer(conn),
         true <- valid_id?(id) || {:error, 404},
         {:ok, response} <- MemberStore.request(%{op: "channel_permissions", session: session, channel: id}),
         true <- valid_permissions?(response, id) do
      {:ok, response}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp change(conn, id, command) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         true <- valid_id?(id) || {:error, 404},
         %{request_id: request} = fields <- command.(fields),
         true <- valid_id?(request) || {:error, 422},
         result = MemberStore.request(Map.merge(fields, %{session: session, channel: id})),
         {:ok, answer} <- ChannelChange.read(result, id) do
      {:ok, answer}
    else
      :invalid -> {:error, 422}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp update(%{"changes" => changes, "request_id" => request} = fields)
       when map_size(fields) == 2 and is_list(changes) and length(changes) in 1..@max_changes do
    if Enum.all?(changes, &valid_change?/1) and distinct?(changes),
      do: %{op: "update_channel_permissions", changes: changes, request_id: request},
      else: :invalid
  end

  defp update(_), do: :invalid

  defp sync(%{"from" => from, "request_id" => request} = fields)
       when map_size(fields) == 2 and is_list(from) and length(from) <= @max_rules do
    if Enum.all?(from, &valid_rule?/1) and distinct?(from),
      do: %{op: "sync_channel_permissions", from: from, request_id: request},
      else: :invalid
  end

  defp sync(_), do: :invalid

  defp valid_change?(%{"type" => type, "id" => id, "from" => from, "to" => to} = change),
    do: map_size(change) == 4 and target?(type, id) and valid_bits?(from) and valid_bits?(to)

  defp valid_change?(_), do: false

  defp valid_rule?(%{"type" => type, "id" => id, "allow" => allow, "deny" => deny} = rule),
    do: map_size(rule) == 4 and target?(type, id) and bits?(allow) and bits?(deny)

  defp valid_rule?(_), do: false

  defp valid_bits?(%{"allow" => allow, "deny" => deny} = bits),
    do: map_size(bits) == 2 and bits?(allow) and bits?(deny)

  defp valid_bits?(_), do: false

  defp target?(type, id), do: type in @targets and valid_id?(id)
  defp distinct?(rules), do: length(Enum.uniq_by(rules, &{&1["type"], &1["id"]})) == length(rules)

  # A decimal string, because a client's numbers are not exact above 2^53.
  defp bits?(value) do
    is_binary(value) and byte_size(value) <= 20 and Regex.match?(~r/\A(0|[1-9][0-9]*)\z/, value) and
      String.to_integer(value) <= @max_bits
  end

  defp valid_permissions?(
         %{
           "id" => id,
           "name" => name,
           "type" => type,
           "parent" => parent,
           "synced" => synced,
           "rules" => rules,
           "roles" => roles,
           "own" => own
         } = response,
         id
       ) do
    map_size(response) == 8 and is_binary(name) and type in @types and (is_nil(parent) or valid_id?(parent)) and
      is_boolean(synced) and is_list(rules) and Enum.all?(rules, &valid_rule?/1) and distinct?(rules) and
      is_list(roles) and Enum.all?(roles, &valid_role?/1) and bits?(own)
  end

  defp valid_permissions?(_, _), do: false

  defp valid_role?(%{"id" => id, "permissions" => permissions} = role),
    do: map_size(role) == 2 and valid_id?(id) and bits?(permissions)

  defp valid_role?(_), do: false
end
