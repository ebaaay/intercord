defmodule Intercord.Gateway.WorkerLineTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.WorkerLine

  defp member(name, lane \\ :short), do: {lane, {:member, name}}

  defp put(line, place, command) do
    {:ok, line} = WorkerLine.put(line, place, command)
    line
  end

  defp try_put(line, place) do
    case WorkerLine.put(line, place, {place, 1}) do
      {:ok, line} -> line
      {:full, _} -> line
    end
  end

  # Serve `count` commands. Each is `{name, milliseconds}`, and `again` puts more in.
  defp serve(line, count, again \\ fn line, _ -> line end) do
    Enum.map_reduce(1..count//1, line, fn _, line ->
      {{_, ms} = command, line} = WorkerLine.next(line)
      {command, line |> WorkerLine.spent(ms * 1_000) |> again.(command)}
    end)
  end

  defp names(served), do: Enum.map(served, &elem(&1, 0))

  test "one member's commands keep their order, and an empty line gives nothing" do
    line = Enum.reduce(1..3, WorkerLine.new(), &put(&2, member("a"), {&1, 5}))
    {served, line} = serve(line, 3)
    assert names(served) == [1, 2, 3]
    assert WorkerLine.next(line) == nil
    assert WorkerLine.waiting(line) == 0
  end

  test "a member who comes later goes ahead of the waiting commands of a busy one" do
    line = Enum.reduce(1..20, WorkerLine.new(), fn _, line -> put(line, member("busy"), {"busy", 10}) end)
    {_, line} = serve(line, 5)
    {served, _} = line |> put(member("new"), {"new", 10}) |> serve(2)
    assert "new" in names(served)
  end

  test "a post and its sign-in check do not wait for the page reads of others" do
    again = fn line, {name, ms} -> if(name == "me", do: line, else: put(line, member(name, :read), {name, ms})) end
    line = Enum.reduce(1..30, WorkerLine.new(), &put(&2, member(&1, :read), {&1, 20}))
    {_, line} = serve(line, 100, again)

    # The post is asked for only when the check is answered.
    for ms <- [10, 30], reduce: line do
      line ->
        {served, line} = line |> put(member("me"), {"me", ms}) |> serve(2, again)
        assert "me" in names(served)
        line
    end
  end

  test "members share the time, not the number of commands" do
    again = fn line, {name, ms} -> put(line, member(name), {name, ms}) end
    line = WorkerLine.new() |> put(member("slow"), {"slow", 40}) |> put(member("quick"), {"quick", 10})
    {served, _} = serve(line, 100, again)
    assert %{"slow" => slow, "quick" => quick} = Enum.frequencies(names(served))
    assert quick in (4 * slow - 4)..(4 * slow + 4)
  end

  test "nobody can save up time while away" do
    again = fn line, {name, ms} -> put(line, member(name), {name, ms}) end
    line = Enum.reduce(~w(a b c), WorkerLine.new(), &put(&2, member(&1), {&1, 10}))
    {_, line} = serve(line, 300, again)
    {served, _} = line |> put(member("late"), {"late", 10}) |> serve(40, again)
    assert Enum.frequencies(names(served))["late"] in 9..11
  end

  test "an ordinary command waits for at most one long one, also behind a long read of its own member" do
    long = fn line, name -> put(line, member(name, :long), {name, 500}) end
    line = Enum.reduce(1..20, WorkerLine.new(), &long.(&2, &1))
    {_, line} = serve(line, 3)
    {served, _} = line |> long.("me") |> put(member("me"), {"post", 10}) |> serve(2)
    assert "post" in names(served)
  end

  test "the lanes share the time as well, and long commands get the smallest part" do
    places = %{host: {:host, {:host, "channel_read"}}, short: member("a"), long: member("a", :long), unknown: {:unknown, :unknown}}
    again = fn line, {name, ms} -> put(line, places[name], {name, ms}) end
    line = Enum.reduce([host: 5, short: 10, long: 30, unknown: 1], WorkerLine.new(), &again.(&2, &1))
    {served, _} = serve(line, 900, again)
    time = Enum.reduce(served, %{}, fn {name, ms}, sum -> Map.update(sum, name, ms, &(&1 + ms)) end)
    assert_in_delta time.host / time.short, 1, 0.1
    assert_in_delta time.short / time.long, 3, 0.3
    assert_in_delta time.short / time.unknown, 8, 0.8
  end

  test "a lane that was empty has saved up no time" do
    short = fn line, _ -> put(line, member("a"), {:short, 10}) end
    {_, line} = WorkerLine.new() |> short.(nil) |> serve(100, short)
    host = {:host, {:host, "channel_read"}}
    {served, _} = 1..30 |> Enum.reduce(line, fn _, line -> put(line, host, {:host, 10}) end) |> serve(20, short)
    assert Enum.frequencies(names(served)).short in 9..11
  end

  test "the more commands wait, the fewer one member may have, and all 256 find one" do
    fill = fn line, who ->
      Enum.reduce_while(1..1_000, {line, 0}, fn _, {line, count} ->
        case WorkerLine.put(line, member(who), {who, 1}) do
          {:ok, line} -> {:cont, {line, count + 1}}
          {:full, wait} when wait in 100..5_000 -> {:halt, {line, count}}
        end
      end)
    end

    {line, first} = fill.(WorkerLine.new(), 0)
    assert first == 31

    {counts, line} =
      Enum.map_reduce(1..255, line, fn who, line ->
        {line, count} = fill.(line, who)
        {count, line}
      end)

    counts = Enum.reverse(counts)
    assert counts == Enum.sort(counts)
    assert List.first(counts) == 1
    # No more than one each beyond the 512, also when all fill the other lanes as well.
    assert WorkerLine.waiting(line) < 512 + 256
    for lane <- [:read, :long], do: assert({:ok, _} = WorkerLine.put(line, member(0, lane), {0, 1}))
    line = for lane <- [:read, :long], who <- 0..255, _ <- 1..3, reduce: line, do: (line -> try_put(line, member(who, lane)))
    assert WorkerLine.waiting(line) < 512 + 3 * 256
  end

  test "whatever a member reads, their post and their call find a place" do
    # Ten devices that open the community at the same moment, and many reads more.
    lanes = [:read, :long, :read, :read, :read, :read]
    line = for _ <- 1..10, lane <- lanes, reduce: WorkerLine.new(), do: (line -> try_put(line, member("me", lane)))
    assert {:full, _} = WorkerLine.put(line, member("me", :read), {:read, 1})
    # The post, a renewal of the seat and the check of a live socket.
    line = Enum.reduce(1..3, line, &put(&2, member("me"), {{:post, &1}, 1}))
    {served, _} = serve(line, 8)
    assert {:post, 3} in names(served)
  end

  test "after the time that a refused member is told there is a place again" do
    # Commands of 20 ms. The first 31 teach the line how long they take.
    fill = fn line, who ->
      Enum.reduce(1..40, line, fn _, line ->
        case WorkerLine.put(line, member(who), {who, 20}) do
          {:ok, line} -> line
          {:full, _} -> line
        end
      end)
    end

    {_, line} = WorkerLine.new() |> fill.(0) |> serve(31)
    # The first one filled the line before the others came, so one turn is not enough.
    line = Enum.reduce(1..4, line, &fill.(&2, &1))
    assert {:full, wait} = WorkerLine.put(line, member(1), {1, 20})
    assert wait in 101..1_000
    {_, line} = serve(line, div(wait, 20))
    assert {:ok, _} = WorkerLine.put(line, member(1), {1, 20})
  end

  test "a member who is done is forgotten" do
    line = Enum.reduce(1..50, WorkerLine.new(), &put(&2, member(&1), {&1, 3}))
    {_, line} = serve(line, 50)
    assert Enum.all?(line.lanes, fn {_, lane} -> lane.asking == %{} end)
  end

  test "a command is placed by what it does and who asks" do
    a = String.duplicate("a", 64)

    lanes = %{
      long: ~w(attachment_get attachment_upload audit_log banner_get banner_set directory discord_guild embed_picture emoji_add emoji_get) ++
          ~w(role_icon_get role_icon_set search sticker_add sticker_get),
      read:
        ~w(bans channel_permissions channel_settings channels discord_messages editable_settings emojis forum_list) ++
          ~w(forum_thread forum_thread_page history history_page invites message_page message_window ownership reactors) ++
          ~w(read_state role_settings roles stickers timeouts),
      short:
        ~w(auth emoji_remove emoji_rename forum_post forum_reply leave mark_read message_delete message_edit post react renew revoke) ++
          ~w(transfer_ownership voice_admit)
    }

    for {lane, ops} <- lanes, op <- ops do
      assert {op, WorkerLine.place(%{op: op, session: a})} == {op, {lane, {:session, a}}}
      assert {op, WorkerLine.place(%{"op" => op, "session" => a, "text" => "x"})} == {op, {lane, {:session, a}}}
    end

    assert WorkerLine.place(%{"op" => "join", "session" => a, "member" => "m"}) == {:short, {:member, "m"}}
    # The proof has named the member, and the session is still unknown.
    assert WorkerLine.place(%{op: "resume", session: a, member: "m"}) == {:short, {:member, "m"}}
    # The check is for a member, but the gateway makes it.
    assert WorkerLine.place(%{op: "channel_read", session: a}) == {:host, {:host, "channel_read"}}
    assert WorkerLine.place(%{op: "ping"}) == {:short, :anyone}
    for op <- ~w(onboarding onboarding_mine), do: assert({:read, _} = WorkerLine.place(%{op: op, session: a}))
  end
end
