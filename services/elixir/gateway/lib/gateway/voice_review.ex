defmodule Intercord.Gateway.VoiceReview do
  @moduledoc "Rechecks live seats after an authority change, with a single deadline for all batches."

  alias Intercord.Gateway.{MemberStore, VoiceLeases}

  def run(scope, ref, transfer) do
    deadline = System.monotonic_time(:millisecond) + 5_000

    result =
      case VoiceLeases.review(scope, ref, transfer) do
        :repeat -> :unchanged
        {:ok, seats} -> review(seats, deadline, transfer)
        _ -> :unclear
      end

    case VoiceLeases.finish_change(scope, ref, result) do
      :ok -> if result == :unchanged, do: :repeat, else: :ok
      error -> error
    end
  end

  defp review(seats, deadline, transfer) do
    seats
    |> Enum.chunk_every(64)
    |> Enum.reduce_while({deadline, MapSet.new(), transfer}, fn batch, {_, refused, _} ->
      request =
        Enum.map(batch, fn {_, lease} ->
          Map.take(lease, [:member, :generation, :channel, :seat])
        end)

      with {:ok, %{"allowed" => allowed} = reply} when map_size(reply) == 1 and is_list(allowed) <-
             MemberStore.request(
               %{op: "voice_review", seats: request},
               min(deadline, System.monotonic_time(:millisecond) + 750)
             ),
           true <- length(allowed) == length(batch) and Enum.all?(allowed, &is_boolean/1) do
        denied = for {{token, _}, false} <- Enum.zip(batch, allowed), do: token
        {:cont, {deadline, Enum.into(denied, refused), transfer}}
      else
        _ -> {:halt, :unclear}
      end
    end)
  end
end
