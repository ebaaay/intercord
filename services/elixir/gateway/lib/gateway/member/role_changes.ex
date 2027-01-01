defmodule Intercord.Gateway.Member.RoleChanges do
  @moduledoc "Scoped role definitions and membership assignments. The worker authorizes every change."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore, RequestBody}
  alias Intercord.Gateway.Member.{CommunityText, Fields}
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, body: 1]
  import Fields, only: [valid_id?: 1]

  @prefix "/role-settings"
  @max_generation Fields.max_revision()
  @max_bits 18_446_744_073_709_551_615

  @impl true
  def dispatch(conn, _, "GET", {:community, @prefix}) do
    with {:ok, session} <- bearer(conn),
         true <- RequestBody.read(conn, 1) == {:ok, ""} or {:error, 400},
         {:ok, response} <- MemberStore.request(%{op: "role_settings", session: session}),
         true <- settings?(response) do
      {:ok, response}
    else
      {:error, 422} -> {:error, 404}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "POST", {:community, @prefix}), do: change(conn, "role_create", nil)

  def dispatch(conn, _, "PUT", {:community, @prefix <> "/order"}),
    do: change(conn, "role_move", nil)

  def dispatch(conn, _, "PUT", {:community, @prefix <> "/members/" <> member}),
    do: change(conn, "member_role", member)

  def dispatch(conn, _, "PATCH", {:community, @prefix <> "/" <> role}),
    do: change(conn, "role_update", role)

  def dispatch(conn, _, "DELETE", {:community, @prefix <> "/" <> role}),
    do: change(conn, "role_delete", role)

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, @prefix}, :channels},
      {"PATCH", {:community, @prefix <> "/:id"}, :channels},
      {"DELETE", {:community, @prefix <> "/:id"}, :channels},
      {"PUT", {:community, @prefix <> "/order"}, :channels},
      {"PUT", {:community, @prefix <> "/members/:id"}, :channels}
    ]
  end

  defp change(conn, op, id) do
    with {:ok, session} <- bearer(conn),
         true <- route_id?(op, id) or {:error, 404},
         {:ok, %{"requestId" => request} = data} <- body(conn),
         true <- valid_id?(request),
         {:ok, fields} <- fields(op, id, Map.delete(data, "requestId")) do
      command = Map.merge(fields, %{op: op, session: session, request_id: request})

      case MemberStore.request(command) do
        {:ok, response} -> if changed?(response, op, id), do: {:ok, response}, else: {:error, 503}
        {:error, _} = error -> error
      end
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  defp route_id?("member_role", id), do: MemberProof.member?(id)
  defp route_id?(_, id), do: is_nil(id) or valid_id?(id)

  defp fields("role_create", _, fields) when map_size(fields) == 4 do
    if values?(fields, :new), do: {:ok, fields}
  end

  defp fields("role_update", id, %{"from" => from, "to" => to} = fields)
       when map_size(fields) == 2 and is_map(from) and is_map(to) and map_size(from) > 0 do
    if Enum.sort(Map.keys(from)) == Enum.sort(Map.keys(to)) and values?(from, :stored) and
         values?(to, :new),
       do: {:ok, Map.put(fields, :role, id)}
  end

  defp fields("role_move", _, %{"from" => from, "to" => to} = fields)
       when map_size(fields) == 2 do
    if order?(from) and order?(to) and Enum.sort(from) == Enum.sort(to), do: {:ok, fields}
  end

  defp fields("role_delete", id, fields) when map_size(fields) == 0, do: {:ok, %{role: id}}

  defp fields(
         "member_role",
         id,
         %{"generation" => generation, "role" => role, "give" => give} = fields
       )
       when map_size(fields) == 3 and is_integer(generation) and generation in 1..@max_generation and
              is_boolean(give) do
    if valid_id?(role), do: {:ok, Map.put(fields, :member, id)}
  end

  defp fields(_, _, _), do: :invalid

  defp order?(ids) when is_list(ids) and length(ids) <= 249,
    do: Enum.all?(ids, &(valid_id?(&1) and &1 != "everyone")) and Enum.uniq(ids) == ids

  defp order?(_), do: false

  defp values?(values, source) do
    Enum.all?(values, fn
      {"name", value} when source == :new -> CommunityText.displayable?(value, 100)
      {"name", value} -> Fields.valid_stored_text?(value, 100)
      {"color", nil} -> true
      {"color", value} -> is_binary(value) and Regex.match?(~r/\A#[0-9a-fA-F]{6}\z/, value)
      {"hoist", value} -> is_boolean(value)
      {"permissions", value} -> bits?(value)
      _ -> false
    end)
  end

  defp bits?(value) do
    is_binary(value) and byte_size(value) <= 20 and Regex.match?(~r/\A(0|[1-9][0-9]*)\z/, value) and
      String.to_integer(value) <= @max_bits
  end

  defp role?(%{"id" => id, "position" => position} = role) when map_size(role) == 6 do
    valid_id?(id) and is_integer(position) and position in 0..249 and
      id == "everyone" == (position == 0) and
      values?(Map.drop(role, ["id", "position"]), :stored)
  end

  defp role?(_), do: false

  @doc "Whether the worker's list of roles for an editor is complete and in order."
  def settings?(%{"roles" => roles, "own" => own} = response)
       when map_size(response) == 2 and is_list(roles) and length(roles) in 1..250 do
    bits?(own) and Enum.all?(roles, &editable_role?/1) and
      Fields.strictly_increasing?(Enum.map(roles, &(249 - &1["position"]))) and
      Enum.uniq_by(roles, & &1["id"]) == roles and List.last(roles)["id"] == "everyone"
  end

  def settings?(_), do: false

  defp editable_role?(%{"editable" => editable} = role) when is_boolean(editable),
    do: role?(Map.delete(role, "editable"))

  defp editable_role?(_), do: false

  defp changed?(%{"retry" => retry, "changed" => changed, "voice" => voice} = response, op, id)
       when is_boolean(retry) and is_boolean(changed) and is_list(voice) and length(voice) <= 200 do
    (changed or voice == []) and not (retry and changed) and
      Enum.all?(voice, &valid_id?/1) and Enum.uniq(voice) == voice and
      changed_role?(response, op, id)
  end

  defp changed?(_, _, _), do: false

  defp changed_role?(response, op, id) when op in ["role_create", "role_update"] do
    role = response["role"]

    map_size(response) == 4 and role?(role) and
      if op == "role_create" do
        Regex.match?(~r/\Arole-[A-Za-z0-9_-]{22}\z/, role["id"]) and role["position"] == 1
      else
        role["id"] == id
      end
  end

  defp changed_role?(response, _, _), do: map_size(response) == 3
end
