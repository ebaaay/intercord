defmodule Intercord.Gateway.Member.Roles do
  @moduledoc "Reading and replacing roles, their assignments and channel overwrites."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [authority_changed: 2, bearer: 1, body: 1]

  @max_revision Fields.max_revision()

  @impl true
  def dispatch(conn, _, "GET", {:community, "/roles"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "roles", session: session}),
         true <- valid_roles_response?(response) do
      {:ok, response}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "PUT", {:community, "/roles"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- roles_command(fields, session),
         {:ok, %{"revision" => revision}}
         when is_integer(revision) and revision in 1..@max_revision <-
           MemberStore.request(command) do
      authority_changed(config, %{revision: revision})
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def authority_change?("PUT", {:community, "/roles"}), do: true
  def authority_change?(_, _), do: false

  defp roles_command(
         %{
           "revision" => revision,
           "roles" => roles,
           "assignments" => assignments,
           "channels" => channels
         } = fields,
         session
       )
       when map_size(fields) == 4 and is_integer(revision) and revision in 0..@max_revision and
              is_list(roles) and is_list(assignments) and is_list(channels) do
    if length(roles) <= 250 and length(assignments) <= 256 and length(channels) in 1..200 and
         Enum.all?(roles, &is_map/1) and Enum.all?(assignments, &is_map/1) and
         Enum.all?(channels, &valid_role_channel_input?/1),
       do:
         {:ok,
          %{
            op: "replace_roles",
            session: session,
            revision: revision,
            roles: roles,
            assignments: assignments,
            channels: channels
          }},
       else: {:error, 422}
  end

  defp roles_command(_, _), do: {:error, 422}

  defp valid_role_channel_input?(%{"id" => id, "overwrites" => overwrites})
       when is_binary(id) and is_list(overwrites),
       do: true

  defp valid_role_channel_input?(_), do: false

  defp valid_roles_response?(
         %{
           "revision" => revision,
           "roles" => roles,
           "assignments" => assignments,
           "channels" => channels,
           "effectivePermissions" => effective
         } = response
       )
       when map_size(response) == 5 and is_integer(revision) and revision in 0..@max_revision and
              is_list(roles) and is_list(assignments) and is_list(channels) and is_list(effective) do
    length(roles) in 1..250 and length(assignments) <= 256 and length(channels) in 1..200 and
      Enum.all?(roles, &is_map/1) and Enum.all?(assignments, &is_map/1) and
      Enum.all?(channels, &is_map/1) and Enum.all?(effective, &is_map/1)
  end

  defp valid_roles_response?(_), do: false
end
