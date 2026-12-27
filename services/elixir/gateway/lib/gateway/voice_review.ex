defmodule Intercord.Gateway.VoiceReview do
  @moduledoc """
  Ends the voice seats that a change took the right from, and no others.

  Call `run/1` once the change is known to be committed. The worker then says for
  every live seat, in one snapshot, whether it would be admitted now. Admissions
  that are still on their way are marked and ask the worker again.

  Without a clear answer every seat ends. So a failure can end too many seats,
  but never leaves one that lost its right.
  """

  alias Intercord.Gateway.{MemberStore, VoiceLeases}

  # The worker takes this many at once.
  @part 64

  def run(config) do
    scope = {config.origin, config.community}

    with {:ok, seats} <- VoiceLeases.begin_review(scope) do
      case refused(seats) do
        {:ok, tokens} -> VoiceLeases.finish_review(scope, tokens)
        :unclear -> VoiceLeases.revoke_scope(scope)
      end
    end
  end

  defp refused(seats) do
    seats
    |> Enum.chunk_every(@part)
    |> Enum.reduce_while({:ok, []}, fn part, {:ok, refused} ->
      case ask(part) do
        {:ok, tokens} -> {:cont, {:ok, tokens ++ refused}}
        :unclear -> {:halt, :unclear}
      end
    end)
  end

  defp ask(seats) do
    questions = Enum.map(seats, &Map.take(&1, [:member, :generation, :channel, :seat]))

    with {:ok, %{"allowed" => allowed} = reply} when map_size(reply) == 1 and is_list(allowed) <-
           MemberStore.request(%{op: "voice_review", seats: questions}),
         true <- length(allowed) == length(seats) and Enum.all?(allowed, &is_boolean/1) do
      {:ok, for({seat, false} <- Enum.zip(seats, allowed), do: seat.token)}
    else
      _ -> :unclear
    end
  end
end
