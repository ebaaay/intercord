defmodule Intercord.Gateway.VoiceResume do
  @moduledoc """
  Classifies a resume after authentication without touching a socket or lease.
  `seat` is the member's one seat in the community, or nil. Session is the stable
  sign-in binding. `bearer_until` comes from authentication, never from the alias
  cache. A nil hold deadline means that a socket still looks open.

  `token` is the one that only the call in the seat got with its `ready`. Without it a
  second window with the same sign-in could take the seat.

  - `:resume`: the caller must move the seat to the new socket in one step, before it
    returns `resumed: true`. It closes an old socket that still looks open as
    `replaced`, and nothing that comes from there later may touch the seat.
  - `:replaced`: another call of the member holds the seat. Close the requester with
    that reason and leave the seat alone.
  - `:refuse`: close the requester without a `closed` message.
  - `:admit`: there is nothing to resume, so this is a fresh join.
  """

  def decision(seat, request, now) do
    cond do
      request.bearer_until <= now -> :refuse
      is_nil(seat) or over?(seat, now) -> :admit
      same_seat?(seat, request) -> if(seat.answered, do: :resume, else: :refuse)
      seat.member == request.member -> :replaced
      true -> :refuse
    end
  end

  defp over?(%{lease_until: lease, hold_until: hold}, now),
    do: lease <= now or (hold != nil and hold <= now)

  defp same_seat?(seat, request) do
    keys = [:session, :member, :generation, :channel_id, :seat]

    Enum.all?(keys, &(Map.fetch!(seat, &1) == Map.fetch!(request, &1))) and
      Plug.Crypto.secure_compare(seat.token, request.token)
  end
end
