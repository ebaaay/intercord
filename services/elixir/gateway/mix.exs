defmodule Intercord.Gateway.MixProject do
  use Mix.Project

  def project do
    [
      app: :gateway,
      package: [licenses: ["AGPL-3.0-only"]],
      version: "0.1.0",
      elixir: "~> 1.17",
      elixirc_paths: if(Mix.env() == :test, do: ["lib", "test/support"], else: ["lib"]),
      build_path: "../../../_build",
      config_path: "../../../config/config.exs",
      deps_path: "../../../deps",
      lockfile: "../../../mix.lock",
      deps: [
        {:phoenix, "~> 1.8.0"},
        {:bandit, "~> 1.5"},
        {:websock, "~> 0.5.4"},
        {:websock_adapter, "~> 0.7.2"},
        {:jason, "~> 1.4"}
      ]
    ]
  end

  def application do
    [mod: {Intercord.Gateway.Application, []}, extra_applications: [:logger, :crypto]]
  end
end
