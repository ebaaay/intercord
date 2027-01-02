defmodule Intercord.Gateway.VoiceAdmission do
  @moduledoc "Asks the worker whether a member may have a seat in a voice or stage channel now."

  alias Intercord.Gateway.{MemberProof, MemberStore}
  alias Intercord.Gateway.Member.Fields

  @max_revision Fields.max_revision()

  @doc """
  One worker transaction decides sign-in, generation, timeout, channel kind and
  permission. `session` is the digest of a bearer or the ID of a sign-in. Returns what
  `VoiceLeases.admit/3` takes, or the error of `MemberStore.request/2`. An answer about
  any other seat counts as none.

  A stage has no seat `publish`. Whoever speaks there asks for `speak` or `moderate`, which
  the answer has as the `right` of a seat that publishes.
  """
  def authorize(session, channel, seat) do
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
        when is_integer(generation) and generation in 1..@max_revision and is_integer(expires) and
               (map_size(response) == 5 or (map_size(response) == 6 and :erlang.map_get("stage", response) === true)) ->
          remaining = expires - System.system_time(:millisecond)

          with true <- MemberProof.member?(member) and remaining in 1..900_000,
               {:ok, kind} <- kind(seat, is_map_key(response, "stage")) do
            {:ok, Map.merge(kind, %{member: member, generation: generation, channel: channel, session_expires: expires})}
          else
            _ -> {:error, 503}
          end

        _ ->
          {:error, 503}
      end
    end
  end

  # A seat of one kind of channel in the other is no answer.
  defp kind(seat, false) when seat in ["listen", "publish", "send", "watch"], do: {:ok, %{seat: seat}}
  defp kind("listen", true), do: {:ok, %{seat: "listen", stage: true}}
  defp kind(right, true) when right in ["speak", "moderate"], do: {:ok, %{seat: "publish", right: right, stage: true}}
  defp kind(_, _), do: :error
end
