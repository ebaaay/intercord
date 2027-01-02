defmodule Intercord.Gateway.BotAccess do
  @moduledoc """
  The tokens of bots as `docs/bots.md` defines them, and how much one bot may ask for.

  The worker checks the token again in every command, and nothing here lets anybody in.
  A member who knows a token can take its digest for a sign-in of their own, and then
  commands with it act as that person. So each one is sent only right after the worker
  has said that the session is a bot's.

  This table remembers whose token it was for the limits and the place in the line, the
  bot's own name and channels, and which tokens the worker has refused. A refused token never
  works again, so one that keeps coming costs the worker one question a minute.

  In the line for the worker all bots together have the turns of one member, so what five
  of them read holds up a member as little as what one does. Tokens that nobody knows yet
  wait behind everybody else.

  A token itself is never kept. What stands for it here is its digest.
  """

  use GenServer

  alias Intercord.Gateway.{MemberProof, MemberStore, WorkerLine}

  @token ~r/\Aicb1\.([1-9][0-9]{0,19})\.[A-Za-z0-9_-]{43}\z/
  @known_ms 15 * 60_000
  @dead_ms 60_000
  @max_dead 4_096
  # As in Discord: 50 requests in a second in all, and five in five seconds on one route.
  @all {50, 1_000}
  @route {5, 5_000}

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "The bot that a token names, and the digest that stands for it. Nothing else has its form."
  def parse(token) when is_binary(token) and byte_size(token) <= 80 do
    with [_, id] <- Regex.run(@token, token), true <- MemberProof.snowflake?(id),
      do: {:ok, %{id: id, session: MemberProof.digest(token)}},
      else: (_ -> {:error, 401})
  end

  def parse(_), do: {:error, 401}

  @doc "Ask the worker whose token this is now. A person's session is none, whoever presents it."
  def auth(%{session: session}) do
    if live?({:dead, session}) do
      {:error, 401}
    else
      command = %{op: "auth", session: session}
      place = if live?({:known, session}), do: place(command), else: {:unknown, :bots}

      case MemberStore.request(command, nil, place) do
        {:ok, %{"bot" => true, "active" => true, "member" => member, "sign_in" => ^session}} ->
          if MemberProof.member?(member) do
            put({:known, session}, member, @known_ms)
            {:ok, member}
          else
            {:error, 503}
          end

        {:ok, %{"active" => _} = person} when not is_map_key(person, "bot") -> dead(%{session: session})
        {:error, _} = error -> refused(error, session)
        _ -> {:error, 503}
      end
    end
  end

  @doc "Whose token it was within the last minutes, or else `auth/1`. This is for the limits and allows nothing."
  def member(%{session: session} = bot) do
    case get({:known, session}) do
      nil -> auth(bot)
      member -> if live?({:dead, session}), do: {:error, 401}, else: {:ok, member}
    end
  end

  @doc "Send a command in the name of this bot, if the worker says that the session is its own."
  def request(%{session: session} = bot, command) do
    command = Map.put(command, :session, session)

    with {:ok, _} <- auth(bot),
         {:error, _} = error <- MemberStore.request(command, nil, place(command)),
         do: refused(error, session)
  end

  @doc "This token is none, or no longer one."
  def dead(%{session: session}), do: refused({:error, 401}, session)

  defp place(command), do: {command |> WorkerLine.place() |> elem(0), :bots}

  defp refused({:error, 401} = error, session) do
    :ets.delete(__MODULE__, {:known, session})
    if :ets.info(__MODULE__, :size) < @max_dead, do: put({:dead, session}, true, @dead_ms)
    error
  end

  defp refused(error, _), do: error

  @doc "Keep what the worker has shown this bot: itself, and the local names of its channels."
  def learn(%{session: session}, user, channels) do
    put({:user, session}, user, @known_ms)
    put({:channels, session}, channels, @known_ms)
  end

  def user(%{session: session}), do: get({:user, session})
  def channels(%{session: session}), do: get({:channels, session})

  @doc """
  Count a request of this member on a route. The answer has what Discord's headers say:
  the limit, what is left of it, and when it starts again.
  """
  def spend(member, route) do
    case count({member, :all}, @all) do
      %{over: true} = all -> {:error, Map.put(all, :global, true)}
      _ ->
        spent = {member, route} |> count(@route) |> Map.merge(%{global: false, route: route})
        {if(spent.over, do: :error, else: :ok), spent}
    end
  end

  defp count(key, {limit, window}) do
    now = System.system_time(:millisecond)
    number = div(now, window)
    until = (number + 1) * window
    key = {:count, key, number}
    used = :ets.update_counter(__MODULE__, key, {2, 1}, {key, 0, monotonic() + window})
    %{limit: limit, left: max(limit - used, 0), over: used > limit, reset: until, wait: until - now}
  end

  defp live?(key), do: get(key) != nil

  defp get(key) do
    case :ets.lookup(__MODULE__, key) do
      [{_, value, until}] -> if until > monotonic(), do: value
      [] -> nil
    end
  end

  defp put(key, value, keep), do: :ets.insert(__MODULE__, {key, value, monotonic() + keep})
  defp monotonic, do: System.monotonic_time(:millisecond)

  @impl true
  def init(_) do
    :ets.new(__MODULE__, [:named_table, :public, write_concurrency: true])
    :timer.send_interval(5_000, :sweep)
    {:ok, nil}
  end

  @impl true
  def handle_info(:sweep, state) do
    :ets.select_delete(__MODULE__, [{{:_, :_, :"$1"}, [{:<, :"$1", monotonic()}], [true]}])
    {:noreply, state}
  end
end
