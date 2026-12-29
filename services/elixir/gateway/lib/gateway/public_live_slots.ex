defmodule Intercord.Gateway.PublicLiveSlots do
  @moduledoc "Admission for streams, before authorization, cursor parsing or subscribing."
  use GenServer

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  def take(address), do: GenServer.call(__MODULE__, {:take, address})
  def release, do: GenServer.cast(__MODULE__, {:release, self()})

  @impl true
  def init(opts),
    do:
      {:ok,
       {%{}, Keyword.get(opts, :per_address, 10), Keyword.get(opts, :total, 256),
        :crypto.strong_rand_bytes(32)}}

  @impl true
  def handle_call({:take, address}, {pid, _}, {slots, per_address, total, key} = state) do
    client = :crypto.mac(:hmac, :sha256, key, :erlang.term_to_binary(address))

    if map_size(slots) >= total or
         Enum.count(slots, fn {_, {id, _}} -> id == client end) >= per_address do
      {:reply, {:error, :too_many_requests}, state}
    else
      {:reply, :ok,
       {Map.put(slots, pid, {client, Process.monitor(pid)}), per_address, total, key}}
    end
  end

  # The last call and sys debug log can still hold the input address.
  @impl true
  def format_status(status) do
    Map.new(status, fn
      {:log, _} -> {:log, []}
      {field, _} -> {field, :redacted}
    end)
  end

  @impl true
  def handle_cast({:release, pid}, state), do: {:noreply, free(pid, state)}

  @impl true
  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, free(pid, state)}

  defp free(pid, {slots, per_address, total, key}) do
    {slot, slots} = Map.pop(slots, pid)
    if slot, do: Process.demonitor(elem(slot, 1), [:flush])
    {slots, per_address, total, key}
  end
end
