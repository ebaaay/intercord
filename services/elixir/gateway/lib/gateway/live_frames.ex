defmodule Intercord.Gateway.LiveFrames do
  @moduledoc """
  A limit on the frames that clients send on their live sockets.

  Discord allows 120 frames in 60 seconds on a connection and closes it with 4008
  after that. Here the count is for a member, with all their sockets and sign-ins
  together, and it goes on after a reconnect. It is higher, because a member can
  have 20 sockets, and a client sends two frames each time it changes the channel.
  """

  use GenServer

  @frames 600
  @window_ms 60_000

  def start_link(opts) do
    name = Keyword.get(opts, :name, __MODULE__)
    GenServer.start_link(__MODULE__, {name, Keyword.get(opts, :window_ms, @window_ms)}, name: name)
  end

  @doc """
  Count one frame, valid or not, before `handle` does anything for it. `sender` is
  the member, or the socket of a guest.
  """
  def count(sender, state, handle), do: if(allow?(sender), do: handle.(), else: close(state))

  @doc "Count the opening of a socket like a frame, so that a member over the limit gets no new one."
  def allow?(sender, name \\ __MODULE__), do: :ets.update_counter(name, sender, 1, {sender, 0}) <= @frames

  @doc "End the connection without waiting for the client's own close. It may connect again."
  def close(state), do: {:stop, {:shutdown, :too_many_frames}, 4008, state}

  @impl true
  def init({name, window_ms}) do
    :ets.new(name, [:named_table, :public, write_concurrency: true])
    :timer.send_interval(window_ms, :next_window)
    {:ok, name}
  end

  # Nobody's count outlives its window, so the table keeps only who sent something.
  @impl true
  def handle_info(:next_window, name) do
    :ets.delete_all_objects(name)
    {:noreply, name}
  end
end
