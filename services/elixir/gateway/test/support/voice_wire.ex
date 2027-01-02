defmodule Intercord.Gateway.VoiceWire do
  @moduledoc """
  A client with a real WebSocket. What the gateway sends goes to the test, checked by
  the client's side of the decoder:

  - `{name, type, message}` for each signal
  - `{name, :end, code}` for a close, with `nil` when the connection just ends
  - `{name, :status, status}` if the upgrade is refused

  With `version: 2` in the first message, the connection has that version.

  It answers pings unless it was told to be `deaf/1`.
  """

  import Bitwise
  alias Intercord.Gateway.VoiceSignal

  def open(name, port, path, headers \\ []) do
    test = self()

    spawn(fn ->
      Process.monitor(test)
      {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: true])
      extra = for {key, value} <- headers, do: "#{key}: #{value}\r\n"

      :ok =
        :gen_tcp.send(socket, [
          "GET #{path} HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\nconnection: Upgrade\r\n",
          "upgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n",
          extra,
          "\r\n"
        ])

      loop(%{name: name, test: test, socket: socket, open: false, version: 1, seen: "", sent: 0, received: 0, deaf: false})
    end)
  end

  @doc "Send the next message."
  def say(pid, type, fields \\ %{}), do: send(pid, {:say, type, fields})

  @doc "Send bytes as they are, for example from `frame/3`."
  def raw(pid, data), do: send(pid, {:raw, data})

  @doc "End the connection without a word, as a network does."
  def drop(pid), do: send(pid, :drop)
  def deaf(pid), do: send(pid, :deaf)

  @doc "1 is a text, 2 is binary, 0 the next part, 8 a close and 9 a ping."
  def frame(op, data, last \\ 1) do
    size = byte_size(data)

    length =
      cond do
        size < 126 -> <<1::1, size::7>>
        size < 65_536 -> <<1::1, 126::7, size::16>>
        true -> <<1::1, 127::7, size::64>>
      end

    [<<last::1, op::7>>, length, <<0::32>>, data]
  end

  defp loop(%{socket: socket, test: test} = state) do
    receive do
      {:tcp, ^socket, data} -> state |> Map.update!(:seen, &(&1 <> data)) |> read() |> loop()
      {:tcp_closed, ^socket} -> send(test, {state.name, :end, nil})
      {:tcp_error, ^socket, _} -> send(test, {state.name, :end, nil})
      :drop -> :gen_tcp.close(socket)
      :deaf -> loop(%{state | deaf: true})
      {:DOWN, _, :process, ^test, _} -> :ok
      {:raw, data} -> loop(write(state, data))

      # The upgrade has to be over first.
      {:say, type, fields} when state.open ->
        message = Map.merge(%{version: state.version, seq: state.sent + 1, type: type}, fields)
        loop(write(%{state | sent: state.sent + 1, version: message.version}, frame(1, Jason.encode!(message))))
    end
  end

  # The gateway may have ended the connection, which the next message says.
  defp write(state, data) do
    :gen_tcp.send(state.socket, data)
    state
  end

  defp read(%{open: false, seen: seen} = state) do
    case String.split(seen, "\r\n\r\n", parts: 2) do
      ["HTTP/1.1 101" <> _, rest] ->
        read(%{state | open: true, seen: rest})

      ["HTTP/1.1 " <> <<status::binary-size(3)>> <> _, _] ->
        send(state.test, {state.name, :status, String.to_integer(status)})
        state

      _ ->
        state
    end
  end

  defp read(%{seen: <<first, size, rest::binary>>} = state) when size < 126, do: take(state, first &&& 15, size, rest)
  defp read(%{seen: <<first, 126, size::16, rest::binary>>} = state), do: take(state, first &&& 15, size, rest)
  defp read(%{seen: <<first, 127, size::64, rest::binary>>} = state), do: take(state, first &&& 15, size, rest)
  defp read(state), do: state

  defp take(state, op, size, rest) when byte_size(rest) >= size do
    <<data::binary-size(size), rest::binary>> = rest
    read(got(op, data, %{state | seen: rest}))
  end

  defp take(state, _, _, _), do: state

  defp got(1, text, state) do
    seq = state.received + 1

    case VoiceSignal.decode(text, :gateway, seq, [state.version]) do
      {:ok, message} -> send(state.test, {state.name, message["type"], message})
      _ -> send(state.test, {state.name, :invalid, text})
    end

    %{state | received: seq}
  end

  defp got(8, <<code::16, _::binary>>, state) do
    send(state.test, {state.name, :end, code})
    write(state, frame(8, <<code::16>>))
  end

  defp got(9, data, %{deaf: false} = state), do: write(state, frame(10, data))
  defp got(_, _, state), do: state
end
