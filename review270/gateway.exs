# Real gateway plus read-only measurement: a trace of the store's mailbox and samples of queue lengths.
base = Config.Reader.read!("config/config.exs", env: :dev)
runtime = Config.Reader.read!("config/runtime.exs", env: :dev)
Application.put_all_env(Config.Reader.merge(base, runtime), persistent: true)
alias Intercord.Gateway.{Endpoint, MemberStore, LiveFeed}
config = Application.fetch_env!(:gateway, Endpoint)
Application.put_env(:gateway, Endpoint, put_in(config, [:http, :port], String.to_integer(System.fetch_env!("R270_PORT"))), persistent: true)
Logger.configure(level: :none)
{:ok, _} = Application.ensure_all_started(:gateway)
{:ok, {{127, 0, 0, 1}, bound}} = Endpoint.server_info(:http)

defmodule R270 do
  def now, do: System.monotonic_time(:microsecond)
  def fresh, do: %{ops: %{}, time: %{}, last: 0, queue: :queue.new(), qmax: 0, qsum: 0, qn: 0, feed: 0, sock: 0, over: 0}

  def loop(s) do
    receive do
      {:trace_ts, _, :receive, {:"$gen_call", _, {_, bytes, _}}, ts} ->
        [_, op] = Regex.run(~r/"op":"(\w+)"/, bytes)
        loop(%{s | ops: Map.update(s.ops, op, 1, &(&1 + 1)), queue: :queue.in({op, us(ts)}, s.queue)})

      {:trace_ts, _, :receive, {port, {:data, _}}, ts} when is_port(port) ->
        ts = us(ts)
        case :queue.out(s.queue) do
          {{:value, {op, at}}, q} ->
            took = ts - max(at, s.last)
            loop(%{s | queue: q, last: ts, time: Map.update(s.time, op, took, &(&1 + took))})
          _ -> loop(s)
        end

      {:trace_ts, _, _, _, _} -> loop(s)

      :sample ->
        Process.send_after(self(), :sample, 10)
        q = len(MemberStore)
        f = len(LiveFeed)
        loop(%{s | qmax: max(s.qmax, q), qsum: s.qsum + q, qn: s.qn + 1, over: s.over + if(q >= 32, do: 1, else: 0), feed: max(s.feed, f)})

      :socks ->
        Process.send_after(self(), :socks, 250)
        m = Enum.reduce(Process.list(), 0, fn p, m ->
          case Process.info(p, :message_queue_len) do
            {_, n} when p != self() -> max(n, m)
            _ -> m
          end
        end)
        loop(%{s | sock: max(s.sock, m)})

      {:stats, from} ->
        send(from, {:stats, %{ops: s.ops, ms: Map.new(s.time, fn {k, v} -> {k, Float.round(v / 1000 / Map.get(s.ops, k, 1), 2)} end),
          busy_ms: Enum.sum(Map.values(s.time)) / 1000,
          queue_max: s.qmax, queue_mean: Float.round(s.qsum / max(s.qn, 1), 2), queue_full_share: Float.round(s.over / max(s.qn, 1), 3),
          feed_max: s.feed, any_mailbox_max: s.sock, mem_mb: div(:erlang.memory(:total), 1_048_576), procs: length(Process.list())}})
        loop(%{fresh() | queue: s.queue, last: s.last})
      :trace -> trace(); loop(%{s | queue: :queue.new()})
    end
  end

  def len(name) do
    with pid when is_pid(pid) <- Process.whereis(name), {_, n} <- Process.info(pid, :message_queue_len), do: n, else: (_ -> 0)
  end

  def us({a, b, c}), do: (a * 1_000_000 + b) * 1_000_000 + c
  def trace, do: :erlang.trace(Process.whereis(MemberStore), true, [:receive, :timestamp])
  def run do
    trace()
    send(self(), :sample)
    send(self(), :socks)
    loop(fresh())
  end
end

probe = spawn(fn -> R270.run() end)
IO.puts("ready #{bound}")

defmodule R270.In do
  def loop(probe) do
    case IO.gets("") do
      "stats\n" ->
        send(probe, {:stats, self()})
        receive do {:stats, s} -> IO.puts("stats " <> Jason.encode!(s)) end
        loop(probe)
      "worker\n" ->
        %{port: port} = :sys.get_state(MemberStore)
        {:os_pid, pid} = Port.info(port, :os_pid)
        IO.puts("worker #{pid}")
        loop(probe)
      "killfeed\n" ->
        Process.exit(Process.whereis(LiveFeed), :kill)
        IO.puts("killed")
        loop(probe)
      "turns\n" ->
        pid = Process.whereis(Intercord.Gateway.NoticeTurns)
        s = :sys.get_state(pid, 60_000)
        IO.puts("turns " <> Jason.encode!(%{answer: :queue.len(s.answer), notice: :queue.len(s.notice), held: s.check != nil, mem: elem(Process.info(pid, :memory), 1)}))
        loop(probe)
      _ -> System.halt(0)
    end
  end
end
R270.In.loop(probe)
