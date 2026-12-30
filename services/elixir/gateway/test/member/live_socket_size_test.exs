defmodule Intercord.Gateway.Member.LiveSocketSizeTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  # The shared 60 seconds must not end in the middle of a test.
  setup do
    :sys.suspend(Intercord.Gateway.LiveFrames)
    on_exit(fn -> :sys.resume(Intercord.Gateway.LiveFrames) end)
  end

  # The real web server, because it joins the parts of a message.
  setup do
    server = start_supervised!({Bandit, plug: Intercord.Gateway.Endpoint, ip: {127, 0, 0, 1}, port: 0, startup_log: false})
    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    {:ok, client} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
    [member, token] = ["m_" <> random(), random()]

    :gen_tcp.send(client, [
      "GET #{community()}/channels/live HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
      "authorization: Bearer #{token}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n",
      "sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    ])

    for _ <- 1..3 do
      {from, %{"op" => "auth"}} = command()
      respond(from, active(member))
    end

    until(client, ~s("ready"))
    %{client: client, member: member}
  end

  # 1 is a text, 0 the next part of it. The last part has the first bit.
  defp frame(last, op, data) when byte_size(data) < 126,
    do: <<last::1, op::7, 1::1, byte_size(data)::7, 0::32, data::binary>>

  defp frame(last, op, data), do: <<last::1, op::7, 1::1, 126::7, byte_size(data)::16, 0::32, data::binary>>

  defp until(client, part, seen \\ "") do
    if String.contains?(seen, part) do
      :ok
    else
      {:ok, data} = :gen_tcp.recv(client, 0, 10_000)
      until(client, part, seen <> data)
    end
  end

  test "the size limit counts a whole message, not only each part of it", %{client: client, member: member} do
    ping = ~s({"op":"ping"}) <> String.duplicate(" ", 227)
    <<first::binary-size(100), second::binary-size(100), third::binary>> = ping

    for message <- [frame(1, 1, ping), [frame(0, 1, first), frame(0, 0, second), frame(1, 0, third)]] do
      :ok = :gen_tcp.send(client, message)
      {from, %{"op" => "auth"}} = command()
      respond(from, active(member))
      until(client, ~s("pong"))
    end

    # The third part makes it too large, although the message has not ended.
    :ok = :gen_tcp.send(client, [frame(0, 1, first), frame(0, 0, second), frame(0, 0, second)])
    until(client, <<0x88, 2, 1009::16>>)
    refute_received {:"$gen_call", _, _}
  end

  test "over the limit the client gets the code, and the connection ends at once", %{client: client} do
    frames = for _ <- 1..599, do: frame(1, 1, ~s({"op":"watch","channel":null}))
    :ok = :gen_tcp.send(client, frames)
    assert {:error, :timeout} = :gen_tcp.recv(client, 0, 200)
    :ok = :gen_tcp.send(client, frame(1, 9, ""))
    assert {:ok, <<0x8A, 0, 0x88, 2, 4008::16>>} = :gen_tcp.recv(client, 6, 5_000)
    assert {:error, :closed} = :gen_tcp.recv(client, 0, 5_000)
    refute_received {:"$gen_call", _, _}
  end
end
