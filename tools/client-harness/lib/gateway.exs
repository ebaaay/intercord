# Starts the compiled gateway without Mix, whose project checks take far longer than the gateway.
# Run from the repository root with MIX_ENV=prod. Closing standard input stops it.
# The harness reads these lines to say how far a slow start got.
IO.puts("harness-loading")
build = Path.expand(System.get_env("MIX_BUILD_ROOT", "_build"))
paths = Path.wildcard(Path.join(build, "prod/lib/*/ebin"))
if paths == [], do: raise("The gateway is not compiled. Run npm run setup.")
Code.prepend_paths(paths)

["config/config.exs", "config/runtime.exs"]
|> Enum.map(&Config.Reader.read!(&1, env: :prod, target: :host))
|> Enum.reduce(&Config.Reader.merge(&2, &1))
|> Application.put_all_env()

IO.puts("harness-starting")
{:ok, _} = Application.ensure_all_started(:gateway)
IO.puts("harness-ready")
IO.read(:line)
