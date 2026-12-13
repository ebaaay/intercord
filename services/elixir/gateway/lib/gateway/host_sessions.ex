defmodule Intercord.Gateway.HostSessions do
  @moduledoc """
  Experimental, single-process host sessions. Not registered or exposed by the gateway.

  A trusted caller verifies identity and current membership and supplies the
  stable host-local member ID as the subject, never a display name or client claim.
  This store does not join communities or grant channel permissions. Leaving clears
  the member's local sessions; the membership authority must independently prevent
  reissuance until the member rejoins.

  Tokens are returned once. The store keeps only SHA-256 digests and loses every
  session on restart. Expiry is checked on every operation, independent of cleanup.
  """

  use GenServer

  @default_ttl_seconds 900
  @max_ttl_seconds 3600
  @cleanup_ms 60_000

  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts)

  @doc "Issue a token for 1 to 3600 seconds after identity and membership verification."
  def issue(store, origin, community, verified_subject, ttl_seconds \\ @default_ttl_seconds) do
    # Keep the bearer token out of GenServer requests, replies and debug traces.
    token = Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
    digest = :crypto.hash(:sha256, token)
    scope = {origin, community}

    with :ok <- GenServer.call(store, {:issue, scope, verified_subject, ttl_seconds, digest}) do
      {:ok, token}
    end
  end

  @doc "Return the authenticated subject only in this exact host and community."
  def authenticate(store, origin, community, token) do
    request(store, :authenticate, {origin, community}, token)
  end

  @doc "Invalidate just the presented session."
  def revoke(store, origin, community, token) do
    request(store, :revoke, {origin, community}, token)
  end

  @doc "Invalidate every session for this token's subject in the same host and community."
  def leave(store, origin, community, token) do
    request(store, :leave, {origin, community}, token)
  end

  # A 32-byte token is 43 characters in unpadded base64url. Pass only its
  # digest to the server; raw credentials do not belong in call diagnostics.
  defp request(store, action, scope, token) when is_binary(token) and byte_size(token) == 43 do
    GenServer.call(store, {action, scope, :crypto.hash(:sha256, token)})
  end

  defp request(_, _, _, _), do: {:error, :unauthorized}

  @impl true
  def init(opts) do
    clock = Keyword.get(opts, :clock, fn -> System.monotonic_time(:millisecond) end)
    Process.send_after(self(), :cleanup, @cleanup_ms)
    {:ok, %{clock: clock, sessions: %{}}}
  end

  @impl true
  def handle_call({:issue, {origin, community} = scope, subject, ttl, digest}, _from, state) do
    if valid_origin?(origin) and valid_id?(community) and valid_id?(subject) and
         subject != "guest" and is_integer(ttl) and ttl in 1..@max_ttl_seconds do
      session = %{scope: scope, subject: subject, expires_at: state.clock.() + ttl * 1000}
      {:reply, :ok, put_in(state.sessions[digest], session)}
    else
      {:reply, {:error, :invalid_session}, state}
    end
  end

  def handle_call({action, scope, digest}, _from, state) do
    now = state.clock.()

    case state.sessions[digest] do
      %{scope: ^scope, subject: subject, expires_at: expires_at} when now < expires_at ->
        case action do
          :authenticate ->
            {:reply, {:ok, subject}, state}

          :revoke ->
            {:reply, :ok, %{state | sessions: Map.delete(state.sessions, digest)}}

          :leave ->
            remaining =
              Map.reject(state.sessions, fn {_, session} ->
                session.scope == scope and session.subject == subject
              end)

            {:reply, :ok, %{state | sessions: remaining}}
        end

      _ ->
        {:reply, {:error, :unauthorized}, state}
    end
  end

  @impl true
  def handle_info(:cleanup, state) do
    now = state.clock.()
    remaining = Map.reject(state.sessions, fn {_, session} -> session.expires_at <= now end)
    Process.send_after(self(), :cleanup, @cleanup_ms)
    {:noreply, %{state | sessions: remaining}}
  end

  # Match the gateway's bare HTTPS origin contract in config/runtime.exs.
  defp valid_origin?("https://" <> host) when byte_size(host) <= 253 do
    label = ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/

    Regex.match?(~r/\.[a-z][a-z0-9-]*\z/, host) and
      Enum.all?(String.split(host, "."), &Regex.match?(label, &1))
  end

  defp valid_origin?(_), do: false

  defp valid_id?(id) do
    is_binary(id) and byte_size(id) in 1..128 and Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, id)
  end
end
