defmodule Intercord.Gateway.VoiceAdmission do
  @moduledoc "Asks the worker whether a member may have a seat in a voice channel now."

  alias Intercord.Gateway.{MemberProof, MemberStore}
  alias Intercord.Gateway.Member.Fields

  @max_revision Fields.max_revision()

  @doc """
  One worker transaction decides sign-in, generation, timeout, channel kind and
  permission. `session` is the digest of a bearer or the ID of a sign-in. Returns what
  `VoiceLeases.admit/3` takes, or the error of `MemberStore.request/2`. An answer about
  any other seat counts as none.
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
end
