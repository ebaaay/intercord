defmodule Intercord.Gateway.VoiceReview do
  @moduledoc """
  Rechecks live seats after a committed authority change.

  The worker answers for up to 64 seats at a time. Refused seats end
  after each answer. Seats without an answer are asked about again until five seconds are
  over, and end then. So a busy host does not cost everybody their call.
  """

  alias Intercord.Gateway.{MemberStore, VoiceLeases}

  @budget 5_000
  # Left at the end for the lease process.
  @reserve 250
  @answer 750
  # Some failures come back at once. The worker needs time before the next try.
  @pause 100

  def run(scope, channels, transfer) do
    deadline = now() + @budget - @reserve

    case VoiceLeases.review(scope, MemberStore.lease_process(), channels, transfer) do
      :repeat ->
        :repeat

      {:ok, seats} ->
        unchecked = seats |> Enum.chunk_every(64) |> review(scope, deadline)
        transfer = if unchecked == [], do: transfer

        with :ok <- VoiceLeases.finish_review(scope, unchecked, transfer) do
          if unchecked == [], do: :ok, else: {:error, :unavailable}
        end

      {:error, :restarted} ->
        {:error, :unavailable}

      _ ->
        VoiceLeases.cancel_authority(scope)
        {:error, :unavailable}
    end
  end

  # One round over the batches. Returns the seats that must end without an answer.
  defp review(batches, scope, deadline) do
    {left, unchecked} =
      Enum.reduce(batches, {[], []}, fn batch, {left, unchecked} ->
        case ask(batch, deadline) do
          # At once, because the next batch can take a while.
          {:ok, refused} -> {if(left == [], do: finish(scope, refused), else: refused ++ left), unchecked}
          :error -> {left, [batch | unchecked]}
        end
      end)

    cond do
      left == [] and unchecked == [] ->
        []

      left == [] and now() + @pause < deadline ->
        Process.sleep(@pause)
        review(Enum.reverse(unchecked), scope, deadline)

      true ->
        left ++ for({token, _} <- Enum.concat(unchecked), do: token)
    end
  end

  # Returns the seats of which the lease process has not said that they ended.
  defp finish(_, []), do: []
  defp finish(scope, refused), do: if(VoiceLeases.finish_review(scope, refused, nil) == :ok, do: [], else: refused)

  defp ask(batch, deadline) do
    request = Enum.map(batch, &elem(&1, 1))
    until = min(deadline, now() + @answer)

    with {:ok, %{"allowed" => allowed} = reply} when map_size(reply) == 1 and is_list(allowed) <-
           MemberStore.request(%{op: "voice_review", seats: request}, until),
         true <- length(allowed) == length(batch) and Enum.all?(allowed, &is_boolean/1) do
      {:ok, for({{token, _}, false} <- Enum.zip(batch, allowed), do: token)}
    else
      _ -> :error
    end
  end

  defp now, do: System.monotonic_time(:millisecond)
end
