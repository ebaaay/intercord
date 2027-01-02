defmodule Intercord.Gateway.Member.BotEdgesTest do
  # Mistakes that a review planted and that no other test of bots noticed.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  setup :bots

  test "an answer about an inactive member or another sign-in lets nobody in", %{bot: bot} do
    {"auth", good} = signed(bot)

    for wrong <- [%{good | active: false}, %{good | sign_in: String.duplicate("a", 64)}],
        # A route that asks nothing more: whoever gets in hears 403 here.
        do: assert(answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [{"auth", wrong}]).status == 503)
  end
end
