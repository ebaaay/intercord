defmodule Intercord.MixProject do
  use Mix.Project

  def project do
    [apps_path: "services/elixir", version: "0.1.0", deps: [], releases: releases()]
  end

  # deploy/host/build.sh makes this one.
  defp releases, do: [intercord_host: [applications: [gateway: :permanent]]]
end
