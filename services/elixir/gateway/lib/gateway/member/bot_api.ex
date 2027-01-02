defmodule Intercord.Gateway.Member.BotApi do
  @moduledoc """
  Discord's v10 routes for bots, which come with `Authorization: Bot <token>`.

  A library takes a 401 for the end of its token. So only a token that is none, or no
  longer one, gets it, and a route that is not for bots answers 403.
  """
  @behaviour Intercord.Gateway.MemberGateway

  import Plug.Conn, only: [get_req_header: 2, put_resp_header: 3]
  import Phoenix.Controller, only: [json: 2]

  alias Intercord.Gateway.{BotAccess, MemberProof, MemberStore, RequestBody}
  alias Intercord.Gateway.Member.DiscordApi

  @doc "The path of a bot's request. A host whose worker knows no bots answers as it always did."
  def path({:discord, path} = member, conn) do
    bot = Enum.any?(get_req_header(conn, "authorization"), &String.starts_with?(&1, "Bot "))
    if bot and MemberStore.bots() != false, do: {:bot, path}, else: member
  end

  def path(path, _), do: path

  @impl true
  def query?(_, _), do: false

  # Every method gets an answer of its own here, and none takes a right away.
  @impl true
  def changes, do: []

  @impl true
  def dispatch(conn, _, method, {:bot, path}) do
    with {:ok, bot} <- bot(conn),
         true <- is_binary(MemberStore.bots()) || {:error, 503},
         {:ok, member} <- BotAccess.member(bot) do
      {route, answer} = route(method, String.split(path, "/"))

      case BotAccess.spend(member, route) do
        {:ok, spent} -> reply(limits(conn, spent), answer.())
        {:error, spent} -> reply(limits(conn, spent), {:error, {:rate_limited, spent.wait, false}}, spent)
      end
    else
      error -> reply(conn, error)
    end
  end

  # Exactly one header, or a proxy and this could read two different ones.
  defp bot(conn) do
    case get_req_header(conn, "authorization") do
      ["Bot " <> token] -> BotAccess.parse(token)
      _ -> {:error, 401}
    end
  end

  # The name for the limit, and what answers.
  defp route(_, _),
    do: {"other", fn -> {:error, {:discord, 403, "Bots cannot use this endpoint", 20_001}} end}

  defp limits(conn, spent) do
    conn =
      for {name, value} <- [limit: spent.limit, remaining: spent.left, reset: seconds(spent.reset), "reset-after": seconds(spent.wait)],
          not spent.global,
          reduce: conn,
          do: (conn -> put_resp_header(conn, "x-ratelimit-#{name}", to_string(value)))

    # A library keeps one count for each bucket and channel.
    if spent.global,
      do: put_resp_header(conn, "x-ratelimit-global", "true"),
      else: put_resp_header(conn, "x-ratelimit-bucket", spent.route |> MemberProof.digest() |> binary_part(0, 32))
  end

  @doc "Seconds for a header. Elixir would write some as 1.7673123e9, which not every library reads."
  def seconds(ms), do: :erlang.float_to_binary(ms / 1000, decimals: 3)

  defp reply(conn, answer, spent \\ nil)

  defp reply(conn, {:ok, data}, _), do: {:reply, conn |> RequestBody.finish() |> json(data)}

  defp reply(conn, {:error, {:rate_limited, wait, slowmode}}, spent) do
    global = spent != nil and spent.global
    body = %{message: "You are being rate limited.", retry_after: wait / 1000, global: global}

    {:reply,
     conn
     |> RequestBody.finish()
     |> put_resp_header("retry-after", to_string(div(wait + 999, 1000)))
     |> put_resp_header("x-ratelimit-scope", if(global, do: "global", else: "user"))
     |> Plug.Conn.put_status(429)
     |> json(if(slowmode, do: Map.put(body, :code, 20_016), else: body))}
  end

  defp reply(conn, {:error, code}, _), do: {:reply, conn |> RequestBody.finish() |> DiscordApi.error(named(code))}

  # Without a wait of its own.
  defp named(429), do: {:rate_limited, 1000, false}
  defp named(code), do: code
end
