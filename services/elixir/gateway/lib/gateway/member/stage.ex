defmodule Intercord.Gateway.Member.Stage do
  @moduledoc """
  Raising a hand, inviting and speaking in a stage, on Discord's voice state routes.
  docs/voice-chat.md has the form and the rules.

  The worker checks the right for each request, and `VoiceLeases.floor/4` whether the
  members are in the stage. None of it is stored, and no permission of a role changes, so
  nobody else's seat is reviewed. Whoever goes back to the audience has lost the seat that
  speaks, and the answer waits until the SFU has confirmed it.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore, VoiceCalls, VoiceLeases, VoiceReview}
  alias Intercord.Gateway.Member.Fields
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, body: 2]
  import MemberProof, only: [snowflake?: 1]

  @max_body 1024
  @max_revision Fields.max_revision()
  # How long a moderator waits for the end of the audio.
  @settle 2_000
  # A change of rights while the worker answers makes the answer worthless.
  @attempts 3

  @doc "Whether this module has the route, below `/api/v10/`."
  def path?(path), do: match?({_, _}, route(path))

  defp route(path) do
    case String.split(path, "/") do
      ["guilds", guild, "voice-states", user] -> {guild, user}
      _ -> nil
    end
  end

  @impl true
  def dispatch(conn, config, "PATCH", {:discord, path}) do
    with {guild, user} <- route(path),
         true <- snowflake?(guild) and (user == "@me" or snowflake?(user)) and Map.get(config, :voice_enabled) == true,
         {:ok, session} <- bearer(conn),
         true <- conn.query_string == "" || {:error, 400},
         {:ok, %{"channel_id" => channel} = fields} <- body(conn, @max_body),
         true <- snowflake?(channel) || {:error, 400},
         {:ok, wish} <- wish(user, Map.delete(fields, "channel_id")),
         :ok <- if(VoiceCalls.spend(:step, session) == :ok, do: :ok, else: {:error, 429}) do
      scope = {config.origin, config.community}
      asked = %{op: "stage_state", session: session, guild: guild, channel: channel, user: if(user != "@me", do: user)}
      wish |> act(scope, asked) |> answer()
    else
      {:ok, _} -> {:error, 400}
      {:error, _} = error -> error
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  # Discord's routes check their query themselves, after the sign-in.
  @impl true
  def query?(_, _), do: false

  # No stored right changes. A seat that ends here has ended before the answer.
  @impl true
  def changes, do: [{"PATCH", {:discord, "guilds/:id/voice-states/:id"}, :keeps_voice}]

  # Discord takes any time that has not passed. Here it only says that there is a hand,
  # because the order is that in which the host hears of them.
  defp wish("@me", %{"request_to_speak_timestamp" => time} = fields) when is_binary(time) and map_size(fields) == 1,
    do: if(byte_size(time) <= 40 and match?({:ok, _, _}, DateTime.from_iso8601(time)), do: {:ok, :raise}, else: {:error, 400})

  defp wish("@me", %{"request_to_speak_timestamp" => nil} = fields) when map_size(fields) == 1, do: {:ok, :lower}

  defp wish(user, %{"suppress" => suppress} = fields) when is_boolean(suppress) do
    case {user, Map.delete(fields, "suppress")} do
      {"@me", rest} when rest in [%{}, %{"request_to_speak_timestamp" => nil}] -> {:ok, if(suppress, do: :back, else: :speak)}
      {_, rest} when user != "@me" and rest == %{} -> {:ok, if(suppress, do: :send_back, else: :invite)}
      _ -> {:error, 400}
    end
  end

  defp wish(_, _), do: {:error, 400}

  defp act(:raise, scope, asked), do: step(scope, asked, "ask", fn _ -> :raise end)
  # Nobody needs a right to stop.
  defp act(wish, scope, asked) when wish in [:lower, :back], do: step(scope, asked, "listen", fn _ -> wish end)
  defp act(wish, scope, asked) when wish in [:invite, :send_back], do: step(scope, asked, "moderate", &{wish, &1})

  # An invitation counts before one's own right, so that it does not stay open.
  defp act(:speak, scope, asked) do
    with {:ok, %{channel: channel, who: who}} <- ask(asked, "listen") do
      case VoiceLeases.invited_by(scope, channel, asked.session, who) do
        %{member: _, generation: _} = by -> accept(scope, asked.session, channel, who, by)
        nil -> step(scope, asked, "moderate", fn _ -> :moderate end)
        _ -> {:error, 503}
      end
    end
  end

  defp step(scope, asked, seat, step, attempts \\ @attempts) do
    reserved(scope, asked.session, attempts, fn ->
      with {:ok, %{channel: channel, who: who, target: target}} <- ask(asked, seat), do: {:ok, channel, who, step.(target)}
    end)
  end

  # Whoever invited may have lost the right since. Then nobody speaks by it.
  defp accept(scope, session, channel, who, by) do
    seats = [Map.merge(by, %{channel: channel, seat: "moderate"}), Map.merge(who, %{channel: channel, seat: "speak"})]

    reserved(scope, session, @attempts, fn ->
      case MemberStore.request(%{op: "voice_review", seats: seats}) do
        {:ok, %{"allowed" => [true, true]} = reply} when map_size(reply) == 1 -> {:ok, channel, who, {:accept, by}}
        {:ok, %{"allowed" => [moderates, speaks]}} when is_boolean(moderates) and is_boolean(speaks) -> {:ok, channel, who, {:decline, by}}
        {:error, _} = error -> error
        _ -> {:error, 503}
      end
    end)
    |> case do
      {:declined, _} -> {:error, 403}
      result -> result
    end
  end

  # The reservation is made before the question, as for a seat.
  defp reserved(scope, session, attempts, question) do
    with {:ok, reservation} <- VoiceLeases.reserve(scope, session) do
      case question.() do
        {:ok, channel, who, {:decline, _}} -> {:declined, VoiceLeases.floor(reservation, channel, who, :back)}
        {:ok, channel, who, step} -> reservation |> VoiceLeases.floor(channel, who, step) |> again(scope, session, attempts, question)
        error -> VoiceLeases.release(reservation) && error
      end
    end
  end

  defp again({:error, :revoked}, scope, session, attempts, question) when attempts > 1,
    do: reserved(scope, session, attempts - 1, question)

  defp again(result, _, _, _, _), do: result

  defp ask(%{user: user} = asked, seat) do
    with {:ok, %{"member" => member, "generation" => generation, "channel" => channel, "target" => target} = reply}
         when map_size(reply) == 4 and is_binary(channel) <- MemberStore.request(Map.put(asked, :seat, seat)),
         {:ok, who} <- person(member, generation),
         {:ok, target} <- target(user, target) do
      {:ok, %{channel: channel, who: who, target: target}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp target(nil, nil), do: {:ok, nil}
  defp target(user, %{"member" => member, "generation" => generation} = target) when is_binary(user) and map_size(target) == 2, do: person(member, generation)
  defp target(_, _), do: :error

  defp person(member, generation) when is_integer(generation) and generation in 1..@max_revision,
    do: if(MemberProof.member?(member), do: {:ok, %{member: member, generation: generation}}, else: :error)

  defp person(_, _), do: :error

  defp answer({:ok, false}), do: {:ok, :empty}

  # The seat has ended here. Only the SFU may be late, and then nobody may say yet that
  # the member is not heard any more.
  defp answer({:ok, true}) do
    if VoiceReview.closed?(System.monotonic_time(:millisecond) + @settle),
      do: {:ok, :empty},
      else: {:ok, %{voice: "closing"}}
  end

  defp answer({:error, :no_seat}), do: {:error, {:discord, 404, "Unknown Voice State", 10065}}
  defp answer({:error, :not_invited}), do: {:error, 403}
  defp answer({:error, :full}), do: {:error, {:discord, 409, "No more people can speak in this stage.", 0}}
  defp answer({:error, :busy}), do: {:error, 429}
  # The guild, or the other member. A stage that somebody does not see is a refusal.
  defp answer({:error, 404}), do: {:error, {:discord, 404, "Unknown Voice State", 10065}}
  defp answer({:error, 422}), do: {:error, 400}
  defp answer({:error, reason}) when reason in [:revoked, :unavailable], do: {:error, 503}
  defp answer({:error, _} = error), do: error
end
