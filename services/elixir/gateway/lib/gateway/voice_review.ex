defmodule Intercord.Gateway.VoiceReview do
  @moduledoc "Rechecks live seats after a committed authority change."

  alias Intercord.Gateway.{MemberStore, VoiceLeases}

  def run(scope, channels, transfer) do
    deadline = System.monotonic_time(:millisecond) + 5_000

    case VoiceLeases.review(scope, MemberStore.lease_process(), channels, transfer) do
      :repeat ->
        :repeat

      {:ok, seats} ->
        {denied, complete?} = seats |> Enum.chunk_every(64) |> Enum.reduce({[], true}, &review(&1, &2, deadline))
        with :ok <- VoiceLeases.finish_review(scope, denied, complete? && transfer) do
          if complete?, do: :ok, else: {:error, :unavailable}
        end

      {:error, :restarted} ->
        {:error, :unavailable}

      _ ->
        VoiceLeases.cancel_authority(scope)
        {:error, :unavailable}
    end
  end

  defp review(batch, {denied, complete?}, deadline) do
    request = Enum.map(batch, &elem(&1, 1))
    until = min(deadline, System.monotonic_time(:millisecond) + 750)

    with {:ok, %{"allowed" => allowed} = reply} when map_size(reply) == 1 and is_list(allowed) <-
           MemberStore.request(%{op: "voice_review", seats: request}, until),
         true <- length(allowed) == length(batch) and Enum.all?(allowed, &is_boolean/1) do
      refused = for {{token, _}, false} <- Enum.zip(batch, allowed), do: token
      {refused ++ denied, complete?}
    else
      _ -> {Enum.map(batch, &elem(&1, 0)) ++ denied, false}
    end
  end
end
