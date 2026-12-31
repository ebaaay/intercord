defmodule Intercord.Gateway.CommunityIcon do
  @moduledoc """
  Keeps the current picture in memory and orders its changes.

  Readers take the current picture from a table, so they never wait for the
  worker. One process owns the table and does everything else, so a late read or a
  retry receipt cannot bring back a picture that was since replaced. It writes the
  table before it answers a change, so the old hash ends with the change.

  This expects one gateway for a community. After a change through another one, the
  old hash stays readable here until somebody asks for a hash that is not in memory.
  """
  use GenServer

  alias Intercord.Gateway.{MemberStore, Thumbnails}

  @max_bytes 1_100_000
  @max_encoded 4 * div(@max_bytes + 2, 3)
  @refresh_ms 2_000

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def get(hash) do
    case cached(hash) do
      nil -> call({:get, hash}, 6_000)
      found -> found
    end
  end

  def set(command, picture, deadline) do
    case call({:set, command, picture, deadline}, max(1, deadline - now())) do
      {:removed, why} ->
        MemberStore.put_removal(why)
        {:error, 401}

      result ->
        result
    end
  end

  def hash?(hash), do: is_binary(hash) and Regex.match?(~r/\A[0-9a-f]{32}\z/, hash)
  def digest(bytes), do: Base.encode16(:crypto.hash(:sha256, bytes), case: :lower)
  def hash(bytes), do: binary_part(digest(bytes), 0, 32)

  defp call(message, timeout) do
    GenServer.call(__MODULE__, message, timeout)
  catch
    :exit, _ -> {:error, 503}
  end

  defp cached(hash) do
    case :ets.lookup(__MODULE__, :current) do
      [{:current, ^hash, type, bytes}] -> {:ok, {type, bytes}}
      _ -> nil
    end
  rescue
    # The process is starting again.
    ArgumentError -> nil
  end

  # The state is what a hash that is not in the table gets, and until when.
  @impl true
  def init(nil) do
    :ets.new(__MODULE__, [:named_table, :protected, read_concurrency: true])
    {:ok, {503, now()}}
  end

  @impl true
  def handle_call({:get, hash}, _, {_, next} = state) do
    # Whoever waited here may find it by now.
    if found = cached(hash) do
      {:reply, found, state}
    else
      {missing, _} = state = if next > now(), do: state, else: {refresh(), now() + @refresh_ms}
      {:reply, cached(hash) || {:error, missing}, state}
    end
  end

  def handle_call({:set, command, picture, deadline}, _, state) do
    expected = if picture, do: elem(picture, 0)

    case MemberStore.request(command, min(deadline, now() + 5_000)) do
      {:ok, %{"icon" => icon, "changed" => true, "retry" => true} = reply}
      when map_size(reply) == 3 and is_nil(icon) == is_nil(expected) ->
        if is_nil(icon) or hash?(icon), do: {:reply, {:ok, reply}, state}, else: unclear()

      {:ok, %{"icon" => ^expected, "changed" => changed, "retry" => false} = reply}
      when map_size(reply) == 3 and is_boolean(changed) and (changed or expected == command.from) ->
        keep(picture)
        {:reply, {:ok, reply}, {404, now() + @refresh_ms}}

      {:error, 401} ->
        {:reply, {:removed, MemberStore.removal()}, state}

      {:error, reason} = error when reason != 503 ->
        {:reply, error, state}

      _ ->
        unclear()
    end
  end

  # The change may have been made, so the next reader asks the worker.
  defp unclear do
    keep(nil)
    {:reply, {:error, 503}, {503, now()}}
  end

  defp keep(nil), do: :ets.delete(__MODULE__, :current)
  defp keep({hash, type, bytes}), do: :ets.insert(__MODULE__, {:current, hash, type, bytes})

  defp now, do: System.monotonic_time(:millisecond)

  # A read that failed says nothing about the picture in the table, so that one stays.
  defp refresh do
    with {:ok, %{"icon" => icon} = reply} when map_size(reply) == 1 <-
           MemberStore.request(%{op: "icon_get"}, now() + 5_000),
         {:ok, picture} <- checked(icon) do
      keep(picture)
      404
    else
      _ -> 503
    end
  end

  defp checked(nil), do: {:ok, nil}

  defp checked(
         %{"hash" => hash, "type" => type, "data" => data, "width" => width, "height" => height} =
           icon
       )
       when map_size(icon) == 5 and type in ["image/png", "image/jpeg"] and width in 1..512 and
              height in 1..512 and
              is_binary(data) and byte_size(data) <= @max_encoded do
    with {:ok, bytes} when byte_size(bytes) in 1..@max_bytes <- Base.decode64(data),
         {^type, ^width, ^height} <- Thumbnails.measure(bytes),
         true <- hash == hash(bytes) do
      {:ok, {hash, type, bytes}}
    else
      _ -> :error
    end
  end

  defp checked(_), do: :error
end
