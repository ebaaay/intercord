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
    {client, network} = groups(address)
    client = digest(client, key)
    network = network && digest(network, key)

    if map_size(slots) >= total or
         Enum.count(slots, fn {_, {id, _, _}} -> id == client end) >= per_address or
         (network && Enum.count(slots, fn {_, {_, id, _}} -> id == network end) >= 4 * per_address) do
      {:reply, {:error, :too_many_requests}, state}
    else
      slot = {client, network, Process.monitor(pid)}
      {:reply, :ok, {Map.put(slots, pid, slot), per_address, total, key}}
    end
  end

  # As in deploy/web/nginx.conf: one person usually has a whole IPv6 /64, and one
  # customer often has many of them in a /48. nginx frees a place when a client
  # leaves, but here it stays taken until the next heartbeat. Counting whole
  # addresses would let one person fill every place by changing address.
  # IPv4 clients of a listener for both kinds have an address in ::ffff:0:0/96.
  defp groups({0, 0, 0, 0, 0, 0xFFFF, _, _} = address), do: {address, nil}
  defp groups({a, b, c, d, _, _, _, _}), do: {{:net64, a, b, c, d}, {:net48, a, b, c}}
  defp groups(address), do: {address, nil}

  defp digest(value, key), do: :crypto.mac(:hmac, :sha256, key, :erlang.term_to_binary(value))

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
    if slot, do: Process.demonitor(elem(slot, 2), [:flush])
    {slots, per_address, total, key}
  end
end
