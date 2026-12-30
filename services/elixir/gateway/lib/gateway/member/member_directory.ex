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
  alias Intercord.Gateway.Member.{Directory, Fields, Profile}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1, strictly_increasing?: 1]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]

  @max_revision Fields.max_revision()
  @sections 66
  @digest 16
  @length @sections * @digest
  @nothing "AAAAAAAAAAAAAAAA"
  @alphabet ~c"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  @max_permissions 18_446_744_073_709_551_615
  @max_members 5_000
  @hidden_text ~r/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u
  @kinds ["category", "text", "announcement", "forum", "voice"]

  # One change makes every client ask at once, which can fill the queue of the
  # worker. A read that was never sent can safely be tried again.
  @attempts 4
  @retry_ms 250

  @impl true
  def dispatch(conn, _, "GET", {:community, "/directory"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, known} <- known(conn.query_string),
         asked = MemberStore.profiles?(),
         {:ok, reply} <- read(command(session, known, asked), @attempts),
         true <- valid?(reply, known) and (asked or bare?(reply)) do
      {:ok, reply}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, "/directory"}), do: true
  def query?(_, _), do: false

  @impl true
  def changes, do: []

  defp known(""), do: {:ok, nil}

  defp known("known=" <> digests) do
    if digests?(digests), do: {:ok, digests}, else: {:error, 400}
  end

  defp known(_), do: {:error, 400}

  # A worker from before refuses `profiles`.
  defp command(session, known, asked) do
    command = %{op: "directory", session: session}
    command = if known, do: Map.put(command, :known, known), else: command
    if asked, do: Map.put(command, :profiles, true), else: command
  end

  # Nobody asked for names and pictures, so none may arrive.
  defp bare?(reply) do
    reply
    |> Map.get("buckets", [])
    |> Enum.flat_map(& &1["members"])
    |> Enum.all?(&(Map.take(&1, Profile.fields()) == %{}))
  end

  defp read(command, attempts) do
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

  defp valid?(%{"version" => 1, "unchanged" => true} = reply, known),
    do: map_size(reply) == 2 and known != nil

  defp valid?(%{"version" => 1, "digests" => digests, "buckets" => buckets} = reply, known)
       when is_list(buckets) and length(buckets) <= 64 do
    known = known || String.duplicate(@nothing, @sections)

    Map.keys(reply) -- ["version", "digests", "buckets", "head", "latest"] == [] and
      digests?(digests) and digests != known and
      Map.has_key?(reply, "head") == differs?(digests, known, 0) and
      Map.has_key?(reply, "latest") == differs?(digests, known, 1) and
      (not Map.has_key?(reply, "head") or valid_head?(reply["head"])) and
      (not Map.has_key?(reply, "latest") or valid_latest?(reply["latest"])) and
      Enum.all?(buckets, &valid_bucket?(&1, digests, known)) and
      strictly_increasing?(Enum.map(buckets, & &1["index"])) and
      Enum.sum_by(buckets, &length(&1["members"])) <= @max_members and
      progress?(reply, digests, known)
  end

  defp valid?(_, _), do: false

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
  defp valid_head?(%{"timedOutUntil" => until} = head),
    do: is_integer(until) and until in 1..@max_revision and valid_head?(Map.delete(head, "timedOutUntil"))

  defp valid_head?(%{"owner" => owner, "can" => can, "roles" => roles, "channels" => channels} = head)
       when is_list(roles) and length(roles) in 1..250 and is_list(channels) and
              length(channels) <= 200 do
    MemberProof.member?(owner) and valid_can?(can) and valid_revision?(head, can) and
      Enum.all?(roles, &valid_role?(&1, can)) and unique?(roles, & &1["id"]) and
      unique?(roles, & &1["position"]) and Enum.any?(roles, &(&1["id"] == "everyone")) and
      Enum.all?(channels, &valid_channel?/1) and unique?(channels, & &1["id"]) and
      valid_parents?(channels)
  end

  defp valid_head?(_), do: false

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
         can
       ) do
    acts = can["moderate"] or can["kick"] or can["ban"]

    valid_id?(id) and valid_text?(name, 100) and is_integer(position) and position in 0..249 and
      (id == "everyone") == (position == 0) and is_boolean(hoist) and
      (is_nil(color) or (is_binary(color) and Regex.match?(~r/\A#[0-9A-Fa-f]{6}\z/, color))) and
      map_size(role) == 5 + Enum.count([can["manageRoles"], acts], & &1) and
      (not can["manageRoles"] or valid_permissions?(role["permissions"])) and
      (not acts or is_boolean(role["administrator"]))
  end

  defp valid_role?(_, _), do: false

  defp valid_permissions?(value) when is_binary(value) and byte_size(value) <= 20,
    do:
      Regex.match?(~r/\A(0|[1-9][0-9]*)\z/, value) and
        String.to_integer(value) <= @max_permissions

  defp valid_permissions?(_), do: false

  defp valid_channel?(%{"id" => id, "name" => name, "type" => type} = channel) when type in @kinds,
    do: valid_id?(id) and valid_text?(name, 100) and valid_kind?(channel, type)

  defp valid_channel?(_), do: false

  defp valid_kind?(channel, "category"), do: map_size(channel) == 3

  defp valid_kind?(
         %{"categoryId" => category, "topic" => topic, "slowmode" => slowmode} = channel,
         type
       )
       when is_integer(slowmode) and slowmode in 0..21_600 do
    (is_nil(category) or valid_id?(category)) and (is_nil(topic) or valid_text?(topic, 1024)) and
      valid_rights?(channel, type)
  end

  defp valid_kind?(_, _), do: false

  defp valid_rights?(%{"canPost" => post, "canModerate" => moderate, "forum" => forum} = channel, "forum"),
    do:
      map_size(channel) == 9 and is_boolean(post) and is_boolean(moderate) and
        Directory.valid_forum?(forum)

  defp valid_rights?(%{"canConnect" => connect, "canSpeak" => speak} = channel, "voice"),
    do: map_size(channel) == 8 and is_boolean(connect) and is_boolean(speak)

  defp valid_rights?(%{"canSend" => send, "canAttach" => attach} = channel, type)
       when type in ["text", "announcement"],
       do: map_size(channel) == 8 and is_boolean(send) and is_boolean(attach)

  defp valid_rights?(_, _), do: false

  defp valid_parents?(channels) do
    categories = for %{"type" => "category", "id" => id} <- channels, into: MapSet.new(), do: id
    Enum.all?(channels, &(is_nil(&1["categoryId"]) or &1["categoryId"] in categories))
  end

  # The worker counts characters without the spaces around them and stores the
  # text as it came. A limit on the raw bytes would refuse the whole directory
  # because of one padded name.
  defp valid_text?(value, max) when is_binary(value) do
    trimmed = String.trim(value)

    length(String.to_charlist(trimmed)) in 1..max and not Regex.match?(@hidden_text, value)
  end

  defp valid_text?(_, _), do: false

  defp unique?(items, key), do: length(Enum.uniq_by(items, key)) == length(items)
end
