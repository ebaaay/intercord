defmodule Intercord.Gateway.Member.CommunityTextTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.Member.CommunityText

  @path Path.expand("../../../../../packages/protocol/community-text-vectors.json", __DIR__)
  @external_resource @path
  @vectors @path |> File.read!() |> Jason.decode!()

  test "the shared vectors hold" do
    for {field, max} <- [{"name", CommunityText.max_name()}, {"description", CommunityText.max_description()}],
        {list, expected} <- [{"accepted", true}, {"refused", false}],
        %{"value" => value, "why" => why} = entry <- @vectors["any"][list] ++ @vectors[field][list] do
      assert @vectors[field]["max"] == max
      value = String.duplicate(value, entry["times"] || 1)
      assert CommunityText.displayable?(value, max) == expected, "#{field}: #{why}"
      # Whatever may be saved can also be shown.
      if expected, do: assert(CommunityText.showable?(value, max), "#{field}: #{why}")
    end

    for {list, expected} <- [{"accepted", true}, {"refused", false}], icon <- @vectors["icon"][list] do
      assert CommunityText.icon?(icon) == expected, inspect(icon)
    end

    refute CommunityText.icon?("https://intercord.test/" <> String.duplicate("a", 2048))
  end

  test "a stored value may be older than the rules for saving, but clients must accept it" do
    for value <- @vectors["stored"]["names"] ++ [String.duplicate("😀", 100)] do
      assert CommunityText.showable?(value, 100)
      refute CommunityText.displayable?(value, 100)
    end

    for value <- ["", " ", "\uFEFF", "\u3164", "\u200D", "a\nb", "a\u202Eb", "a\u2028b", String.duplicate("e\u0301", 51), nil, 1, <<255>>],
        do: refute(CommunityText.showable?(value, 100), inspect(value))
  end
end
