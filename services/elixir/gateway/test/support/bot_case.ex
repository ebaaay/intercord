defmodule Intercord.Gateway.BotCase do
  @moduledoc """
  A bot for tests of the member gateway, and what the worker answers about it. Use it
  after `MemberCase`, whose test process stands in for the worker.
  """

  import ExUnit.Assertions
  import Intercord.Gateway.MemberCase, only: [active: 1, command: 0, random: 0, request: 0, respond: 2, sha: 1]
  import Plug.Conn, only: [put_req_header: 3]

  alias Intercord.Gateway.{BotAccess, MemberStore}

  def bots(_) do
    ExUnit.Callbacks.start_supervised!(BotAccess)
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

  @doc "The counts of a bot start again."
  def reset(_), do: :ets.match_delete(BotAccess, {{:count, :_, :_}, :_, :_})
end
