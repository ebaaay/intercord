defmodule Intercord.Gateway.BotCase do
  @moduledoc """
  A bot for tests of the member gateway, and what the worker answers about it. Use it
  after `MemberCase`, whose test process stands in for the worker.
  """

  import ExUnit.Assertions
  import Intercord.Gateway.MemberCase, only: [active: 1, command: 0, random: 0, request: 0, respond: 2, sha: 1]
  import Plug.Conn, only: [put_req_header: 3]

  alias Intercord.Gateway.{BotAccess, BotSessions, LiveFeed, MemberStore, UploadSlots}

  @base 1_000_000

  def bots(_) do
    ExUnit.Callbacks.start_supervised!(BotAccess)
    ExUnit.Callbacks.start_supervised!({BotSessions, start_gap_ms: 0})
    :persistent_term.put({MemberStore, :bots}, "77")
    ExUnit.Callbacks.on_exit(fn -> :persistent_term.erase({MemberStore, :bots}) end)
    %{bot: bot(0)}
  end

  def bot(n) do
    id = Integer.to_string(7 + n)
    token = "icb1.#{id}.#{random()}"
    bot = %{id: id, token: token, session: sha(token), member: "m_" <> random()}
    Process.put({__MODULE__, bot.session}, bot)
    :persistent_term.put({__MODULE__, bot.session}, self())
    bot
  end

  @doc "The form of a token of Discord itself, made up here. A scanner for secrets would take a whole one for real."
  def discord_token, do: Enum.join([Base.encode64("100000000000000000"), String.duplicate("a", 6), String.duplicate("b", 27)], ".")

  def as(bot), do: put_req_header(request(), "authorization", "Bot " <> bot.token)
  def auth_member, do: put_req_header(request(), "authorization", "Bearer " <> random())

  @doc "Run `fun` and answer the commands that it sends, each of which has to be the next one here."
  def answer_later(fun, replies) do
    task = Task.async(fun)
    for reply <- replies, do: reply(reply)
    Task.await(task, 20_000)
  end

  # A connection of an earlier test may still have a question on its way, with the token of
  # the bot of that test. It gets an answer, or it would hold the only place for a snapshot.
  # Nothing else may be passed over.
  defp old?(params), do: :persistent_term.get({__MODULE__, params["session"]}, self()) != self()

  defp asked do
    {from, params} = command()

    if old?(params) do
      respond(from, %{ok: false, error: "unauthorized"})
      asked()
    else
      {from, params, Process.get({__MODULE__, params["session"]})}
    end
  end

  @doc "The next command after the question, before each one, whether the session is a bot's."
  def next_command do
    case asked() do
      {from, %{"op" => "auth"}, %{} = bot} ->
        respond(from, signed(bot) |> elem(1))
        next_command()

      {from, params, _} ->
        {from, params}
    end
  end

  @doc "No bot of this test asks the worker for anything within this time."
  def nothing_asked(wait \\ 0) do
    receive do
      {:"$gen_call", _, {_, bytes, _}} ->
        params = Jason.decode!(bytes)
        if old?(params), do: nothing_asked(wait), else: flunk("asked for #{params["op"]}")
    after
      wait -> :ok
    end
  end

  @doc "Answer the next command, which has to be this one."
  def reply({op, reply}) do
    {from, params} = if op == "auth", do: asked() |> Tuple.delete_at(2), else: next_command()
    assert params["op"] == op
    respond(from, reply)
    params
  end

  def signed(bot), do: {"auth", active(bot.member) |> Map.merge(%{sign_in: bot.session, bot: true})}
  @doc "The answer about a person who took the digest of a bot's token for their own sign-in."
  def person, do: {"auth", active("m_" <> random())}
  def page(rows), do: {"discord_messages", %{messages: rows}}

  @doc "The counts of a bot start again, and it may read a snapshot at once."
  def reset(_), do: :ets.match_delete(BotAccess, {{:count, :_, :_}, :_, :_})

  def rest_snapshots do
    now = System.monotonic_time(:millisecond)
    :sys.replace_state(UploadSlots, &%{&1 | snapshots: %{}, reading: nil, rested_at: now, line: now})
  end

  ## The socket, through the real web server

  def serve(transport \\ []) do
    options = [plug: Intercord.Gateway.Endpoint, ip: {127, 0, 0, 1}, port: 0, startup_log: false, thousand_island_options: [transport_options: transport]]
    server = ExUnit.Callbacks.start_supervised!({Bandit, options})

    Process.put({__MODULE__, :server}, server)
    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    port
  end

  @doc "How many connections the web server has, also those that are closing."
  def connections do
    {:ok, pids} = ThousandIsland.connection_pids(Process.get({__MODULE__, :server}))
    length(pids)
  end

  @doc "Open a connection and take its HELLO."
  def open_socket(port, query \\ "v=10&encoding=json") do
    {:ok, client} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])

    :ok =
      :gen_tcp.send(client, [
        "GET /api/v10/gateway/live?#{query} HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
        "connection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
      ])

    "HTTP/1.1 101" <> _ = head(client, "")
    client
  end

  defp head(client, seen) do
    if String.ends_with?(seen, "\r\n\r\n") do
      seen
    else
      {:ok, byte} = :gen_tcp.recv(client, 1, 5_000)
      head(client, seen <> byte)
    end
  end

  def hello(port) do
    client = open_socket(port)
    assert %{"op" => 10, "d" => %{"heartbeat_interval" => 41_250}} = frame(client)
    client
  end

  def tell(client, payload), do: :ok = :gen_tcp.send(client, masked(1, if(is_binary(payload), do: payload, else: Jason.encode!(payload))))

  def masked(op, data) when byte_size(data) < 126, do: <<1::1, op::7, 1::1, byte_size(data)::7, 0::32, data::binary>>
  def masked(op, data), do: <<1::1, op::7, 1::1, 126::7, byte_size(data)::16, 0::32, data::binary>>

  @doc "The next frame: what it says, or `{:closed, code}`."
  def frame(client, wait \\ 5_000) do
    with {:ok, <<1::1, _::3, op::4, 0::1, size::7>>} <- :gen_tcp.recv(client, 2, wait) do
      size =
        case size do
          126 -> :gen_tcp.recv(client, 2) |> elem(1) |> :binary.decode_unsigned()
          127 -> :gen_tcp.recv(client, 8) |> elem(1) |> :binary.decode_unsigned()
          size -> size
        end

      data = if size == 0, do: "", else: client |> :gen_tcp.recv(size, wait) |> elem(1)
      if op == 8, do: {:closed, :binary.decode_unsigned(data)}, else: Jason.decode!(data)
    else
      {:error, reason} -> reason
    end
  end

  @doc "Sign in as the worker allows it. Returns the connection and the ID of the session."
  def identify(port, bot, intents \\ 33_281, guild \\ nil) do
    rest_snapshots()
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: intents, properties: %{os: "linux"}, shard: [0, 1], compress: false}})
    reply(signed(bot))
    reply(guild || guild(bot))
    assert %{"op" => 0, "t" => "READY", "s" => 1, "d" => %{"session_id" => session} = ready} = frame(client)
    assert ready["user"]["id"] == bot.id
    {client, session}
  end

  @doc "The real web server, and a socket that does nothing by itself unless a test says so."
  def quick(context) do
    timing = Map.merge(%{rest: 5, tick: 60_000, look: 0, retry: 20}, context[:timing] || %{})
    Application.put_env(:gateway, :bot_timing, timing)
    ExUnit.Callbacks.on_exit(fn -> Application.delete_env(:gateway, :bot_timing) end)
    %{port: serve(context[:transport] || [])}
  end

  def open(port, bot, intents \\ 33_281, guild \\ nil) do
    {client, session} = identify(port, bot, intents, guild)
    assert %{"t" => "GUILD_CREATE", "s" => 2} = frame(client)
    {client, session}
  end

  def notice(config, channel \\ "general"), do: LiveFeed.publish_message(config.origin, config.community, channel, :create)
  def quiet(client), do: assert(frame(client, 150) == :timeout)
  def after_id(params), do: {params["channel"], params["after"], params["limit"]}

  def id(n), do: Integer.to_string(@base + n)

  def user(id, member, name, bot \\ false) do
    user = %{"id" => id, "username" => member, "global_name" => name, "avatar" => nil, "discriminator" => "0", "intercord_id" => member}
    if bot, do: Map.put(user, "bot", true), else: user
  end

  def writer, do: user("5", "m_" <> String.duplicate("a", 43), "Ann")

  def row(n, changes \\ %{}) do
    Map.merge(
      %{
        "id" => id(n), "channel_id" => "88", "author" => writer(), "content" => "text #{n}", "type" => 0,
        "timestamp" => "2026-12-29T19:00:00.000Z", "edited_timestamp" => nil, "intercord_id" => "msg-#{n}", "tts" => false,
        "flags" => 0, "pinned" => false, "mention_everyone" => false, "mentions" => [], "mention_roles" => [], "embeds" => [],
        "attachments" => []
      },
      changes
    )
  end

  def channel(local, id, position, last) do
    %{
      "id" => id, "guild_id" => "77", "type" => 0, "name" => local, "position" => position, "parent_id" => nil, "topic" => nil,
      "rate_limit_per_user" => 0, "last_message_id" => last, "permission_overwrites" => [], "intercord_id" => local
    }
  end

  def guild(bot, channels \\ [channel("general", "88", 0, id(1))]) do
    everyone = %{
      "id" => "77", "intercord_id" => "everyone", "name" => "@everyone", "position" => 0, "color" => 0, "intercord_color" => nil,
      "hoist" => false, "permissions" => "68608", "managed" => false, "mentionable" => false
    }

    {"discord_guild",
     %{
       guild: %{
         "id" => "77", "intercord_id" => Intercord.Gateway.MemberCase.id(), "name" => "Retro", "icon" => nil, "owner_id" => "5",
         "intercord_version" => 1, "intercord_snapshot" => "abcdefghijklmnop", "intercord_overwrites" => "all", "roles" => [everyone],
         "members" => [%{"user" => user(bot.id, bot.member, "Dice", true), "roles" => [], "nick" => nil}], "channels" => channels
       }
     }}
  end
end
