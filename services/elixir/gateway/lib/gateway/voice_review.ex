defmodule Intercord.Gateway.VoiceReview do
  @moduledoc """
  What a saved change of rights means for live seats.

  `VoiceLeases` marks every seat that has to be checked again and ends it itself if no
  answer comes in time. So nothing here can leave a seat open, and whoever made the
  change does not wait. `run/2` is the process that asks the worker about them.
  """

  alias Intercord.Gateway.{MemberStore, VoiceLeases}

  @answer 750
  # Some failures come back at once. The worker needs time before the next try.
  @pause 100
  # How long the answer to a change waits for the lease process.
  @wait 2_000

  @doc """
  Call in the process that made the change, as soon as it is saved. Options:

  - `channels`: only the seats in these
  - `transfer`: `{revision, repeated?}` of a new owner
  - `member`: `{member, generation}`. This member lost every right, so a seat of up to
    this generation ends now. `:infinity` is any generation, and `0` is none of them

  Returns `:repeat` for a transfer that was handled before, otherwise `:ok`.
  """
  def change(scope, options \\ []) do
    change =
      Map.merge(
        %{process: MemberStore.lease_process(), at: now(), channels: nil, transfer: nil, member: nil},
        Map.new(options)
      )

    # After an error it is still in the mailbox there, or that process and all its
    # seats are gone.
    with {:error, _} <- VoiceLeases.review(scope, change, @wait), do: :ok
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
