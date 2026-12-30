defmodule Intercord.Gateway.Member.ChannelChange do
  @moduledoc """
  The worker's answer to a change of one channel or category.

  It says whether anything changed, and in which voice channels a call must end:
  one that was deleted, or where someone may have lost a right. A repeated
  request and one that changes nothing name none, so that nobody can use them to
  end calls or to make every client read again.
  """

  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]

  @max_channels 200

  @doc "Checks the answer. `id` is the channel that was asked for, or nil for a new one."
  def read({:error, _} = error, _), do: error

  def read({:ok, %{"channel" => channel, "retry" => retry, "changed" => changed, "voice" => voice} = answer}, id)
      when map_size(answer) == 4 and is_boolean(retry) and is_boolean(changed) and is_list(voice) and
             length(voice) <= @max_channels do
    if valid_id?(channel) and id in [nil, channel] and Enum.all?(voice, &valid_id?/1) and
         (changed or voice == []) and not (changed and retry),
       do: {:ok, answer},
       else: {:error, 503}
  end

  def read(_, _), do: {:error, 503}

  @doc "What the client gets."
  def reply(%{"channel" => _} = answer), do: Map.take(answer, ["channel", "retry"])
  def reply(answer), do: Map.take(answer, ["role", "retry", "changed"])
end
