defmodule Intercord.Gateway.MembershipAdmission do
  @moduledoc """
  Experimental, unregistered authority for an offline membership fixture.

  A trusted operator pins each {HTTPS origin, community ID} to :direct or
  :invite_only at startup. Only the operator creates invites. On every member
  call a trusted adapter must first verify identity and eligibility for that
  scope. The subject is already the stable host-local member ID, never a client
  claim, display name or provider ID. This module does not verify identities.

  Recover before an explicit join. Reuse that inactive revision and the same
  method for a lost reply; an exact retry returns the active result even after
  invite exhaustion or expiry. Never refresh the revision to retry a failed
  operation: leave requires a new decision to join. Revisions are local
  concurrency markers, not credentials. Restart forgets all state.

  HostSessions sends only session digests to this process. Issuance and every
  use check the exact active membership revision. Leaving by verified identity
  or by a live session ends that membership and its sessions in one transition.
  Admission and recovery never issue a session.
  """

  use GenServer

  @max_uses 1000
  @max_invite_seconds 86_400
  @max_session_seconds 3600
  @cleanup_ms 60_000
  @denied {:error, :denied}
  @unauthorized {:error, :unauthorized}

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts)

  @doc "Create an operator invite for 1..1000 admissions and 1..86400 seconds."
  def create_invite(store, scope, uses, ttl_seconds)
      when uses in 1..@max_uses and ttl_seconds in 1..@max_invite_seconds do
    # Keep the raw invite out of server state, requests, replies and traces.
    token = Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
    digest = :crypto.hash(:sha256, token)

    with :ok <- GenServer.call(store, {:invite, scope, digest, uses, ttl_seconds}) do
      {:ok, token}
    end
  end

  def create_invite(_, _, _, _), do: @denied

  @doc "Read {:ok, member_id, revision} or {:inactive, revision} without joining."
  def recover(store, scope, verified_subject) do
    GenServer.call(store, {{scope, verified_subject}, :recover})
  end

  @doc "Join explicitly by :direct or {:invite, token}. An invite never falls back to direct."
  def admit(store, scope, verified_subject, revision, :direct) do
    GenServer.call(store, {{scope, verified_subject}, {:admit, revision, :direct}})
  end

  def admit(store, scope, verified_subject, revision, {:invite, token})
      when is_binary(token) and byte_size(token) == 43 do
    method = {:invite, :crypto.hash(:sha256, token)}
    GenServer.call(store, {{scope, verified_subject}, {:admit, revision, method}})
  end

  def admit(_, _, _, _, _), do: @denied

  @doc "End only this active membership. A delayed leave cannot end a subsequent join."
  def leave(store, scope, verified_subject, revision) do
    GenServer.call(store, {{scope, verified_subject}, {:leave, revision}})
  end

  @impl true
  def init(opts) do
    policies = Keyword.get(opts, :policies)
    clock = Keyword.get(opts, :clock, fn -> System.monotonic_time(:millisecond) end)

    if is_map(policies) and map_size(policies) > 0 and Enum.all?(policies, &valid_policy?/1) and
         is_function(clock, 0) do
      Process.send_after(self(), :cleanup, @cleanup_ms)

      state = %{
        policies: policies,
        clock: clock,
        initial: make_ref(),
        members: %{},
        invites: %{},
        sessions: %{}
      }

      {:ok, state}
    else
      {:stop, :invalid_config}
    end
  end

  @impl true
  def handle_call({:invite, scope, digest, uses, ttl}, _from, state) do
    if Map.has_key?(state.policies, scope) do
      invite = %{scope: scope, remaining: uses, expires_at: state.clock.() + ttl * 1000}
      {:reply, :ok, put_in(state.invites[digest], invite)}
    else
      {:reply, @denied, state}
    end
  end

  def handle_call({:session, action, scope, digest}, _from, state) do
    now = state.clock.()

    with %{key: {^scope, id} = key, revision: revision, expires_at: deadline}
         when now < deadline <- state.sessions[digest],
         {^revision, {_, _}} = row <- state.members[key] do
      case action do
        :authenticate -> {:reply, {:ok, id}, state}
        :revoke -> {:reply, :ok, %{state | sessions: Map.delete(state.sessions, digest)}}
        :leave -> transition({:leave, revision}, key, row, state)
      end
    else
      _ -> {:reply, @unauthorized, state}
    end
  end

  def handle_call({{scope, id} = key, command}, _from, state) do
    if Map.has_key?(state.policies, scope) and valid_id?(id) and id != "guest" do
      row = Map.get(state.members, key, {state.initial, :inactive})
      transition(command, key, row, state)
    else
      {:reply, @denied, state}
    end
  end

  @impl true
  def handle_info(:cleanup, state) do
    now = state.clock.()
    expired? = fn {_, entry} -> entry.expires_at <= now end
    invites = Map.reject(state.invites, expired?)
    sessions = Map.reject(state.sessions, expired?)
    Process.send_after(self(), :cleanup, @cleanup_ms)
    {:noreply, %{state | invites: invites, sessions: sessions}}
  end

  # A row pairs its current revision with :inactive or the last accepted request.
  defp transition(:recover, _, {revision, :inactive}, state) do
    {:reply, {:inactive, revision}, state}
  end

  defp transition(:recover, {_, id}, {revision, _}, state) do
    {:reply, {:ok, id, revision}, state}
  end

  defp transition({:issue, revision, digest, ttl, deadline}, key, {revision, {_, _}}, state)
       when ttl in 1..@max_session_seconds do
    now = state.clock.()

    # A verified proof can expire while its issue command waits in the mailbox.
    if deadline == :trusted or (is_integer(deadline) and now < deadline) do
      session = %{key: key, revision: revision, expires_at: now + ttl * 1000}
      {:reply, {:ok, {now, session.expires_at}}, put_in(state.sessions[digest], session)}
    else
      {:reply, @denied, state}
    end
  end

  defp transition({:leave, revision}, key, {revision, {_, _}}, state) do
    members = Map.put(state.members, key, {make_ref(), :inactive})
    sessions = Map.reject(state.sessions, fn {_, session} -> session.key == key end)
    {:reply, :ok, %{state | members: members, sessions: sessions}}
  end

  # Only an identical admission against the same still-active row is a retry.
  defp transition({:admit, previous, method}, {_, id}, {revision, {previous, method}}, state) do
    {:reply, {:ok, id, revision}, state}
  end

  defp transition({:admit, previous, method}, {scope, id} = key, {previous, :inactive}, state) do
    case authorize(state, scope, method) do
      {:ok, updated} ->
        revision = make_ref()
        row = {revision, {previous, method}}
        {:reply, {:ok, id, revision}, put_in(updated.members[key], row)}

      :denied ->
        {:reply, @denied, state}
    end
  end

  defp transition(_, _, _, state), do: {:reply, @denied, state}

  defp authorize(state, scope, :direct) do
    if state.policies[scope] == :direct, do: {:ok, state}, else: :denied
  end

  defp authorize(state, scope, {:invite, digest}) do
    now = state.clock.()

    case state.invites[digest] do
      %{scope: ^scope, expires_at: deadline, remaining: uses} when now < deadline ->
        if uses == 1 do
          {:ok, %{state | invites: Map.delete(state.invites, digest)}}
        else
          {:ok, put_in(state.invites[digest].remaining, uses - 1)}
        end

      _ ->
        :denied
    end
  end

  defp valid_policy?({scope, policy}),
    do: policy in [:direct, :invite_only] and valid_scope?(scope)

  # Shape only. Neither a configured operator policy nor evidence of consent.
  @doc false
  def valid_scope?({"https://" <> host, community}) when byte_size(host) <= 253 do
    label = ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/

    valid_id?(community) and Regex.match?(~r/\.[a-z][a-z0-9-]*\z/, host) and
      Enum.all?(String.split(host, "."), &Regex.match?(label, &1))
  end

  def valid_scope?(_), do: false

  defp valid_id?(id) do
    is_binary(id) and byte_size(id) in 1..128 and Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, id)
  end
end
