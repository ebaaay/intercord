defmodule Intercord.Gateway.CleanUp do
  @moduledoc """
  Asks the storage worker from time to time to remove uploads that nobody
  posted and files of deleted messages. The worker decides what may go. It does
  a small part each time, because it serves one request at a time, so ask again
  soon while there is more.

  A failure changes nothing here: the next turn comes anyway. The log gets
  counts, never names.
  """

  use GenServer
  require Logger

  alias Intercord.Gateway.MemberStore

  @first :timer.minutes(1)
  @pause :timer.minutes(10)
  @more :timer.seconds(5)

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @impl true
  def init(opts) do
    state = Map.merge(%{first: @first, pause: @pause, more: @more}, Map.new(opts))
    {:ok, state, {:continue, :wait}}
  end

  @impl true
  def handle_continue(:wait, state), do: {:noreply, next(state, state.first)}

  @impl true
  def handle_info(:clean_up, state), do: {:noreply, next(state, run(state))}
  def handle_info(_, state), do: {:noreply, state}

  defp next(state, delay) do
    Process.send_after(self(), :clean_up, delay)
    state
  end

  defp run(state) do
    case MemberStore.request(%{op: "clean_up"}) do
      {:ok, %{"setAside" => aside, "removed" => removed, "kept" => kept, "more" => more} = reply}
      when map_size(reply) == 4 and is_integer(aside) and is_integer(removed) and
             is_integer(kept) and is_boolean(more) ->
        if aside + removed + kept > 0 do
          Logger.info("Attachment clean-up: #{aside} set aside, #{removed} removed, #{kept} kept")
        end

        # Only progress is worth going on for. What was kept is still there.
        if more and aside + removed > 0, do: state.more, else: state.pause

      # The worker is busy, away or older than this command.
      _ ->
        state.pause
    end
  end
end
