defmodule Intercord.Gateway.Member.FormData do
  @moduledoc """
  The fields of a `multipart/form-data` body (RFC 7578) that is already in memory.

  Discord takes the file of a sticker in this form. The body is small and a field is
  text or the content of a file, so nothing is written to disk. Two parts with one
  name are refused, as two equal keys in JSON are.
  """

  @max_parts 8
  @max_headers 1_024

  @doc "The content of each part by its name, or `{:error, 400}`."
  def parse(body, boundary) when is_binary(boundary) and byte_size(boundary) in 1..70 do
    # The first boundary has no line before it, and the last one ends with two hyphens.
    case :binary.split("\r\n" <> body, "\r\n--" <> boundary, [:global]) do
      ["" | [_, _ | _] = parts] when length(parts) <= @max_parts + 1 ->
        {parts, [last]} = Enum.split(parts, -1)
        if last in ["--", "--\r\n"], do: fields(parts, %{}), else: {:error, 400}

      _ ->
        {:error, 400}
    end
  end

  def parse(_, _), do: {:error, 400}

  defp fields([], found), do: {:ok, found}

  defp fields(["\r\n" <> part | rest], found) do
    with [headers, content] when byte_size(headers) <= @max_headers <- :binary.split(part, "\r\n\r\n"),
         {:ok, name} <- name(headers),
         false <- Map.has_key?(found, name) do
      fields(rest, Map.put(found, name, content))
    else
      _ -> {:error, 400}
    end
  end

  defp fields(_, _), do: {:error, 400}

  # Only the name counts. What is said about the type decides nothing.
  defp name(headers) do
    found =
      for line <- String.split(headers, "\r\n"),
          [key, value] <- [String.split(line, ":", parts: 2)],
          String.downcase(key) == "content-disposition",
          do: String.split(value, ";", parts: 2)

    with [[kind, params]] <- found,
         "form-data" <- kind |> String.trim() |> String.downcase(),
         %{"name" => name} when byte_size(name) in 1..32 <- Plug.Conn.Utils.params(params) do
      {:ok, name}
    else
      _ -> :error
    end
  end
end
