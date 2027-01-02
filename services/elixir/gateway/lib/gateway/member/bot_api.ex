defmodule Intercord.Gateway.Member.BotApi do
  @moduledoc """
  Discord's v10 routes for bots, which come with `Authorization: Bot <token>`.

  A library takes a 401 for the end of its token. So only a token that is none, or no
  longer one, gets it, and a route that is not for bots answers 403. A channel that the
  bot was not given answers like one that does not exist.
  """
  @behaviour Intercord.Gateway.MemberGateway

  import Plug.Conn, only: [get_req_header: 2, put_resp_header: 3]
  import Phoenix.Controller, only: [json: 2]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  alias Intercord.Gateway.{BotAccess, BotSessions, BotSocket, MemberProof, MemberStore, RequestBody}
  alias Intercord.Gateway.Member.{BotPost, BotView, DiscordApi}

  # It has no such header, and says who it is in its first message.
  @socket "gateway/live"

  @doc "The path of a bot's request. A host whose worker knows no bots answers as it always did."
  def path({:discord, @socket}, _), do: if(MemberStore.bots() == false, do: {:discord, @socket}, else: {:bot, @socket})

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
  def dispatch(conn, config, "GET", {:bot, @socket}) do
    with true <- is_binary(MemberStore.bots()) || {:error, 503},
         {:ok, version} <- version(Enum.sort(String.split(conn.query_string, "&", trim: true))) do
      place = %{origin: config.origin, community: config.community, version: version}
      {:upgrade, conn, BotSocket, place, BotSocket.options()}
    end
  end

  def dispatch(conn, config, method, {:bot, path}) do
    with {:ok, bot} <- bot(conn),
         true <- is_binary(MemberStore.bots()) || {:error, 503},
         {:ok, member} <- BotAccess.member(bot) do
      {route, answer} = route(method, String.split(path, "/"), conn, config, {bot, member})

      case BotAccess.spend(member, route) do
        {:ok, spent} -> reply(limits(conn, spent), answer.())
        {:error, spent} -> reply(limits(conn, spent), {:error, {:rate_limited, spent.wait, false}}, spent)
      end
    else
      error -> reply(conn, error)
    end
  end

  # Without compression, and only in JSON. The socket itself refuses another version.
  defp version(["encoding=json" | rest]), do: version(rest)
  defp version(["v=" <> version]), do: if(version =~ ~r/\A[0-9]{1,2}\z/, do: {:ok, String.to_integer(version)}, else: {:error, 400})
  defp version(_), do: {:error, 400}

  # Exactly one header, or a proxy and this could read two different ones.
  defp bot(conn) do
    case get_req_header(conn, "authorization") do
      ["Bot " <> token] -> BotAccess.parse(token)
      _ -> {:error, 401}
    end
  end

  # The name for the limit, and what answers.
  defp route("GET", ["users", "@me"], conn, config, {bot, member}),
    do: {"me", fn -> with(:ok <- no_query(conn), do: me(bot, member, config)) end}

  defp route("GET", ["gateway", "bot"], conn, config, {bot, member}) do
    {"gateway", fn ->
      with :ok <- no_query(conn), {:ok, ^member} <- BotAccess.auth(bot) do
        {left, reset, total} = BotSessions.starts(member)
        starts = %{total: total, remaining: left, reset_after: reset, max_concurrency: 1}
        {:ok, %{url: BotSocket.url(config.origin), shards: 1, session_start_limit: starts}}
      end
    end}
  end

  defp route("GET", ["guilds", guild], conn, config, {bot, member}),
    do: {"guild", fn -> guild(conn, config, {bot, member}, guild) end}

  defp route("GET", ["channels", channel, "messages"], conn, config, {bot, _}) do
    if snowflake?(channel),
      do: {"messages:" <> channel, fn -> history(conn, config, bot, channel) end},
      else: {"other", fn -> {:error, :unknown_channel} end}
  end

  defp route("POST", ["channels", channel, "messages"], conn, config, who) do
    if snowflake?(channel),
      do: {"post:" <> channel, fn -> with(:ok <- no_query(conn), do: BotPost.create(conn, config, who, channel, MemberStore.bots())) end},
      else: {"other", fn -> {:error, :unknown_channel} end}
  end

  defp route(_, _, _, _, _),
    do: {"other", fn -> {:error, {:discord, 403, "Bots cannot use this endpoint", 20_001}} end}

  defp no_query(%{query_string: ""}), do: :ok
  defp no_query(_), do: {:error, 400}

  # The name of a bot never changes, so the snapshot is read once for it. Whether the
  # token still works is asked each time.
  defp me(bot, member, config) do
    with {:ok, ^member} <- BotAccess.auth(bot),
         user when user != nil <- BotAccess.user(bot) || first_look(bot, member, config) do
      user
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
    |> case do
      %{} = user -> {:ok, Map.merge(user, %{"verified" => true, "mfa_enabled" => false, "flags" => 0, "public_flags" => 0})}
      error -> error
    end
  end

  defp first_look(bot, member, config),
    do: with({:ok, _} <- BotView.snapshot(bot, member, config), do: BotAccess.user(bot))

  # A library may ask for the numbers of members. They are optional in the answer.
  defp guild(%{query_string: query}, config, {bot, member}, guild)
       when query in ["", "with_counts=true", "with_counts=false"] do
    with true <- guild == MemberStore.bots() || {:error, :unknown_guild},
         {:ok, snapshot} <- BotView.snapshot(bot, member, config),
         do: {:ok, BotView.guild(snapshot)}
  end

  defp guild(_, _, _, _), do: {:error, 400}

  defp history(conn, config, bot, channel) do
    with {:ok, limit, from} <- query(conn.query_string),
         {:ok, messages} <- BotView.messages(bot, config, channel, limit, from) do
      {:ok, BotView.discord(messages)}
    else
      {:error, code} when code in [403, 422] -> {:error, :unknown_channel}
      # Discord takes any ID as a time. This worker knows only those of messages.
      {:error, 404} -> {:error, 400}
      error -> error
    end
  end

  defp query(query) when byte_size(query) <= 64 do
    pairs = for part <- String.split(query, "&", trim: true), do: String.split(part, "=")
    fields = for [name, value] <- pairs, into: %{}, do: {name, value}
    {limit, from} = Map.pop(fields, "limit", "50")

    with true <- map_size(fields) == length(pairs) and map_size(from) <= 1 and limit =~ ~r/\A[1-9][0-9]{0,2}\z/,
         limit when limit <= 100 <- String.to_integer(limit),
         {:ok, from} <- from(Map.to_list(from)) do
      {:ok, limit, from}
    else
      _ -> {:error, 400}
    end
  end

  defp query(_), do: {:error, 400}

  defp from([]), do: {:ok, nil}
  defp from([{"before", id}]), do: if(snowflake?(id), do: {:ok, {:before, id}})
  defp from([{"after", id}]), do: if(snowflake?(id), do: {:ok, {:after, id}})
  defp from(_), do: nil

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

  defp reply(conn, {:error, {:invalid, errors}}, _) do
    body = %{message: "Invalid Form Body", code: 50_035, errors: errors}
    {:reply, conn |> RequestBody.finish() |> Plug.Conn.put_status(400) |> json(body)}
  end

  defp reply(conn, {:error, code}, _), do: {:reply, conn |> RequestBody.finish() |> DiscordApi.error(named(code))}

  defp named(:unknown_channel), do: {:discord, 404, "Unknown Channel", 10_003}
  # Without a wait of its own.
  defp named(429), do: {:rate_limited, 1000, false}
  defp named(code), do: code
end
