defmodule Intercord.Gateway.MemberTyping do
  @moduledoc """
  Who is typing in the one channel that a live socket watches. Only a client that
  asked for it with `"typing": true` sends or gets these marks.

  Whoever types needs the right to post. The worker's answer counts for a minute,
  and only while no change of roles, channels or members is announced. Whether the
  reader may still read the channel is up to `MessageWatch`.
  """

  @mark_ms 5_000
  @yes_ms 60_000
  @no_ms 5_000
  @gather_ms 1_000
  @max_members 10

  # `may` is the worker's answer and until when it counts. `next` is when the
  # client's next mark counts.
  defstruct channel: nil, may: nil, asking: false, changed: nil, next: nil, members: []

  def new, do: %__MODULE__{}

  @doc "The socket watches another channel, or none for which the client wants marks."
  def watch(typing, channel), do: %{new() | channel: channel, changed: System.monotonic_time(), next: typing.next}

  @doc "Rights may have changed."
  def changed(typing), do: %{typing | may: nil, changed: System.monotonic_time()}

  @doc "The client says that its member is typing: `:tell` the others, `:ask` the worker, or neither."
  def typed(%{channel: channel} = typing, channel) when is_binary(channel) do
    cond do
      typing.asking or (typing.next != nil and now() < typing.next) -> {:ok, typing}
      fresh?(typing) and elem(typing.may, 0) -> tell(typing)
      fresh?(typing) -> {:ok, typing}
      true -> {:ask, %{typing | asking: true}}
    end
  end

  # The client may have gone on to another channel meanwhile.
  def typed(typing, _), do: {:ok, typing}

  @doc "Use the worker's answer. `:revoked` when the session is over."
  def checked(typing, channel, result, began) do
    typing = %{typing | asking: false}

    cond do
      result == {:error, 401} -> :revoked
      # Another channel, or rights changed after the check began. The next mark asks again.
      typing.channel != channel or began <= typing.changed -> {:ok, typing}
      result == {:ok, %{}} -> tell(%{typing | may: {true, now() + @yes_ms}})
      # Refused, an older worker or a busy one.
      true -> {:ok, %{typing | may: {false, now() + @no_ms}}}
    end
  end

  @doc "Somebody else types. The socket gets `{:typing_due, channel}` a second after the first one."
  def heard(typing, member) do
    if typing.members == [], do: Process.send_after(self(), {:typing_due, typing.channel}, @gather_ms)

    if member in typing.members or length(typing.members) >= @max_members,
      do: typing,
      else: %{typing | members: [member | typing.members]}
  end

  def take(%{channel: channel} = typing, channel), do: {Enum.reverse(typing.members), %{typing | members: []}}
  def take(typing, _), do: {[], typing}

  defp tell(typing), do: {:tell, %{typing | next: now() + @mark_ms}}
  defp fresh?(%{may: may}), do: may != nil and now() < elem(may, 1)
  defp now, do: System.monotonic_time(:millisecond)
end
