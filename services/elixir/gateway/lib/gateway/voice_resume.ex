defmodule Intercord.Gateway.VoiceResume do
  @moduledoc """
  Classifies a resume after authentication without touching a socket or lease.
  The caller must atomically claim a held seat before returning `resumed: true`.
  The room is scoped to the community before lookup. Session is the stable sign-in
  binding. `bearer_until` comes from authentication, never from the alias cache.
  A nil hold deadline means a signaling socket still owns the seat.
  """

  def decision(seat, request, now) do
    cond do
      request.bearer_until <= now -> :refuse
      seat.lease_until <= now or expired_hold?(seat.hold_until, now) -> :admit
      is_nil(seat.hold_until) -> :refuse
      same_seat?(seat, request) -> :resume
      true -> :refuse
    end
  end

  defp expired_hold?(nil, _now), do: false
  defp expired_hold?(until, now), do: until <= now

  defp same_seat?(seat, request) do
    keys = [:session, :member, :generation, :channel_id, :seat]
    Enum.all?(keys, &(Map.fetch!(seat, &1) == Map.fetch!(request, &1)))
  end
end
