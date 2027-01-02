defmodule Intercord.Gateway.Member.MemberDirectory do
  @moduledoc """
  Roles, channels and members as one signed-in member may see them.

  The worker splits the directory into 66 sections: the head, the newest
  message IDs and 64 groups of members. Each has a digest. A client sends the
  digests it holds as `known` and receives the sections that differ, so an
  unchanged directory costs one short answer. `docs/member-directory.md`
  describes the format.

  A digest is a name for content, never a credential. The worker checks the
  session and every permission again for each request.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore}
  alias Intercord.Gateway.Member.{Directory, DiscordGuild, Fields, Mentions, Profile, RoleIcons}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1, strictly_increasing?: 1, valid_stored_text?: 2]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]

  @max_revision Fields.max_revision()
  @sections 66
  @digest 16
  @length @sections * @digest
  @nothing "AAAAAAAAAAAAAAAA"
  @alphabet ~c"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  @max_permissions 18_446_744_073_709_551_615
  @max_members 5_000
  @thread_rights ["canCreatePublicThreads", "canCreatePrivateThreads", "canSendInThreads", "canManageThreads"]
  @stream_rights ["canStream"]
  @flags ["roleIds=true", "threadRights=true", "streamRights=true"]
  @kinds ["category", "text", "announcement", "forum", "voice", "stage"]

  # One change makes every client ask at once, which can fill the queue of the
  # worker. A read that was never sent can safely be tried again.
  @attempts 4
  @retry_ms 250

  @impl true
  def dispatch(conn, _, "GET", {:community, "/directory"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, known, flags} <- query(conn.query_string),
         role_ids = "roleIds=true" in flags,
         rights = "threadRights=true" in flags,
         stream = "streamRights=true" in flags,
         asked = MemberStore.profiles?(),
         icons = RoleIcons.ask?(),
         banner = MemberStore.banner?(),
         command = session |> command(known, asked, role_ids) |> RoleIcons.asking(icons) |> DiscordGuild.asking(banner),
         command = if(rights, do: Map.put(command, :threadRights, true), else: command),
         command = if(stream, do: Map.put(command, :streamRights, true), else: command),
         {:ok, reply} <- read(command, @attempts),
         {:ok, rest} <- check_rights(reply, rights, ["text", "announcement"], @thread_rights),
         {:ok, rest} <- check_rights(rest, stream, ["voice"], @stream_rights),
         true <- rest |> without_banner(banner) |> without_icons(icons) |> valid?(known, role_ids) and (asked or bare?(reply)) do
      {:ok, reply}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @doc """
  The number of this member's present membership, or 404 for somebody who is in
  none. It says how often they left, so never answer a request with it.
  """
  def generation(session, <<"m_", letter, _::binary>> = member) do
    index = Enum.find_index(@alphabet, &(&1 == letter))

    with {:ok, reply} <- generations(session, nil),
         {:ok, members} <- group(session, reply, index) do
      case Enum.find(members, &(&1["id"] == member)) do
        nil -> {:error, 404}
        %{"generation" => generation} -> {:ok, generation}
        _ -> {:error, 503}
      end
    end
  end

  defp generations(session, known) do
    with {:ok, reply} <- read(Map.put(command(session, known, false, false), :generations, true), @attempts),
         do: if(valid?(reply, known, false), do: {:ok, reply}, else: {:error, 503})
  end

  # A large directory comes in parts. If this group is missing, ask for it alone.
  defp group(session, %{"digests" => digests} = reply, index) do
    at = (index + 2) * @digest

    case {listed(reply, index), section(digests, index + 2)} do
      {nil, @nothing} ->
        {:ok, []}

      {nil, _} ->
        <<before::binary-size(^at), _::binary-size(@digest), rest::binary>> = digests

        with {:ok, reply} <- generations(session, before <> @nothing <> rest),
             do: if(members = listed(reply, index), do: {:ok, members}, else: {:error, 503})

      {members, _} ->
        {:ok, members}
    end
  end

  defp listed(reply, index),
    do: Enum.find_value(reply["buckets"] || [], &(&1["index"] == index && &1["members"]))

  @impl true
  def query?("GET", {:community, "/directory"}), do: true
  def query?(_, _), do: false

  @impl true
  def changes, do: []

  # At most one `known` and one of each flag, in any order.
  defp query(""), do: {:ok, nil, []}

  defp query(query) when byte_size(query) <= @length + 55 do
    {flags, known} = query |> String.split("&") |> Enum.split_with(&(&1 in @flags))

    with true <- Enum.uniq(flags) == flags,
         [known] <- if(known == [], do: [nil], else: known),
         {:ok, known} <- known(known) do
      {:ok, known, flags}
    else
      _ -> {:error, 400}
    end
  end

  defp query(_), do: {:error, 400}

  defp known(nil), do: {:ok, nil}
  defp known("known=" <> known), do: if(digests?(known), do: {:ok, known}, else: {:error, 400})
  defp known(_), do: {:error, 400}

  # The answer without the rights that were asked for, which every channel of these
  # kinds has. Left in, `valid?` refuses them like any field that it does not know.
  defp check_rights(%{"head" => %{"channels" => [_ | _] = channels} = head} = reply, true, kinds, rights) do
    concerned? = &(is_map(&1) and &1["type"] in kinds)

    if channels |> Enum.filter(concerned?) |> Enum.all?(fn channel -> Enum.all?(rights, &is_boolean(channel[&1])) end) do
      bare = Enum.map(channels, &if(concerned?.(&1), do: Map.drop(&1, rights), else: &1))
      {:ok, %{reply | "head" => %{head | "channels" => bare}}}
    else
      {:error, 503}
    end
  end

  defp check_rights(reply, _, _, _), do: {:ok, reply}

  # Older workers refuse these fields.
  defp command(session, known, profiles, role_ids) do
    command = %{op: "directory", session: session}
    command = if known, do: Map.put(command, :known, known), else: command
    command = if profiles, do: Map.put(command, :profiles, true), else: command
    if role_ids, do: Map.put(command, :roleIds, true), else: command
  end

  defp without_banner(%{"head" => head} = reply, asked), do: %{reply | "head" => DiscordGuild.without_banner(head, asked)}
  defp without_banner(reply, _), do: reply

  # The worker adds the icons and the rights to emoji only if it was asked.
  defp without_icons(%{"head" => %{"roles" => roles} = head} = reply, true) do
    with %{"createExpressions" => create, "manageExpressions" => manage} = can
         when is_boolean(create) and is_boolean(manage) <- head["can"] do
      can = Map.drop(can, ["createExpressions", "manageExpressions"])
      %{reply | "head" => %{head | "roles" => RoleIcons.without(roles, "emoji", true), "can" => can}}
    else
      _ -> %{reply | "head" => nil}
    end
  end

  defp without_icons(reply, _), do: reply

  # Nobody asked for names and pictures, so none may arrive.
  defp bare?(reply) do
    reply
    |> Map.get("buckets", [])
    |> Enum.flat_map(& &1["members"])
    |> Enum.all?(&(Map.take(&1, Profile.fields()) == %{}))
  end

  defp read(command, attempts) do
    with :ok <- Mentions.available(MemberStore.message_mentions?(), command[:roleIds] == true),
         :ok <- Mentions.available(MemberStore.thread_rights?(), command[:threadRights] == true),
         :ok <- Mentions.available(MemberStore.pictures?(), command[:streamRights] == true) do
      read_once(command, attempts)
    end
  end

  defp read_once(command, attempts) do
    case MemberStore.request(command) do
      {:error, :not_sent} when attempts > 1 ->
        Process.sleep(:rand.uniform(@retry_ms))
        read(command, attempts - 1)

      result ->
        result
    end
  end

  defp digests?(value),
    do:
      is_binary(value) and byte_size(value) == @length and
        Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value)

  defp valid?(%{"version" => 1, "unchanged" => true} = reply, known, _role_ids),
    do: map_size(reply) == 2 and known != nil

  defp valid?(%{"version" => 1, "digests" => digests, "buckets" => buckets} = reply, known, role_ids)
       when is_list(buckets) and length(buckets) <= 64 do
    known = known || String.duplicate(@nothing, @sections)

    Map.keys(reply) -- ["version", "digests", "buckets", "head", "latest"] == [] and
      digests?(digests) and digests != known and
      Map.has_key?(reply, "head") == differs?(digests, known, 0) and
      Map.has_key?(reply, "latest") == differs?(digests, known, 1) and
      (not Map.has_key?(reply, "head") or valid_head?(reply["head"], role_ids)) and
      (not Map.has_key?(reply, "latest") or valid_latest?(reply["latest"])) and
      Enum.all?(buckets, &valid_bucket?(&1, digests, known)) and
      strictly_increasing?(Enum.map(buckets, & &1["index"])) and
      Enum.sum_by(buckets, &length(&1["members"])) <= @max_members and
      progress?(reply, digests, known)
  end

  defp valid?(_, _, _), do: false

  # Without this a client could ask for the same missing section forever.
  defp progress?(%{"buckets" => []}, digests, known) do
    Enum.all?(2..(@sections - 1), fn section ->
      not differs?(digests, known, section) or section(digests, section) == @nothing
    end)
  end

  defp progress?(_, _, _), do: true

  defp section(digests, index), do: binary_part(digests, index * @digest, @digest)
  defp differs?(digests, known, index), do: section(digests, index) != section(known, index)

  defp valid_bucket?(%{"index" => index, "members" => [_ | _] = members} = bucket, digests, known)
       when map_size(bucket) == 2 and is_integer(index) and index in 0..63 do
    letter = Enum.at(@alphabet, index)

    differs?(digests, known, index + 2) and section(digests, index + 2) != @nothing and
      Enum.all?(members, &valid_member?(&1, letter)) and unique?(members, & &1["id"])
  end

  defp valid_bucket?(_, _, _), do: false

  defp valid_member?(%{"id" => <<"m_", letter, _::binary>> = id, "roleIds" => roles} = member, letter)
       when is_list(roles) and length(roles) < 250 do
    Map.keys(member) -- ["id", "roleIds", "discordId", "generation" | Profile.fields()] == [] and
      Profile.fit?(member) and
      MemberProof.member?(id) and Enum.all?(roles, &(valid_id?(&1) and &1 != "everyone")) and
      unique?(roles, & &1) and
      (not Map.has_key?(member, "discordId") or MemberProof.snowflake?(member["discordId"])) and
      (not Map.has_key?(member, "generation") or
         (is_integer(member["generation"]) and member["generation"] in 1..@max_revision))
  end

  defp valid_member?(_, _), do: false

  defp valid_latest?(latest) when is_map(latest) and map_size(latest) <= 200 do
    Enum.all?(latest, fn {channel, message} ->
      valid_id?(channel) and is_binary(message) and
        Regex.match?(~r/\Amsg-[1-9][0-9]{0,18}\z/, message)
    end)
  end

  defp valid_latest?(_), do: false

  # Only a member who is timed out has this. A head may hold no other extra field.
  defp valid_head?(%{"timedOutUntil" => until} = head, role_ids),
    do: is_integer(until) and until in 1..@max_revision and valid_head?(Map.delete(head, "timedOutUntil"), role_ids)

  defp valid_head?(%{"owner" => owner, "can" => can, "roles" => roles, "channels" => channels} = head, role_ids)
       when is_list(roles) and length(roles) in 1..250 and is_list(channels) and
              length(channels) <= 200 do
    MemberProof.member?(owner) and valid_can?(can) and valid_revision?(head, can) and
      Enum.all?(roles, &valid_role?(&1, can, role_ids)) and
      (not role_ids or unique?(roles, & &1["discordId"])) and unique?(roles, & &1["id"]) and
      unique?(roles, & &1["position"]) and Enum.any?(roles, &(&1["id"] == "everyone")) and
      Enum.all?(channels, &valid_channel?(&1, role_ids)) and unique?(channels, & &1["id"]) and
      valid_parents?(channels)
  end

  defp valid_head?(_, _), do: false

  defp valid_can?(%{"viewAuditLog" => view} = can) when is_boolean(view),
    do: valid_can?(Map.delete(can, "viewAuditLog"))

  defp valid_can?(%{"editRoles" => edit} = can) when is_boolean(edit),
    do: valid_can?(Map.delete(can, "editRoles"))

  defp valid_can?(
         %{
           "manageCommunity" => community,
           "manageRoles" => roles,
           "manageChannels" => replace,
           "editChannels" => channels,
           "managePermissions" => permissions,
           "moderate" => moderate,
           "kick" => kick,
           "ban" => ban
         } =
           can
       ),
       do: map_size(can) == 8 and
           Enum.all?([community, roles, replace, channels, permissions, moderate, kick, ban], &is_boolean/1)

  defp valid_can?(_), do: false

  # The revision also counts changes that this member cannot see.
  defp valid_revision?(%{"revision" => revision} = head, can),
    do:
      map_size(head) == 5 and is_integer(revision) and revision in 0..@max_revision and
        can["manageRoles"]

  defp valid_revision?(head, can),
    do: map_size(head) == 4 and not can["manageRoles"]

  defp valid_role?(
         %{"id" => id, "name" => name, "position" => position, "color" => color, "hoist" => hoist} = role,
         can,
         role_ids
       ) do
    acts = can["moderate"] or can["kick"] or can["ban"]

    valid_id?(id) and valid_stored_text?(name, 100) and is_integer(position) and position in 0..249 and
      (id == "everyone") == (position == 0) and is_boolean(hoist) and
      (is_nil(color) or (is_binary(color) and Regex.match?(~r/\A#[0-9A-Fa-f]{6}\z/, color))) and
      map_size(role) == 5 + Enum.count([can["manageRoles"], acts, role_ids], & &1) and
      (not role_ids or MemberProof.snowflake?(role["discordId"])) and
      (not can["manageRoles"] or valid_permissions?(role["permissions"])) and
      (not acts or is_boolean(role["administrator"]))
  end

  defp valid_role?(_, _, _), do: false

  defp valid_permissions?(value) when is_binary(value) and byte_size(value) <= 20,
    do:
      Regex.match?(~r/\A(0|[1-9][0-9]*)\z/, value) and
        String.to_integer(value) <= @max_permissions

  defp valid_permissions?(_), do: false

  # Only an answer with role IDs says where this member may mention roles and
  # everyone. A worker from before `canMentionAll` does not send it.
  defp valid_channel?(%{"canMentionAll" => all, "type" => type} = channel, true) when type in ["text", "announcement"],
    do: is_boolean(all) and valid_channel?(Map.delete(channel, "canMentionAll"))

  defp valid_channel?(channel, _), do: valid_channel?(channel)

  defp valid_channel?(%{"id" => id, "name" => name, "type" => type} = channel) when type in @kinds,
    do: valid_id?(id) and valid_stored_text?(name, 100) and valid_kind?(channel, type)

  defp valid_channel?(_), do: false

  defp valid_kind?(channel, "category"), do: map_size(channel) == 3

  defp valid_kind?(
         %{"categoryId" => category, "topic" => topic, "slowmode" => slowmode} = channel,
         type
       )
       when is_integer(slowmode) and slowmode in 0..21_600 do
    (is_nil(category) or valid_id?(category)) and (is_nil(topic) or valid_stored_text?(topic, 1024)) and
      valid_rights?(channel, type)
  end

  defp valid_kind?(_, _), do: false

  defp valid_rights?(%{"canPost" => post, "canModerate" => moderate, "forum" => forum} = channel, "forum"),
    do:
      map_size(channel) == 9 and is_boolean(post) and is_boolean(moderate) and
        Directory.valid_forum?(forum)

  defp valid_rights?(%{"canConnect" => connect, "canSpeak" => speak} = channel, "voice"),
    do: map_size(channel) == 8 and is_boolean(connect) and is_boolean(speak)

  defp valid_rights?(%{"canConnect" => connect, "canRequestToSpeak" => ask, "canModerateStage" => moderate} = channel, "stage"),
    do: map_size(channel) == 9 and is_boolean(connect) and is_boolean(ask) and is_boolean(moderate)

  # A worker from before `canReact` does not send it.
  defp valid_rights?(%{"canReact" => react} = channel, type) when type in ["text", "announcement"],
    do: is_boolean(react) and valid_rights?(Map.delete(channel, "canReact"), type)

  defp valid_rights?(%{"canSend" => send, "canAttach" => attach} = channel, type)
       when type in ["text", "announcement"],
       do: map_size(channel) == 8 and is_boolean(send) and is_boolean(attach)

  defp valid_rights?(_, _), do: false

  defp valid_parents?(channels) do
    categories = for %{"type" => "category", "id" => id} <- channels, into: MapSet.new(), do: id
    Enum.all?(channels, &(is_nil(&1["categoryId"]) or &1["categoryId"] in categories))
  end

  defp unique?(items, key), do: length(Enum.uniq_by(items, key)) == length(items)
end
