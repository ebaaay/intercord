defmodule Intercord.Gateway.Member.Bans do
  @moduledoc """
  Banning, lifting bans and the list of bans.

  A ban has the key of the member. Someone who never was a member here has
  none, and is named as `d_` and the Discord user ID instead. The worker finds
  the member if there is one, so that rank still protects them.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_page 100

  @impl true
  def dispatch(conn, _, "POST", {:community, "/bans"}), do: change(conn, "ban")
  def dispatch(conn, _, "POST", {:community, "/bans/removals"}), do: change(conn, "unban")

  def dispatch(conn, _, "GET", {:community, "/bans"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, page} <- page(conn.query_string),
         {:ok, response} <- MemberStore.request(Map.merge(page, %{op: "bans", session: session})),
         true <- valid_page?(response, page) do
      {:ok, response}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, "/bans"}), do: true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, "/bans"}, :ends_voice},
      # The person has to join again, so nothing changes for anyone yet.
      {"POST", {:community, "/bans/removals"}, :keeps_voice}
    ]
  end

  defp change(conn, op) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- command(op, fields, session),
         {:ok, %{"member" => member, "retry" => retry} = response} when map_size(response) == 2 <-
           MemberStore.request(command),
         true <- member == command.target and is_boolean(retry) do
      {:ok, %{member_id: member, retry: retry}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  # The reason may be left out.
  defp command(op, %{"reason" => reason} = fields, session) do
    with true <- Fields.valid_reason?(reason),
         {:ok, command} <- command(op, Map.delete(fields, "reason"), session) do
      {:ok, Map.put(command, :reason, reason)}
    else
      _ -> {:error, 422}
    end
  end

  defp command(op, %{"target" => target, "request_id" => request_id} = fields, session)
       when map_size(fields) == 2 do
    if key?(target) and Fields.valid_id?(request_id),
      do: {:ok, %{op: op, session: session, target: target, request_id: request_id}},
      else: {:error, 422}
  end

  defp command(_, _, _), do: {:error, 422}

  defp page(""), do: {:ok, %{}}

  defp page("after=" <> key),
    do: if(key?(key), do: {:ok, %{after: key}}, else: {:error, 400})

  defp page(_), do: {:error, 400}

  defp valid_page?(%{"bans" => bans, "more" => more} = response, page)
       when map_size(response) == 2 and is_list(bans) and length(bans) <= @max_page and
              is_boolean(more) do
    members = Enum.map(bans, &if(valid_ban?(&1), do: &1["member"]))

    Enum.all?(members) and Fields.strictly_increasing?([Map.get(page, :after, "") | members]) and
      (not more or length(bans) == @max_page)
  end

  defp valid_page?(_, _), do: false

  defp valid_ban?(
         %{
           "member" => member,
           "discordId" => discord_id,
           "by" => by,
           "at" => at,
           "reason" => reason
         } = ban
       )
       when map_size(ban) == 5 and is_integer(at) and at > 0 do
    member?(by) and member != by and
      (member == account(discord_id) or
         (member?(member) and (is_nil(discord_id) or discord_id?(discord_id)))) and
      (is_nil(reason) or Fields.valid_reason?(reason))
  end

  defp valid_ban?(_), do: false

  defp discord_id?(value),
    do:
      is_binary(value) and Regex.match?(~r/\A[1-9][0-9]{0,19}\z/, value) and
        String.to_integer(value) <= 18_446_744_073_709_551_615

  defp account(discord_id), do: if(discord_id?(discord_id), do: "d_" <> discord_id)

  defp key?("d_" <> discord_id), do: discord_id?(discord_id)
  defp key?(value), do: member?(value)

  defp member?(value), do: is_binary(value) and Regex.match?(~r/\Am_[A-Za-z0-9_-]{43}\z/, value)
end
