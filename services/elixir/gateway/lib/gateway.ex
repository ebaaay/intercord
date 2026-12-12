defmodule Intercord.Gateway do
  @moduledoc "Discovery document builder for the v1 gateway."

  def discovery(origin, default, communities) when is_map_key(communities, default) do
    %{version: 1, origin: origin, default: default, communities: communities}
  end
end
