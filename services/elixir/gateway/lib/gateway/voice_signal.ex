defmodule Intercord.Gateway.VoiceSignal do
  @moduledoc """
  Strict decoder for the versioned voice signaling wire format.

  This module validates wire shape only. It does not admit a member, issue a
  lease, or select an SFU.
  """

  @max_signal 65_536
  @max_sdp 16_384
  @max_candidate 4_096
  @max_error_code 64

  def decode(data) when is_binary(data) and byte_size(data) in 1..@max_signal do
    with {:ok, %Jason.OrderedObject{} = document} <- Jason.decode(data, objects: :ordered_objects),
         {:ok, value} <- normalize(document),
         {:ok, message} <- parse(value) do
      {:ok, message}
    else
      _ -> {:error, :invalid}
    end
  end

  def decode(_), do: {:error, :invalid}

  defp normalize(%Jason.OrderedObject{values: pairs}) do
    keys = Enum.map(pairs, &elem(&1, 0))

    if length(keys) == length(Enum.uniq(keys)) do
      Enum.reduce_while(pairs, {:ok, %{}}, fn {key, value}, {:ok, map} ->
        case normalize(value) do
          {:ok, normalized} -> {:cont, {:ok, Map.put(map, key, normalized)}}
          :error -> {:halt, :error}
        end
      end)
    else
      :error
    end
  end

  defp normalize(values) when is_list(values) do
    Enum.reduce_while(values, {:ok, []}, fn value, {:ok, normalized} ->
      case normalize(value) do
        {:ok, value} -> {:cont, {:ok, [value | normalized]}}
        :error -> {:halt, :error}
      end
    end)
    |> case do
      {:ok, values} -> {:ok, Enum.reverse(values)}
      :error -> :error
    end
  end

  defp normalize(value), do: {:ok, value}

  defp parse(%{"version" => 1, "type" => "join", "channel_id" => channel, "seat" => seat} = message)
       when map_size(message) == 4 do
    if valid_channel?(channel) and seat in ["listen", "publish"], do: {:ok, message}, else: :error
  end

  defp parse(%{"version" => 1, "type" => type, "sdp" => sdp} = message)
       when type in ["offer", "answer"] and map_size(message) == 3 do
    if bounded_text?(sdp, @max_sdp), do: {:ok, message}, else: :error
  end

  defp parse(%{"version" => 1, "type" => "candidate", "candidate" => candidate} = message)
       when map_size(message) in 3..5 do
    if valid_candidate?(candidate) and optional_candidate_fields?(message),
      do: {:ok, message},
      else: :error
  end

  defp parse(%{"version" => 1, "type" => type} = message)
       when type in ["renew", "leave"] and map_size(message) == 2,
       do: {:ok, message}

  defp parse(%{"version" => 1, "type" => "mute", "muted" => muted} = message)
       when map_size(message) == 3 and is_boolean(muted),
       do: {:ok, message}

  defp parse(%{"version" => 1, "type" => "error", "code" => code} = message)
       when map_size(message) == 3 do
    if bounded_text?(code, @max_error_code) and Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, code),
      do: {:ok, message},
      else: :error
  end

  defp parse(_), do: :error

  defp valid_channel?(value),
    do: is_binary(value) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, value)

  defp valid_candidate?(value),
    do: bounded_text?(value, @max_candidate) and not String.contains?(value, "://")

  defp optional_candidate_fields?(message) do
    keys = Map.keys(message)

    Enum.all?(keys, &(&1 in ["version", "type", "candidate", "sdp_mid", "sdp_mline_index"])) and
      optional_text?(message, "sdp_mid", 256) and optional_index?(message, "sdp_mline_index")
  end

  defp optional_text?(message, key, maximum) do
    not Map.has_key?(message, key) or bounded_text?(Map.fetch!(message, key), maximum)
  end

  defp optional_index?(message, key) do
    case Map.fetch(message, key) do
      :error -> true
      {:ok, value} -> is_integer(value) and value in 0..128
    end
  end

  defp bounded_text?(value, maximum) when is_binary(value) do
    byte_size(value) > 0 and byte_size(value) <= maximum and
      not String.contains?(value, <<0>>) and
      Enum.all?(String.to_charlist(value), fn codepoint ->
        codepoint >= 0x20 or codepoint in [0x09, 0x0A, 0x0D]
      end)
  end

  defp bounded_text?(_, _), do: false
end
