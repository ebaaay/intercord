defmodule Intercord.Gateway.Member.BotLogTest do
  # Neither a token nor its digest gets into a log, whatever fails while it is used.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.BotAccess

  setup :bots

  test "what the gateway remembers holds no token", %{bot: bot} do
    answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [signed(bot)])
    refute inspect(:ets.tab2list(BotAccess), limit: :infinity, printable_limit: :infinity) =~ bot.token
  end
end
