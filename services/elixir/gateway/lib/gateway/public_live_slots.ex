defmodule Intercord.Gateway.PublicLiveSlots do
  @moduledoc "Admission for streams, before authorization, cursor parsing or subscribing."
  use GenServer

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  def take(address), do: GenServer.call(__MODULE__, {:take, address})
  def release, do: GenServer.cast(__MODULE__, {:release, self()})

  @impl true
  def init(opts),
    do: {:ok, {%{}, Keyword.get(opts, :per_address, 10), Keyword.get(opts, :total, 256)}}

  @impl true
  def handle_call({:take, address}, {pid, _}, {slots, per_address, total} = state) do
    if map_size(slots) >= total or
         Enum.count(slots, fn {_, {ip, _}} -> ip == address end) >= per_address do
      {:reply, {:error, :too_many_requests}, state}
    else
      {:reply, :ok, {Map.put(slots, pid, {address, Process.monitor(pid)}), per_address, total}}
    end
  end

  @impl true
  def handle_cast({:release, pid}, state), do: {:noreply, free(pid, state)}

  @impl true
  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, free(pid, state)}

  defp free(pid, {slots, per_address, total}) do
    {slot, slots} = Map.pop(slots, pid)
    if slot, do: Process.demonitor(elem(slot, 1), [:flush])
    {slots, per_address, total}
  end
end
