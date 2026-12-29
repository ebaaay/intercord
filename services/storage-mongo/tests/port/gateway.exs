# Load only the precompiled gateway and its normal config. No Mix dependency
# resolution, operator home directory, or persistent application settings.
base = Config.Reader.read!("config/config.exs", env: :dev)
runtime = Config.Reader.read!("config/runtime.exs", env: :dev)
Application.put_all_env(Config.Reader.merge(base, runtime), persistent: true)

# Override only this VM's validated runtime config. Bandit keeps the socket
# open from the kernel's port assignment through the entire phase.
alias Intercord.Gateway.Endpoint
config = Application.fetch_env!(:gateway, Endpoint)
Application.put_env(:gateway, Endpoint, put_in(config, [:http, :port], 0), persistent: true)

Logger.configure(level: :none)
{:ok, _} = Application.ensure_all_started(:gateway)
{:ok, {{127, 0, 0, 1}, bound}} = Endpoint.server_info(:http)
true = bound in 1..65_535
IO.puts("ready " <> String.pad_leading(Integer.to_string(bound), 5, "0"))

if System.get_env("INTERCORD_HARNESS_PROCESS_IDS") == "1" do
  %{port: port} = :sys.get_state(Intercord.Gateway.MemberStore)
  {:os_pid, worker} = Port.info(port, :os_pid)
  IO.puts("#{System.pid()} #{worker}")
end

# Require a connected worker at shutdown. The outer subreaper checks that
# every child actually exits, including any previous disconnected workers.
"stop\n" = IO.gets("")
%{port: port} = :sys.get_state(Intercord.Gateway.MemberStore)
{:os_pid, _} = Port.info(port, :os_pid)
:ok = Application.stop(:gateway)
