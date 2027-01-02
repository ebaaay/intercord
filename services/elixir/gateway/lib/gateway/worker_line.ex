defmodule Intercord.Gateway.WorkerLine do
  @moduledoc """
  The line in front of the one storage worker. It decides whose command is next.

  Members share the worker's time, not its number of commands. This is start-time
  fair queuing (Goyal, Vin and Cheng, 1996): each member has a clock that goes on
  by the time that the worker spent for them, and the lowest clock goes first.
  Whoever was away starts at the clock of the command that was served last. So
  they are ahead of members who keep the worker busy, but cannot save up time.

  Before that, five lanes share the time in the same way, each with its own clocks
  for the members, so that no lane has to wait for another to end:

    * `:host` for the gateway's own checks, which limit themselves,
    * `:short` for sign-in, posts and everything that has no other lane,
    * `:read` for pages of messages and lists,
    * `:long` for commands that read or write much. While others wait it gets a
      third of what another lane gets.
    * `:unknown` for bearers that the worker has not named, with an eighth.

  In each lane all bots together take the turns of one member, `:bots`.

  In each lane a member can have commands waiting as long as they are fewer than a
  sixteenth of the free places. That is 31 when nobody else waits and fewer when many
  do. Whoever has none waiting in a lane always gets a place there, so reads never
  refuse a post. A community has at most 256 members, which bounds all this.

  This module only keeps the order. `MemberStore` owns the line and the worker.
  """

  @places 512
  @share 16
  # How fast the clock of a lane goes.
  @lanes [host: 1, short: 1, read: 1, long: 3, unknown: 8]
  # The time that a refused member is told, in milliseconds.
  @wait_ms 100..5_000

  @host_ops ~w(channel_read channel_readers icon_get voice_review)
  @read_ops ~w(bans channel_permissions channel_settings channels discord_messages editable_settings emojis) ++
              ~w(forum_list forum_thread forum_thread_page history history_page invites message_page message_window) ++
              ~w(onboarding onboarding_mine ownership pins reactors read_state role_settings roles stickers thread_members timeouts)
  # A command that can take much longer than a page of messages belongs here.
  @long_ops ~w(attachment_get attachment_upload audit_log automod_rules automod_save banner_get banner_set directory discord_guild) ++
              ~w(embed_picture emoji_add emoji_get) ++
              ~w(icon_set role_icon_get role_icon_set search sticker_add sticker_get)

  @type lane :: :host | :short | :read | :long | :unknown
  @type who :: {:member, String.t()} | {:session, String.t()} | {:host, String.t()} | :unknown | :bots | :anyone

  @doc "The lane of a command, and in whose name it asks."
  @spec place(map) :: {lane, who}
  # A route may build its command from the client's fields, which have strings as keys.
  def place(%{"op" => op} = command) do
    names = for name <- [:session, :member], value = command[Atom.to_string(name)], into: %{op: op}, do: {name, value}
    place(names)
  end

  def place(%{op: op}) when op in @host_ops, do: {:host, {:host, op}}
  def place(%{op: op, member: member}) when op in ["resume", "join"], do: {:short, {:member, member}}
  def place(%{op: op, session: session}) when op in @long_ops, do: {:long, {:session, session}}
  def place(%{op: op, session: session}) when op in @read_ops, do: {:read, {:session, session}}
  def place(%{session: session}), do: {:short, {:session, session}}
  def place(_), do: {:short, :anyone}

  def new do
    lanes = Map.new(@lanes, fn {name, _} -> {name, %{own: 0, clock: 0, cost: 0, asking: %{}}} end)
    %{lanes: lanes, clock: 0, serving: nil, number: 0, waiting: 0}
  end

  @doc "Add a command, or say in how many milliseconds there is a place for one of `who`."
  def put(line, {lane, who}, command) do
    mine = waiting(line, lane, who)
    over = mine * @share - (@places - line.waiting)

    if mine == 0 or over < 0 do
      %{own: own, clock: clock, asking: asking} = line.lanes[lane]
      entry = Map.get(asking, who, %{clock: clock, queue: :queue.new()})
      entry = %{entry | queue: :queue.in({line.number, command}, entry.queue)}
      line = put_in(line.lanes[lane].asking[who], entry)
      line = put_in(line.lanes[lane].own, max(own, line.clock))
      {:ok, %{line | number: line.number + 1, waiting: line.waiting + 1}}
    else
      {:full, wait_ms(line, lane, over)}
    end
  end

  @doc "Take the next command out of the line. Call `spent/2` once it is answered."
  def next(line) do
    case for {name, _} <- @lanes, queues(line.lanes[name]) != [], do: name do
      [] -> nil
      names -> next(line, Enum.min_by(names, &line.lanes[&1].own))
    end
  end

  defp next(line, lane) do
    {_, who} =
      line.lanes[lane]
      |> queues()
      |> Enum.map(fn {who, entry} -> {{entry.clock, elem(:queue.get(entry.queue), 0)}, who} end)
      |> Enum.min()

    entry = line.lanes[lane].asking[who]
    {{:value, {_, command}}, queue} = :queue.out(entry.queue)
    line = put_in(line.lanes[lane].asking[who].queue, queue)
    line = put_in(line.lanes[lane].clock, entry.clock)
    {command, %{line | clock: line.lanes[lane].own, serving: {lane, who}, waiting: line.waiting - 1}}
  end

  @doc "The worker spent this many microseconds on the command that `next/1` gave last."
  def spent(%{serving: nil} = line, _), do: line

  def spent(%{serving: {name, who}} = line, time) do
    lane = update_in(line.lanes[name].asking[who].clock, &(&1 + time)).lanes[name]
    # Forget whoever does not wait and has no time to make up for.
    keep = fn {_, entry} -> entry.clock > lane.clock or waits?(entry) end
    asking = if queues(lane) == [], do: %{}, else: Map.filter(lane.asking, keep)
    lane = %{lane | asking: asking, own: lane.own + time * @lanes[name], cost: lane.cost + div(time - lane.cost, 4)}
    %{put_in(line.lanes[name], lane) | serving: nil}
  end

  @doc "How many commands wait, in all or of one member in a lane."
  def waiting(line), do: line.waiting

  def waiting(line, lane, who) do
    case line.lanes[lane].asking do
      %{^who => %{queue: queue}} -> :queue.len(queue)
      _ -> 0
    end
  end

  @doc "Every command that waits."
  def commands(line) do
    for {_, lane} <- line.lanes, {_, entry} <- lane.asking, {_, command} <- :queue.to_list(entry.queue), do: command
  end

  # In a round everyone in the lane has about one turn. Each round frees one place
  # of this member and one of all others.
  defp wait_ms(line, name, over) do
    members = length(queues(line.lanes[name]))
    turn = for {other, lane} <- line.lanes, other == name or queues(lane) != [], do: lane.cost
    rounds = div(over, @share + members) + 1
    time = div(rounds * members * Enum.sum(turn), 1_000)
    time |> max(@wait_ms.first) |> min(@wait_ms.last)
  end

  defp queues(lane), do: Enum.filter(lane.asking, fn {_, entry} -> waits?(entry) end)
  defp waits?(entry), do: not :queue.is_empty(entry.queue)
end
