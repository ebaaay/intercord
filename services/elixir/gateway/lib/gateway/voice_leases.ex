defmodule Intercord.Gateway.VoiceLeases do
  @moduledoc """
  Short-lived gateway leases for an authenticated voice seat.

  The lease is bound to the community scope and the presented member session.
  It is an admission handle only. It is not an SFU grant and carries no media
  endpoint or authorization decision for a client to override.
  """

  use GenServer

  @ttl_ms 60_000
  @token_bytes 32

  def start_link(_opts), do: GenServer.start_link(__MODULE__, %{}, name: __MODULE__)

  def admit(scope, session, member, channel, seat, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:admit, scope, session, member, channel, seat, now})
  end

  def lookup(scope, token, session, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:lookup, scope, token, session, now})
  end

  def renew(scope, token, session, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:renew, scope, token, session, now})
  end

  def revoke(scope, token, session) do
    GenServer.call(__MODULE__, {:revoke, scope, token, session})
  end

  def revoke_session(scope, session) do
    GenServer.call(__MODULE__, {:revoke_session, scope, session})
  end

  def revoke_scope(scope) do
    GenServer.call(__MODULE__, {:revoke_scope, scope})
  end

  @impl true
  def init(state), do: {:ok, state}

  @impl true
  def handle_call({:admit, scope, session, member, channel, seat, now}, _from, state)
      when is_tuple(scope) and is_binary(session) and is_binary(member) and is_binary(channel) and
             seat in ["listen", "publish"] and is_integer(now) do
    state = active(state, now)
    token = Base.url_encode64(:crypto.strong_rand_bytes(@token_bytes), padding: false)
    lease = lease(scope, session, member, channel, seat, now)
    {:reply, {:ok, Map.put(lease, :token, token)}, Map.put(state, token, lease)}
  end

  def handle_call({:lookup, scope, token, session, now}, _from, state) do
    state = active(state, now)

    case Map.get(state, token) do
      %{scope: ^scope, session: ^session} = lease ->
        {:reply, {:ok, lease}, state}

      _ ->
        {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:renew, scope, token, session, now}, _from, state) do
    state = active(state, now)

    case Map.get(state, token) do
      %{scope: ^scope, session: ^session} = old ->
        lease = %{old | expires_at: now + @ttl_ms}
        {:reply, {:ok, Map.put(lease, :token, token)}, Map.put(state, token, lease)}

      _ ->
        {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:revoke, scope, token, session}, _from, state) do
    case Map.get(state, token) do
      %{scope: ^scope, session: ^session} -> {:reply, :ok, Map.delete(state, token)}
      nil -> {:reply, :ok, state}
      _ -> {:reply, {:error, :unauthorized}, state}
    end
  end

  def handle_call({:revoke_session, scope, session}, _from, state) do
    state = Map.reject(state, fn {_token, lease} -> lease.scope == scope and lease.session == session end)
    {:reply, :ok, state}
  end

  def handle_call({:revoke_scope, scope}, _from, state) do
    state = Map.reject(state, fn {_token, lease} -> lease.scope == scope end)
    {:reply, :ok, state}
  end

  defp lease(scope, session, member, channel, seat, now) do
    %{
      scope: scope,
      session: session,
      member: member,
      channel: channel,
      seat: seat,
      issued_at: now,
      expires_at: now + @ttl_ms
    }
  end

  defp active(state, now), do: Map.reject(state, fn {_token, lease} -> lease.expires_at <= now end)
end
