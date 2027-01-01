defmodule Intercord.Gateway.Member.Voice do
  @moduledoc "Voice seat admission, grants, renewal and leaving."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberProof, MemberStore, VoiceGrant, VoiceLeases}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_revision Fields.max_revision()

  @impl true
  def dispatch(conn, config, "POST", {:community, "/voice/admit"}) do
    scope = {config.origin, config.community}

    # Reserve before asking. A kick, timeout or logout that finishes while the
    # worker's answer is on its way removes the reservation.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"channel_id" => channel, "seat" => seat} = fields} when map_size(fields) == 2 <- body(conn),
         true <- valid_voice_id?(channel) and seat in ["listen", "publish"],
         {:ok, reservation} <- VoiceLeases.reserve(scope, session),
         {:ok, lease} <- admit_voice(reservation, authorize_voice(session, channel, seat)) do
      {:ok, voice_lease_response(lease)}
    else
      {:error, reason} when reason in [:revoked, :replaced, :full] -> {:error, 409}
      {:error, :busy} -> {:error, 429}
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  def dispatch(conn, config, "POST", {:community, "/voice/grant"}) do
    scope = {config.origin, config.community}

    # `now` is read before the lookup, so a grant is never dated after the
    # moment its lease was known to be live.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"lease" => token} = fields} when map_size(fields) == 1 <- body(conn),
         now = System.system_time(:millisecond),
         {:ok, lease} <- VoiceLeases.lookup(scope, token, session, now),
         {:ok, grant} <- VoiceGrant.issue(config, lease, now) do
      {:ok, grant}
    else
      {:error, :expired} -> {:error, 403}
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  def dispatch(conn, config, "POST", {:community, "/voice/renew"}) do
    scope = {config.origin, config.community}

    with {:ok, session} <- bearer(conn),
         {:ok, %{"lease" => token} = fields} when map_size(fields) == 1 <- body(conn) do
      renew_voice_lease(scope, session, token)
    else
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  def dispatch(conn, config, "DELETE", {:community, "/voice/lease"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"lease" => token} = fields} when map_size(fields) == 1 <- body(conn),
         :ok <- VoiceLeases.revoke({config.origin, config.community}, token, session) do
      {:ok, :empty}
    else
      {:error, :unauthorized} -> {:error, 403}
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, "/voice/admit"}, :keeps_voice},
      {"POST", {:community, "/voice/grant"}, :keeps_voice},
      {"POST", {:community, "/voice/renew"}, :keeps_voice},
      {"DELETE", {:community, "/voice/lease"}, :keeps_voice}
    ]
  end

  defp valid_voice_id?(value) when is_binary(value),
    do: Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, value)

  defp valid_voice_id?(_), do: false

  defp admit_voice(reservation, {:ok, admitted}), do: VoiceLeases.admit(reservation, admitted)

  defp admit_voice(reservation, refused) do
    VoiceLeases.release(reservation)
    refused
  end

  # One worker transaction decides generation, timeout, channel kind and
  # permission. The reply must be for the seat that was asked about.
  defp authorize_voice(session, channel, seat) do
    with {:ok, response} <-
           MemberStore.request(%{op: "voice_admit", session: session, channel: channel, seat: seat}) do
      case response do
        %{
          "member" => member,
          "generation" => generation,
          "channel" => ^channel,
          "seat" => ^seat,
          "expires" => expires
        }
        when map_size(response) == 5 and is_integer(generation) and
               generation in 1..@max_revision and is_integer(expires) ->
          remaining = expires - System.system_time(:millisecond)

          if MemberProof.member?(member) and remaining in 1..900_000,
            do:
              {:ok,
               %{
                 member: member,
                 generation: generation,
                 channel: channel,
                 seat: seat,
                 session_expires: expires
               }},
            else: {:error, 503}

        _ ->
          {:error, 503}
      end
    end
  end

  defp renew_voice_lease(scope, session, token) do
    started_at = System.system_time(:millisecond)

    with {:ok, lease} <- VoiceLeases.lookup(scope, token, session, started_at),
         {:ok, admitted} <- renew_authorization(scope, token, session, lease),
         true <- admitted.member == lease.member and admitted.generation == lease.generation,
         {:ok, renewed} <-
           VoiceLeases.renew(scope, token, session, admitted.session_expires, started_at, lease.stamp) do
      {:ok, voice_lease_response(renewed)}
    else
      {:error, :expired} -> {:error, 403}
      {:error, :changed} -> {:error, 409}
      {:error, _} = error -> error
      _ -> deny_voice_lease(scope, token, session, 403)
    end
  end

  defp renew_authorization(scope, token, session, lease) do
    case authorize_voice(session, lease.channel, lease.seat) do
      {:ok, _} = allowed -> allowed
      {:error, code} = refused when code in [:not_sent, :not_committed] -> refused
      {:error, {:rate_limited, _, _}} = refused -> refused
      {:error, code} -> deny_voice_lease(scope, token, session, code)
    end
  end

  defp deny_voice_lease(scope, token, session, code) do
    with :ok <- VoiceLeases.revoke(scope, token, session, :denied), do: {:error, code}
  end

  defp voice_lease_response(%{token: token, channel: channel, seat: seat, expires_at: expires_at}),
    do: %{version: 1, lease: token, channel_id: channel, seat: seat, expires_at: expires_at}
end
