defmodule Intercord.Gateway.SearchLimit do
  @moduledoc "Sliding window for searches, shared by all sessions of a member."
  use GenServer

  @limit 5
  @window 10_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  def take(member) do
    GenServer.call(__MODULE__, {:take, member})
  catch
    :exit, _ -> {:error, :not_sent}
  end

  @impl true
  def init(_) do
    Process.send_after(self(), :sweep, @window)
    {:ok, %{}}
  end

  @impl true
  def handle_call(message, from, members),
    do: handle_call(message, from, members, System.monotonic_time(:millisecond))

  @doc false
  def handle_call({:take, member}, _, members, now) do
    recent = Enum.take_while(Map.get(members, member, []), &(&1 > now - @window))

    if length(recent) == @limit do
      {:reply, {:error, {:rate_limited, List.last(recent) + @window - now, false}}, members}
    else
      {:reply, :ok, Map.put(members, member, [now | recent])}
    end
  end

  @impl true
  def handle_info(:sweep, members) do
    Process.send_after(self(), :sweep, @window)
    sweep(members, System.monotonic_time(:millisecond))
  end

  @doc false
  def sweep(members, now) do
    {:noreply, Map.reject(members, fn {_, [latest | _]} -> latest <= now - @window end)}
  end
end
