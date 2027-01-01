defmodule Intercord.Gateway.Thumbnails do
  @moduledoc """
  Turns the bytes of one untrusted image into a small, safe one, through the
  separate `intercord-media` service. See services/media/README.md.

  The service makes one image at a time, so callers queue here. Each has one
  place at most, so callers take turns, however many images one of them has. The
  call runs in the caller's process. Its place ends with that process.

  Whoever has a higher `priority` in `limits` goes first, but never interrupts the
  image that is being made. `:high` is for the picture of the community, `:normal`
  for other pictures of members, and `:low` for links, which can do without one.
  The lower the priority, the fewer may be in line already. So links leave places
  free, and nothing below `:high` can keep out the picture of the community.

  A call can take a minute. If something waits for it, give shorter `limits`.
  """

  use GenServer
  require Logger

  @max_input 8 * 1024 * 1024
  @max_answer 512
  @max_thumbnail 1_100_000
  @max_side 512
  @max_original_side 16_384
  @max_original_pixels 40_000_000
  @originals ["image/jpeg", "image/png", "image/webp"]
  @reasons %{
    "unsupported_type" => :unsupported_type,
    "too_many_pixels" => :too_many_pixels,
    "cannot_decode" => :cannot_decode,
    "animated" => :animated
  }

  # The place in line, and how many may be in line already.
  @priorities %{high: {0, 10}, normal: {1, 8}, low: {2, 4}}
  @defaults %{
    # For a place at the front of the queue.
    turn_ms: 30_000,
    priority: :normal,
    # For the service to accept a connection. An abandoned request can hold it
    # for ten seconds.
    accept_ms: 20_000,
    ready_ms: 5_000,
    retry_ms: 100,
    result_ms: 20_000
  }

  @type image :: %{type: String.t(), width: pos_integer(), height: pos_integer()}
  @type thumbnail :: %{
          type: String.t(),
          width: pos_integer(),
          height: pos_integer(),
          bytes: binary(),
          original: image()
        }

  @doc """
  `address` and `port` as in `:gen_tcp.connect/3`, so `{:local, path}` and 0 for
  the service. Without an address every call is `:unavailable`.
  """
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc """
  Make a thumbnail. `caller` is any term that stands for the one who asks, such
  as a member.

    * `{:refused, reason}`: the service looked at the image and said no. Final.
    * `:no_result`: the image was too costly or broke the decoder. Try it once
      more after five minutes, then give up.
    * `:busy`: too many wait, or this caller has a place already. Nothing was
      sent. Try later.
    * `:unavailable`: no service, or it accepted nobody. Try later.

  `limits` can replace `turn_ms`, `accept_ms` and `result_ms` for this call. The
  answer says which of them ran out: `:busy`, `:unavailable` or `:no_result`.

  `side` in them, from 1 to 512, asks for a still image of at most that many
  pixels, and then an animation is refused. Use it only after `sides?/0`.

  `turn` runs when the place is free, with a function that asks the service, and
  returns the result. It can use what an earlier caller left instead. The next
  caller waits until it returns.
  """
  @spec make(binary(), term(), map(), ((-> term()) -> term())) ::
          {:ok, thumbnail()}
          | {:error, {:refused, atom()} | :no_result | :busy | :unavailable}
          | term()
  def make(bytes, caller, limits \\ %{}, turn \\ & &1.())

  def make(bytes, _, _, _) when byte_size(bytes) not in 1..@max_input,
    do: {:error, {:refused, :invalid_size}}

  def make(bytes, caller, limits, turn) do
    case GenServer.call(__MODULE__, {:turn, caller, limits}, :infinity) do
      {:ok, config} ->
        try do
          turn.(fn ->
            result = ask(bytes, config)
            GenServer.cast(__MODULE__, {:away, result == {:error, :unavailable}})
            result
          end)
        after
          # Also if `turn` fails in a process that lives on.
          GenServer.cast(__MODULE__, {:done, self()})
        end

      error ->
        error
    end
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @doc """
  Whether the service can make a picture as small as asked. One from before that
  refuses the request. `Intercord.Gateway.ThumbnailSides` finds it out.
  """
  def sides?, do: :persistent_term.get({__MODULE__, :sides}, false)

  @doc false
  def put_sides(able), do: :persistent_term.put({__MODULE__, :sides}, able)

  # The queue

  @impl true
  def init(opts) do
    config = Map.merge(@defaults, Map.new(opts))
    {:ok, %{config: config, running: nil, waiting: [], away: false}}
  end

  @impl true
  def handle_call({:turn, _, _}, _from, %{config: config} = state)
      when not is_map_key(config, :address) or config.address == nil,
      do: {:reply, {:error, :unavailable}, state}

  def handle_call({:turn, caller, limits}, {pid, _} = from, state) do
    places = List.wrap(state.running) ++ state.waiting
    config = Map.merge(state.config, limits)
    {rank, most} = Map.fetch!(@priorities, config.priority)

    if length(state.waiting) >= most or Enum.any?(places, &(&1.caller == caller)) do
      {:reply, {:error, :busy}, state}
    else
      monitor = Process.monitor(pid)
      timer = Process.send_after(self(), {:too_late, monitor}, config.turn_ms)

      place = %{
        caller: caller,
        rank: rank,
        pid: pid,
        from: from,
        monitor: monitor,
        timer: timer,
        config: config
      }

      # Behind everyone of the same priority.
      {ahead, behind} = Enum.split_while(state.waiting, &(&1.rank <= rank))
      {:noreply, next(%{state | waiting: ahead ++ [place | behind]})}
    end
  end

  @impl true
  def handle_cast({:done, pid}, %{running: %{pid: pid, monitor: monitor}} = state) do
    Process.demonitor(monitor, [:flush])
    {:noreply, next(%{state | running: nil})}
  end

  def handle_cast({:away, away}, state) do
    if away and not state.away, do: Logger.warning("The thumbnail service does not answer")
    if state.away and not away, do: Logger.info("The thumbnail service answers again")
    {:noreply, %{state | away: away}}
  end

  def handle_cast(_, state), do: {:noreply, state}

  @impl true
  def handle_info({:DOWN, monitor, _, _, _}, %{running: %{monitor: monitor}} = state),
    do: {:noreply, next(%{state | running: nil})}

  def handle_info({:DOWN, monitor, _, _, _}, state) do
    {gone, waiting} = Enum.split_with(state.waiting, &(&1.monitor == monitor))
    Enum.each(gone, &Process.cancel_timer(&1.timer))
    {:noreply, %{state | waiting: waiting}}
  end

  def handle_info({:too_late, monitor}, state) do
    {late, waiting} = Enum.split_with(state.waiting, &(&1.monitor == monitor))

    for place <- late do
      Process.demonitor(monitor, [:flush])
      GenServer.reply(place.from, {:error, :busy})
    end

    {:noreply, %{state | waiting: waiting}}
  end

  def handle_info(_, state), do: {:noreply, state}

  defp next(%{running: nil, waiting: [place | waiting]} = state) do
    Process.cancel_timer(place.timer)
    GenServer.reply(place.from, {:ok, place.config})
    %{state | running: place, waiting: waiting}
  end

  defp next(state), do: state

  # One request

  defp ask(bytes, config) do
    case accepted(config, now() + config.accept_ms) do
      {:ok, socket} ->
        try do
          request(socket, bytes, config[:side], now() + config.result_ms)
        after
          :gen_tcp.close(socket)
        end

      :error ->
        {:error, :unavailable}
    end
  end

  # systemd closes a connection at once while another one is served. Until the
  # service says that it is ready, nobody has seen the request.
  defp accepted(config, deadline) do
    options = [
      :binary,
      packet: 4,
      packet_size: @max_answer,
      active: false,
      send_timeout: config.result_ms,
      send_timeout_close: true
    ]

    ready_ms = min(config.ready_ms, remaining(deadline))

    case :gen_tcp.connect(config.address, config.port, options, ready_ms) do
      {:ok, socket} ->
        with {:ok, frame} <- :gen_tcp.recv(socket, 0, min(ready_ms, remaining(deadline))),
             {:ok, %{"version" => 1, "status" => "ready"} = ready} when map_size(ready) == 2 <-
               Jason.decode(frame) do
          {:ok, socket}
        else
          {:error, reason} when is_atom(reason) and reason != :emsgsize ->
            :gen_tcp.close(socket)
            again(config, deadline)

          _ ->
            :gen_tcp.close(socket)
            :error
        end

      # A full backlog.
      {:error, :eagain} ->
        again(config, deadline)

      # It is not installed, not running, or not open to this user.
      {:error, _} ->
        :error
    end
  end

  defp again(config, deadline) do
    if now() + config.retry_ms < deadline do
      Process.sleep(config.retry_ms)
      accepted(config, deadline)
    else
      :error
    end
  end

  # A service from before `side` takes only the first.
  defp header(nil), do: ~s({"version":1})
  defp header(side), do: ~s({"version":1,"side":#{side},"still":true})

  defp request(socket, bytes, side, deadline) do
    with :ok <- :gen_tcp.send(socket, header(side)),
         :ok <- :gen_tcp.send(socket, bytes),
         {:ok, frame} <- :gen_tcp.recv(socket, 0, remaining(deadline)),
         {:ok, %{"version" => 1} = answer} <- Jason.decode(frame) do
      case answer do
        %{"status" => "refused", "reason" => reason}
        when map_size(answer) == 3 and is_map_key(@reasons, reason) ->
          {:error, {:refused, @reasons[reason]}}

        %{"status" => "ok", "original" => original, "thumbnail" => thumbnail, "length" => length}
        when map_size(answer) == 5 and length in 1..@max_thumbnail ->
          receive_thumbnail(socket, original, thumbnail, length, side || @max_side, deadline)

        _ ->
          {:error, :no_result}
      end
    else
      _ -> {:error, :no_result}
    end
  end

  # A decoder that a hostile image has taken over could say anything here.
  defp receive_thumbnail(socket, original, thumbnail, length, side, deadline) do
    with {:ok, original} <- original(original),
         %{"type" => type, "width" => width, "height" => height} when map_size(thumbnail) == 3 <-
           thumbnail,
         true <- width in 1..side and height in 1..side,
         :ok <- :inet.setopts(socket, packet_size: length),
         {:ok, bytes} when byte_size(bytes) == length <-
           :gen_tcp.recv(socket, 0, remaining(deadline)),
         {^type, ^width, ^height} <- measure(bytes) do
      {:ok, %{type: type, width: width, height: height, bytes: bytes, original: original}}
    else
      _ -> {:error, :no_result}
    end
  end

  defp original(%{"type" => type, "width" => width, "height" => height} = original)
       when map_size(original) == 3 and type in @originals and
              width in 1..@max_original_side and height in 1..@max_original_side and
              width * height <= @max_original_pixels,
       do: {:ok, %{type: type, width: width, height: height}}

  defp original(_), do: :error

  @doc false
  # What the bytes themselves say. Not a decoder: it reads the header only.
  def measure(<<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", width::32, height::32, _::binary>>),
    do: {"image/png", width, height}

  def measure(<<0xFF, 0xD8, rest::binary>>), do: jpeg(rest)
  def measure(_), do: nil

  # The baseline frame header, which is the only one that the service writes.
  defp jpeg(<<0xFF, 0xC0, _::16, 8, height::16, width::16, _::binary>>),
    do: {"image/jpeg", width, height}

  defp jpeg(<<0xFF, marker, length::16, rest::binary>>)
       when marker in [0xC4, 0xDB, 0xE0] and length >= 2,
       do: rest |> binary_slice((length - 2)..-1//1) |> jpeg()

  defp jpeg(_), do: nil

  defp remaining(deadline), do: max(deadline - now(), 0)
  defp now, do: System.monotonic_time(:millisecond)
end
