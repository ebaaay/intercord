# Load only the precompiled gateway and its normal config. No Mix dependency
# resolution, operator home directory, or persistent application settings.
base = Config.Reader.read!("config/config.exs", env: :dev)
runtime = Config.Reader.read!("config/runtime.exs", env: :dev)
Application.put_all_env(Config.Reader.merge(base, runtime), persistent: true)

Logger.configure(level: :none)
{:ok, _} = Application.ensure_all_started(:gateway)
IO.puts("ready")

# Stopping the application closes MemberStore's Port. The worker exits on
# stdin EOF. Require that process to disappear before acknowledging shutdown.
"stop\n" = IO.gets("")
%{port: port} = :sys.get_state(Intercord.Gateway.MemberStore)
{:os_pid, pid} = Port.info(port, :os_pid)
:ok = Application.stop(:gateway)

unless Enum.any?(1..100, fn _ ->
         Process.sleep(50)
         not File.exists?("/proc/#{pid}")
       end) do
  System.halt(1)
end
