defmodule Intercord.GatewayTest do
  use ExUnit.Case, async: true

  test "the default community must exist" do
    doc = Intercord.Gateway.discovery("https://chat.example", "retro", %{"retro" => "id"})
    assert doc.communities[doc.default] == "id"

    assert_raise FunctionClauseError, fn ->
      Intercord.Gateway.discovery("https://chat.example", "missing", %{})
    end
  end
end
