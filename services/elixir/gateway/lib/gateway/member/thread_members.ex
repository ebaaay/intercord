defmodule Intercord.Gateway.Member.ThreadMembers do
  @moduledoc """
  Who is in a private thread of a text channel: list, add, remove and leave.

  Whoever does not see the thread gets the same 404 as for one that does not
  exist. The worker decides that in the transaction of each command.

  An invite is for one membership of the community, so a late one does not let in
  somebody who left and came back. The number of that membership says how often
  somebody left, so clients get it sealed: `GET .../members/{member}` gives it to
  whoever may change the members, for this thread and person only.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberProof, MemberStore, ThreadFeed}
  alias Intercord.Gateway.Member.{Fields, Forum, MemberDirectory, Messages}
  import MemberGateway, only: [bearer: 1, body: 2]

  @max_members 100
  @max_revision Fields.max_revision()

  @doc "Whether this path below `/threads/` is about the members of a thread."
  def path?(path), do: Regex.match?(~r/\A[^\/]+\/members(\/|\z)/, path)

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"PUT", {:community, "/threads/:id/members/:id"}, :keeps_voice},
      {"DELETE", {:community, "/threads/:id/members/:id"}, :keeps_voice}
    ]
  end

  @impl true
  def dispatch(conn, config, method, {:community, "/threads/" <> path}) do
    with [thread, "members" | rest] when length(rest) <= 1 <- String.split(path, "/"),
         {:ok, session} <- bearer(conn),
         true <- Fields.valid_thread_id?(thread) and Enum.all?(rest, &(&1 == "@me" or MemberProof.member?(&1))),
         :ok <- available() do
      case {method, rest} do
        {"GET", []} -> list(session, thread)
        {"GET", ["m_" <> _ = member]} -> membership(config, session, thread, member)
        {"PUT", ["m_" <> _ = member]} -> change(conn, config, session, {thread, member}, true)
        {"DELETE", ["m_" <> _ = member]} -> change(conn, config, session, {thread, member}, false)
        {"DELETE", ["@me"]} -> leave(conn, config, session, thread)
        _ -> {:error, 404}
      end
    else
      {:error, _} = error -> error
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @doc "Only a worker that advertises private threads knows these commands."
  def available do
    case MemberStore.private_threads?() do
      true -> :ok
      false -> {:error, 404}
      :unknown -> {:error, :not_sent}
    end
  end

  defp list(session, thread) do
    case MemberStore.request(%{op: "thread_members", session: session, thread: thread}) do
      {:ok, reply} -> if valid?(reply), do: {:ok, reply}, else: {:error, 503}
      error -> error
    end
  end

  @doc "Whether the worker's list of members makes sense."
  def valid?(%{"members" => members, "canAdd" => add, "canRemove" => remove} = reply)
      when map_size(reply) == 3 and is_list(members) and length(members) <= @max_members do
    is_boolean(add) and is_boolean(remove) and Enum.all?(members, &valid_member?/1) and
      length(Enum.uniq_by(members, & &1["id"])) == length(members)
  end

  def valid?(_), do: false

  defp valid_member?(%{"id" => id, "addedAt" => time} = member),
    do: map_size(member) == 2 and MemberProof.member?(id) and Messages.valid_time?(time)

  defp valid_member?(_), do: false

  defp membership(config, session, thread, member) do
    with {:ok, %{"canAdd" => add, "canRemove" => remove}} <- list(session, thread),
         true <- add or remove || {:error, 403},
         {:ok, generation} <- MemberDirectory.generation(session, member) do
      {:ok, %{id: member, membership: seal(config, {thread, member}, generation)}}
    end
  end

  defp change(conn, config, session, {thread, member} = target, present) do
    with {:ok, %{"membership" => sealed, "requestId" => id} = fields} when map_size(fields) == 2 <- body(conn, 4_096),
         true <- Fields.valid_id?(id),
         {:ok, generation} <- unseal(config, target, sealed) do
      result =
        %{op: "thread_member", session: session, thread: thread, member: member}
        |> Map.merge(%{generation: generation, present: present, request_id: id})
        |> MemberStore.request()
        |> changed()
        |> tell_watchers(config, thread)

      if present and result == {:ok, %{"changed" => true}}, do: tell_added(config, session, target)
      result
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  defp leave(conn, config, session, thread) do
    with {:ok, %{"requestId" => id} = fields} when map_size(fields) == 1 <- body(conn, 4_096),
         true <- Fields.valid_id?(id) do
      %{op: "thread_leave", session: session, thread: thread, request_id: id}
      |> MemberStore.request()
      |> changed()
      |> tell_watchers(config, thread)
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  # Whoever has just lost the thread and watches it is told so by the check.
  defp tell_watchers({:ok, %{"changed" => false}} = result, _, _), do: result
  defp tell_watchers(result, config, thread), do: Forum.tell_watchers(result, config, thread, :update)

  # The notice names the channel, which this answer does not. Without it the person
  # finds the thread in their list.
  defp tell_added(config, session, {thread, member}) do
    with {:ok, %{"sign_in" => sign_in, "member" => actor}} when actor != member <-
           MemberStore.request(%{op: "auth", session: session}),
         {:ok, %{"thread" => %{"id" => ^thread, "channelId" => channel}}} <-
           MemberStore.request(%{op: "forum_thread_page", session: sign_in, thread: thread, before: 1}) do
      ThreadFeed.publish({config.origin, config.community}, thread, channel, sign_in, {:added, member})
    end
  end

  defp changed({:ok, %{"changed" => changed} = reply}) when map_size(reply) == 1 and is_boolean(changed),
    do: {:ok, reply}

  defp changed({:error, _} = error), do: error
  defp changed(_), do: {:error, 503}

  @doc "A membership as clients get it. Two of the same one differ, so they tell nothing."
  def seal(config, target, generation) do
    iv = :crypto.strong_rand_bytes(12)
    {text, tag} = crypt(config, target, iv, <<generation::64>>, true)
    Base.url_encode64(iv <> tag <> text, padding: false)
  end

  defp unseal(config, target, sealed) when is_binary(sealed) and byte_size(sealed) == 48 do
    with {:ok, <<iv::binary-size(12), tag::binary-size(16), text::binary-size(8)>>} <-
           Base.url_decode64(sealed, padding: false),
         <<generation::64>> when generation in 1..@max_revision <- crypt(config, target, iv, text, tag) do
      {:ok, generation}
    else
      _ -> {:error, 422}
    end
  end

  defp unseal(_, _, _), do: {:error, 422}

  # `last` is `true` to seal, or the tag to check.
  defp crypt(config, {thread, member}, iv, text, last) do
    key = :crypto.mac(:hmac, :sha256, config.key, "thread-membership-v1")
    about = Enum.join([config.origin, config.community, thread, member], <<0>>)

    if last == true,
      do: :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, text, about, true),
      else: :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, text, about, last, false)
  end
end
