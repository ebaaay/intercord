defmodule Intercord.Gateway.Member.BotLogTest do
  # Neither a token nor its digest gets into a log, whatever fails while it is used.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import ExUnit.CaptureLog
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.BotAccess

  setup :bots

  setup do
    level = Logger.level()
    Logger.configure(level: :debug)
    :ok = :logger.add_handler(__MODULE__, __MODULE__, %{level: :error, config: %{test: self()}})

    on_exit(fn ->
      :logger.remove_handler(__MODULE__)
      Logger.configure(level: level)
    end)

    %{port: serve()}
  end

  defp nothing_of(log, secrets) do
    for secret <- secrets, do: refute(log =~ secret)
    log
  end

  def log(_, %{config: %{test: test}}), do: send(test, :reported)

  # Until the process has failed, and every handler has its report.
  defp closed(client) do
    case :gen_tcp.recv(client, 0, 5_000) do
      {:ok, _} ->
        closed(client)

      {:error, _} ->
        assert_receive :reported, 5_000
        Process.sleep(100)
    end
  end

  test "a request that fails says where, not with which token", %{port: port, bot: bot} do
    log =
      capture_log(fn ->
        {:ok, client} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])

        :ok =
          :gen_tcp.send(client, [
            "POST /api/v10/channels/88/messages HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\nauthorization: Bot #{bot.token}\r\n",
            "content-type: application/json\r\ncontent-length: 16\r\nconnection: close\r\n\r\n", ~s({"content":"hi"})
          ])

        reply(signed(bot))
        # What is no map fails when the refusal is looked up in it.
        :ets.insert(BotAccess, {{:channels, bot.session}, :broken, System.monotonic_time(:millisecond) + 60_000})
        reply({"discord_post", %{ok: false, error: "denied"}})
        closed(client)
      end)

    assert nothing_of(log, [bot.token, bot.session]) =~ "bot_post.ex"
  end

  test "a connection that fails does not either, nor one with a Discord token", %{port: port, bot: bot} do
    Application.put_env(:gateway, :bot_timing, %{tick: :broken})
    on_exit(fn -> Application.delete_env(:gateway, :bot_timing) end)
    discord = discord_token()

    log =
      capture_log(fn ->
        rest_snapshots()
        client = hello(port)
        tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
        reply(signed(bot))
        reply(guild(bot))
        closed(client)
        client = hello(port)
        tell(client, %{op: 2, d: %{token: discord, intents: 1}})
        assert frame(client) == {:closed, 4004}
        request() |> put_req_header("authorization", "Bot " <> discord) |> get("/api/v10/users/@me") |> json_response(401)
      end)

    assert nothing_of(log, [bot.token, bot.session, discord]) =~ "bot_socket.ex"
  end

  test "what the gateway remembers holds no token", %{bot: bot} do
    answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [signed(bot)])
    refute inspect(:ets.tab2list(BotAccess), limit: :infinity, printable_limit: :infinity) =~ bot.token
  end
end
