defmodule Intercord.Gateway.Member.LiveSocketSizeTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  # The real web server, because it joins the parts of a message.
  setup do
    {client, _, member, _} = live_socket(live_port(), "m_" <> random())
    %{client: client, member: member}
  end

  # 1 is a text, 0 the next part of it. The last part has the first bit.
  defp frame(last, op, data) when byte_size(data) < 126,
    do: <<last::1, op::7, 1::1, byte_size(data)::7, 0::32, data::binary>>

  defp frame(last, op, data), do: <<last::1, op::7, 1::1, 126::7, byte_size(data)::16, 0::32, data::binary>>

  test "the size limit counts a whole message, not only each part of it", %{client: client, member: member} do
    ping = ~s({"op":"ping"}) <> String.duplicate(" ", 227)
    <<first::binary-size(100), second::binary-size(100), third::binary>> = ping

    for message <- [frame(1, 1, ping), [frame(0, 1, first), frame(0, 0, second), frame(1, 0, third)]] do
      :ok = :gen_tcp.send(client, message)
      {from, %{"op" => "auth"}} = command()
      respond(from, active(member))
      assert %{"op" => "pong"} = live_frame(client)
    end

    # The third part makes it too large, although the message has not ended.
    :ok = :gen_tcp.send(client, [frame(0, 1, first), frame(0, 0, second), frame(0, 0, second)])
    assert {:ok, <<0x88, 2, 1009::16>>} = :gen_tcp.recv(client, 4, 5_000)
    refute_received {:"$gen_call", _, _}
  end
end
