defmodule Intercord.Gateway.VoiceReview do
  @moduledoc """
  What a saved change of rights means for live seats.

  `VoiceLeases` marks every seat that has to be checked again and ends it itself if no
  answer comes in time. So nothing here can leave a seat open, and whoever made the
  change does not wait. `run/2` is the process that asks the worker about them.
  """

  alias Intercord.Gateway.{MemberStore, VoiceLeases, VoiceSfu}

  @answer 750
  # Some failures come back at once. The worker needs time before the next try.
  @pause 100
  # How long a moderator waits for the end of the audio.
  @settle 2_000
  @again 50

  @doc """
  Call in the process that made the change, as soon as it is saved. Options:

  - `channels`: only the seats in these
  - `transfer`: `{revision, repeated?}` of a new owner
  - `member`: `{member, generation}`. This member lost every right, so a seat of up to
    this generation ends now. `:infinity` is any generation, and `0` is none of them

  Returns `:repeat` for a transfer that was handled before. Otherwise `:ok`, or
  `{:closing, until}` if `member` may still have a seat at the SFU. See `closed?/1`.
  """
  def change(scope, options \\ []) do
    now = now()

    change =
      Map.merge(
        %{process: MemberStore.lease_process(), at: now, channels: nil, transfer: nil, member: nil},
        Map.new(options)
      )

    case VoiceLeases.review(scope, change, @settle) do
      {:ok, true} -> {:closing, now + @settle}
      {:ok, false} -> :ok
      :repeat -> :repeat
      # It is still in the mailbox there, or that process and all its seats are gone.
      # Nobody can say now when the SFU has heard of it.
      {:error, _} -> if change.member, do: {:closing, now}, else: :ok
    end
  end

  @doc "Wait until the SFU has confirmed the end, or until the time from `change/2` is over."
  def closed?(until) do
    left = until - now()

    cond do
      left <= 0 -> false
      VoiceSfu.settled(left) == :ok -> true
      # That process may just be starting again.
      true -> Process.sleep(@again) && closed?(until)
    end
  end

  @doc "Ask about the marked seats of a scope until none is left."
  def run(leases, scope) do
    with {:ok, [_ | _] = batch, due} <- VoiceLeases.unchecked(leases, scope),
         :ok <- answer(leases, scope, batch, due),
         do: run(leases, scope)
  end

  defp answer(leases, scope, batch, due) do
    request = Enum.map(batch, &elem(&1, 1))

    with {:ok, %{"allowed" => allowed} = reply} when map_size(reply) == 1 and is_list(allowed) <-
           MemberStore.request(%{op: "voice_review", seats: request}, min(due, now() + @answer)),
         true <- length(allowed) == length(batch) and Enum.all?(allowed, &is_boolean/1) do
      {kept, refused} = batch |> Enum.zip(allowed) |> Enum.split_with(&elem(&1, 1))
      tokens = &for({{token, _}, _} <- &1, do: token)
      VoiceLeases.finish_review(scope, tokens.(refused), tokens.(kept), leases)
    else
      _ -> Process.sleep(@pause)
    end
  end

  defp now, do: System.monotonic_time(:millisecond)
end
