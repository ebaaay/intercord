defmodule Intercord.Gateway.VoiceFloor do
  @moduledoc """
  Who has raised a hand, is invited and may speak in the stages of a community.

  This is only data and rules. `VoiceLeases` holds it beside the seats, so that a
  permission, its use and its end are steps of one process: nothing can be used after it
  was taken away. Nothing of it is stored. After a restart everybody is in the audience.

  Everything here hangs on a live seat and is gone with it, see `prune/3` and `ended/3`:

  - A **hand** belongs to the seat of a listener.
  - An **invitation** belongs to the seat of the listener, and to the one who invited. It
    ends when that member has no seat in the stage any more, and after a minute.
  - A **permission** is made by the member who accepts, or by a moderator for themselves.
    It waits a few seconds for a seat that speaks and then lives as long as that seat. It
    counts for the sign-in that asked, and for one seat. While it waits, the client closes
    the connection of the audience, which the SFU reports as lost. Only that may end the
    seat of the audience without ending the permission.
  """

  @invited_ms 60_000
  @permitted_ms 15_000
  # Everybody in a room fits. The SFU has the same number.
  @max_speakers 16

  def new, do: %{}
  def max_wait, do: @invited_ms

  @doc """
  One step of `who` in the stage `{scope, channel}`. `who` has the `member`, `generation`
  and `session` that the worker and the lease process know. Steps:

  - `:raise` and `:lower` a hand, and `:back`: decline, or go back to the audience
  - `{:accept, by}`: the invitation by this member, whose right the worker has just checked
  - `:moderate`: speak by right, which the worker has just checked
  - `{:invite, target}` and `{:send_back, target}`: for a moderator. The second also
    dismisses a hand and withdraws an invitation

  Returns `{:ok, floor, tokens}` with the leases that must end, or `{:error, reason}`:
  `:no_seat` if somebody is not in this stage, `:not_invited`, or `:full`.
  """
  def step(floor, leases, room, who, step, now) do
    floor = prune(floor, leases, now)

    with {:ok, token, lease} <- own_seat(leases, room, who, step),
         {:ok, now_here, ended} <- act(here(floor, room), leases, room, {who, token, lease}, step, now),
         do: {:ok, put(floor, room, now_here), ended}
  end

  # A moderator decides about others also while they use another device.
  defp own_seat(leases, room, who, {name, _}) when name in [:invite, :send_back] do
    case seat(leases, room, who) do
      nil when name == :invite -> {:error, :no_seat}
      nil -> {:ok, nil, nil}
      {token, lease} -> {:ok, token, lease}
    end
  end

  defp own_seat(leases, room, who, _) do
    case seat(leases, room, who) do
      {token, %{session: session} = lease} when session == who.session -> {:ok, token, lease}
      _ -> {:error, :no_seat}
    end
  end

  defp act(here, _, _, {_, _, %{seat: "publish"}}, step, _) when step in [:raise, :lower, :moderate], do: {:ok, here, []}
  # They have decided already. A second hand would stay after the invitation.
  defp act(here, _, _, {who, token, _}, :raise, _) do
    if is_map_key(here.invited, who.member) or is_map_key(here.permitted, who.member) or List.keymember?(here.hands, who.member, 0),
      do: {:ok, here, []},
      else: {:ok, %{here | hands: here.hands ++ [{who.member, token}]}, []}
  end

  defp act(here, _, _, {who, _, _}, :lower, _), do: {:ok, lower(here, who.member), []}
  defp act(here, _, _, {who, token, lease}, :back, _), do: {:ok, forget(here, who.member), speaking(token, lease)}

  defp act(here, leases, room, {who, _, _}, {:accept, by}, now) do
    case here.invited[who.member] do
      %{by: ^by} -> permit(here, leases, room, who, "speak", now)
      _ -> {:error, :not_invited}
    end
  end

  defp act(here, leases, room, {who, _, _}, :moderate, now), do: permit(here, leases, room, who, "moderate", now)

  defp act(here, leases, room, {who, _, _}, {:invite, target}, now) do
    case seat(leases, room, target) do
      nil ->
        {:error, :no_seat}

      _ when target.member == who.member ->
        {:error, :no_seat}

      {_, %{seat: "publish"}} ->
        {:ok, here, []}

      {token, _} ->
        invitation = %{token: token, by: Map.take(who, [:member, :generation]), until: now + @invited_ms}
        {:ok, here |> lower(target.member) |> put_in([:invited, target.member], invitation), []}
    end
  end

  defp act(here, leases, room, _, {:send_back, target}, _) do
    case seat(leases, room, target) do
      # Between two seats, with a permission that is not used yet.
      nil -> if(waiting?(here, target), do: {:ok, forget(here, target.member), []}, else: {:error, :no_seat})
      {token, lease} -> {:ok, forget(here, target.member), speaking(token, lease)}
    end
  end

  defp speaking(token, %{seat: "publish"}), do: [token]
  defp speaking(_, _), do: []

  # Whoever waits for their seat has a place already.
  defp permit(here, leases, {scope, channel}, who, right, now) do
    speakers = Enum.count(leases, fn {_, lease} -> lease.scope == scope and lease.channel == channel and lease.seat == "publish" end)
    waiting = Enum.count(here.permitted, fn {member, permission} -> permission.token == nil and member != who.member end)

    if speakers + waiting >= @max_speakers do
      {:error, :full}
    else
      permission = %{right: right, generation: who.generation, session: who.session, until: now + @permitted_ms, token: nil}
      {:ok, here |> forget(who.member) |> put_in([:permitted, who.member], permission), []}
    end
  end

  @doc "Who invited the member with this seat, or nil."
  def invited_by(floor, leases, room, who, now) do
    here = floor |> prune(leases, now) |> here(room)
    with %{by: by} <- here.invited[who.member], {_, %{session: session}} when session == who.session <- seat(leases, room, who), do: by, else: (_ -> nil)
  end

  @doc """
  By which right this sign-in may speak now, `"speak"` or `"moderate"`, or nil. Also for a
  seat that speaks already, because its client asks again when it comes back.
  """
  def right(floor, leases, room, member, session, now) do
    case floor |> prune(leases, now) |> here(room) do
      %{permitted: %{^member => %{session: ^session, right: right}}} -> right
      _ -> nil
    end
  end

  @doc "Whether a new seat that speaks may use the permission. Only one can, and only once."
  def free?(floor, leases, room, who, right, now) do
    wanted = %{right: right, generation: who.generation, session: who.session, token: nil}
    here = floor |> prune(leases, now) |> here(room)
    match?(%{}, here.permitted[who.member]) and Map.delete(here.permitted[who.member], :until) == wanted
  end

  @doc "The permission goes to the seat with this lease."
  def take(floor, room, member, token), do: put_in(floor[room].permitted[member].token, token)

  @doc "What everybody in the stage may know: the hands in their order, and who is invited."
  def view(floor, room) do
    here = here(floor, room)
    %{hands: Enum.map(here.hands, &elem(&1, 0)), invited: here.invited |> Map.keys() |> Enum.sort()}
  end

  @doc "Without everything whose seat or time is over."
  def prune(floor, leases, now) do
    for {room, here} <- floor,
        here = %{
          hands: Enum.filter(here.hands, fn {_, token} -> is_map_key(leases, token) end),
          invited:
            Map.filter(here.invited, fn {_, invitation} ->
              invitation.until > now and is_map_key(leases, invitation.token) and
                (seat(leases, room, invitation.by) != nil or waiting?(here, invitation.by))
            end),
          permitted: Map.filter(here.permitted, fn {_, permission} -> permitted?(leases, permission, now) end)
        },
        here != empty(),
        into: %{},
        do: {room, here}
  end

  defp permitted?(_, %{token: nil, until: until}, now), do: until > now
  defp permitted?(leases, %{token: token}, _), do: is_map_key(leases, token)

  defp waiting?(here, %{member: member, generation: generation}),
    do: match?(%{^member => %{token: nil, generation: ^generation}}, here.permitted)

  @doc "These seats have ended. Call it before `prune/3`, because only the reason tells what it means."
  def ended(floor, _, :unavailable), do: floor

  def ended(floor, seats, _) do
    Enum.reduce(seats, floor, fn {_, lease}, floor ->
      room = {lease.scope, lease.channel}
      here = here(floor, room)
      if waiting?(here, lease), do: put(floor, room, %{here | permitted: Map.delete(here.permitted, lease.member)}), else: floor
    end)
  end

  @doc "Every seat of a community has ended."
  def clear(floor, scope), do: Map.reject(floor, fn {{of, _}, _} -> of == scope end)

  # The member's seat in this stage, with its token.
  defp seat(leases, {scope, channel}, %{member: member, generation: generation}) do
    Enum.find(leases, fn {_, lease} ->
      lease.member == member and lease.channel == channel and lease.scope == scope and lease.generation == generation and is_map_key(lease, :stage)
    end)
  end

  defp empty, do: %{hands: [], invited: %{}, permitted: %{}}
  defp here(floor, room), do: Map.get(floor, room, empty())
  defp put(floor, room, here), do: if(here == empty(), do: Map.delete(floor, room), else: Map.put(floor, room, here))

  defp lower(here, member), do: %{here | hands: List.keydelete(here.hands, member, 0)}
  defp forget(here, member), do: %{lower(here, member) | invited: Map.delete(here.invited, member), permitted: Map.delete(here.permitted, member)}
end
