defmodule Intercord.Gateway.Member.Onboarding do
  @moduledoc """
  Discord's onboarding: the questions for new members on Discord's v10 route, and
  beside it the member's own answers. docs/onboarding.md has the form of both.

  The worker decides who may change the questions, and leaves out every channel
  that the member does not see. An answer changes only what their channel list
  shows, so nobody else hears of it.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberProof, MemberStore}
  alias Intercord.Gateway.Member.{CommunityText, Fields, Mentions}
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, body: 2]
  import MemberProof, only: [snowflake?: 1]

  # nginx has the same limits. A little more than the largest valid body.
  @max_questions 192 * 1024
  @max_answers 16 * 1024
  @max_channels 200
  @max_prompts 3
  @max_options 10
  @max_revision Fields.max_revision()
  @flags ~w(single_select required in_onboarding)
  @lists ~w(onboarding_responses added_channel_ids removed_channel_ids)

  @doc "Whether this module has the route, below `/api/v10/`."
  def path?(path), do: match?({_, _}, route(path))

  defp route(path) do
    case String.split(path, "/") do
      ["guilds", guild, "onboarding"] -> {:questions, guild}
      ["guilds", guild, "onboarding-responses"] -> {:answers, guild}
      _ -> nil
    end
  end

  @impl true
  def dispatch(conn, config, method, {:discord, path}) do
    case {method, route(path)} do
      {"GET", {:questions, guild}} -> ask(conn, guild, "onboarding", "onboarding", &questions?/2)
      {"GET", {:answers, guild}} -> ask(conn, guild, "onboarding_mine", "responses", &answers?/2)
      {"PUT", {:questions, guild}} -> save(conn, config, guild)
      {"PUT", {:answers, guild}} -> answer(conn, guild)
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  # Discord's routes check their query themselves, after the sign-in.
  @impl true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"PUT", {:discord, "guilds/:id/onboarding"}, :keeps_voice},
      {"PUT", {:discord, "guilds/:id/onboarding-responses"}, :keeps_voice}
    ]
  end

  defp access(conn, guild) do
    with true <- snowflake?(guild) || {:error, 404},
         {:ok, session} <- bearer(conn),
         true <- conn.query_string == "" || {:error, 400},
         :ok <- Mentions.available(MemberStore.onboarding?(), true),
         do: {:ok, session}
  end

  defp ask(conn, guild, op, field, valid?) do
    with {:ok, session} <- access(conn, guild),
         do: send_command(%{op: op, session: session, guild: guild}, field, valid?)
  end

  defp send_command(%{guild: guild} = command, field, valid?) do
    case MemberStore.request(command) do
      {:ok, %{^field => value} = reply} ->
        if map_size(reply) == 1 and valid?.(value, guild), do: {:ok, value}, else: {:error, 503}

      {:error, 404} ->
        {:error, :unknown_guild}

      {:error, 409} ->
        {:error, {:discord, 409, "Onboarding has changed. Read it again.", 0}}

      {:error, 422} ->
        {:error, 400}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  # Discord's `PUT` has no number for a repeat. What is the same changes nothing,
  # and every question that is the same keeps its ID.
  defp save(conn, config, guild) do
    with {:ok, session} <- access(conn, guild),
         {:ok, fields} <- fields(conn, @max_questions),
         {:ok, command} <- change(fields) do
      id = "gw-" <> Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
      command = Map.merge(command, %{op: "onboarding_set", session: session, guild: guild, request_id: id})

      case MemberStore.request(command) do
        {:ok, %{"onboarding" => value, "changed" => changed, "retry" => retry} = reply}
        when map_size(reply) == 3 and is_boolean(changed) and is_boolean(retry) ->
          if changed or retry, do: notice(config)
          if questions?(value, guild), do: {:ok, value}, else: {:error, 503}

        {:error, :below_requirements} ->
          {:error, below(fields)}

        {:error, 403} ->
          {:error, {:discord, 403, "Missing Permissions", 50013}}

        {:error, 404} ->
          {:error, :unknown_guild}

        {:error, 409} ->
          {:error, {:discord, 409, "Onboarding has changed. Read it again.", 0}}

        {:error, 422} ->
          {:error, 400}

        {:error, reason} = error when reason != 503 ->
          error

        _ ->
          notice(config)
          {:error, 503}
      end
    end
  end

  # Everybody reads the questions again, and the notice says nothing about them.
  defp notice(config), do: LiveFeed.publish_catalog(config.origin, config.community)

  # Discord's own codes.
  defp below(%{"enabled" => true}),
    do: {:discord, 400, "Cannot enable onboarding, requirements are not met", 350_000}

  defp below(_), do: {:discord, 400, "Cannot update onboarding while below requirements", 350_001}

  defp answer(conn, guild) do
    with {:ok, session} <- access(conn, guild),
         {:ok, fields} <- fields(conn, @max_answers),
         true <- wishes?(fields) || {:error, 400} do
      command = Map.merge(fields, %{op: "onboarding_answer", session: session, guild: guild})
      send_command(command, "responses", &answers?/2)
    end
  end

  # Discord answers 400 to whatever is wrong with a body.
  defp fields(conn, limit) do
    case body(conn, limit) do
      {:error, 413} -> {:error, {:discord, 413, "Request entity too large", 40005}}
      {:error, code} when code in [415, 422] -> {:error, 400}
      result -> result
    end
  end

  # Every field may be left out, and everything else is refused.
  defp change(fields) do
    valid =
      Enum.all?(fields, fn
        {"enabled", value} -> is_boolean(value)
        {"mode", value} -> value === 0
        {"intercord_revision", value} -> revision?(value)
        {"default_channel_ids", value} -> ids?(value, @max_channels)
        {"prompts", value} -> new_prompts?(value)
        _ -> false
      end)

    case Map.pop(fields, "intercord_revision") do
      _ when not valid -> {:error, 400}
      {nil, fields} -> {:ok, fields}
      {revision, fields} -> {:ok, Map.put(fields, "revision", revision)}
    end
  end

  defp new_prompts?(prompts) do
    is_list(prompts) and length(prompts) <= @max_prompts and
      Enum.all?(prompts, fn
        %{"title" => _, "type" => _, "options" => options} = prompt ->
          map_size(Map.drop(prompt, ["id", "title", "type", "options" | @flags])) == 0 and
            new_id?(prompt) and question?(prompt) and
            is_list(options) and length(options) in 1..@max_options and Enum.all?(options, &new_option?/1)

        _ ->
          false
      end)
  end

  @option ~w(id title description channel_ids role_ids emoji_id emoji_name emoji_animated)

  defp new_option?(%{"title" => title, "channel_ids" => channels} = option) do
    map_size(Map.drop(option, @option)) == 0 and new_id?(option) and
      CommunityText.displayable?(title, 50) and
      (option["description"] in [nil, ""] or CommunityText.displayable?(option["description"], 100)) and
      channels != [] and ids?(channels, @max_channels) and Map.get(option, "role_ids", []) == [] and
      (is_nil(option["emoji_id"]) or snowflake?(option["emoji_id"])) and
      (is_nil(option["emoji_name"]) or emoji_name?(option["emoji_name"])) and
      option["emoji_animated"] in [nil, false, true]
  end

  defp new_option?(_), do: false

  # A client makes one up for what is new, and the host replaces it.
  defp new_id?(%{"id" => id}), do: is_binary(id) and id =~ ~r/\A[0-9]{1,20}\z/
  defp new_id?(_), do: true

  defp question?(prompt) do
    CommunityText.displayable?(prompt["title"], 100) and prompt["type"] in [0, 1] and
      Enum.all?(@flags, &is_boolean(prompt[&1]))
  end

  defp wishes?(fields) do
    map_size(fields) == 6 and Enum.all?(@lists, &ids?(fields[&1], @max_channels)) and
      is_boolean(fields["show_all_channels"]) and
      revision?(fields["revision"]) and revision?(fields["onboarding_revision"])
  end

  # From here on: what the worker answers.
  defp questions?(
         %{
           "guild_id" => guild,
           "mode" => 0,
           "enabled" => enabled,
           "intercord_revision" => revision,
           "prompts" => prompts,
           "default_channel_ids" => defaults
         } = value,
         guild
       ) do
    # Only whoever may change the questions gets this one.
    rest = Map.drop(value, ~w(guild_id mode enabled intercord_revision prompts default_channel_ids))

    is_boolean(enabled) and revision?(revision) and ids?(defaults, @max_channels) and
      (rest == %{} or match?(%{"below_requirements" => below} when map_size(rest) == 1 and is_boolean(below), rest)) and
      is_list(prompts) and length(prompts) <= @max_prompts and Enum.all?(prompts, &prompt?/1) and
      prompts |> Enum.flat_map(&[&1["id"] | Enum.map(&1["options"], fn one -> one["id"] end)]) |> unique?()
  end

  defp questions?(_, _), do: false

  defp prompt?(%{"id" => id, "options" => options} = prompt) do
    map_size(prompt) == 7 and snowflake?(id) and question?(prompt) and
      is_list(options) and length(options) in 1..@max_options and Enum.all?(options, &option?/1)
  end

  defp prompt?(_), do: false

  defp option?(%{"emoji" => %{"id" => id, "name" => name, "animated" => animated} = emoji} = option) do
    map_size(emoji) == 3 and (is_nil(id) or snowflake?(id)) and emoji_name?(name) and
      is_boolean(animated) and option?(Map.delete(option, "emoji"))
  end

  defp option?(%{"id" => id, "title" => title, "description" => text, "channel_ids" => channels, "role_ids" => []} = option) do
    map_size(option) == 5 and snowflake?(id) and CommunityText.displayable?(title, 50) and
      (is_nil(text) or CommunityText.displayable?(text, 100)) and ids?(channels, @max_channels)
  end

  defp option?(_), do: false

  defp answers?(
         %{"guild_id" => guild, "intercord_id" => member, "enabled" => enabled, "pending" => pending, "channel_ids" => shown} =
           value,
         guild
       ) do
    map_size(value) == 11 and MemberProof.member?(member) and is_boolean(enabled) and is_boolean(pending) and
      wishes?(Map.drop(value, ~w(guild_id intercord_id enabled pending channel_ids))) and
      (is_nil(shown) or (enabled and ids?(shown, @max_channels)))
  end

  defp answers?(_, _), do: false

  defp ids?(ids, most),
    do: is_list(ids) and length(ids) <= most and Enum.all?(ids, &snowflake?/1) and unique?(ids)

  defp unique?(list), do: MapSet.size(MapSet.new(list)) == length(list)
  defp revision?(value), do: is_integer(value) and value in 0..@max_revision

  # A Unicode emoji, or the name of one of the community's.
  defp emoji_name?(name), do: is_binary(name) and byte_size(name) in 1..64 and String.valid?(name)
end
