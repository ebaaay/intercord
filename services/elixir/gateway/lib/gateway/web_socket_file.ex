defmodule Intercord.Gateway.WebSocketFile do
  @moduledoc """
  The Unix socket that the web server in front of the gateway connects to, if
  the gateway listens on one. The folder decides who can take its place, and
  who gets in.
  """

  import Bitwise

  @doc "Call it before the endpoint starts. Raises with the reason."
  def check!(endpoint) do
    with path when is_binary(path) <- path(endpoint) do
      folder = Path.dirname(path)

      if (File.stat!(folder).mode &&& 0o022) != 0,
        do: raise("Others can write to #{folder}, so they could take the place of the gateway")

      # A socket stays behind when its program is killed. The web server would
      # only say that the address is in use.
      if match?({:ok, _}, File.lstat(path)),
        do: raise("An old socket is in the way: #{path}. Remove it if no other gateway runs")
    end

    :ok
  end

  @doc "For the web server, whose user is in the group of the gateway's user."
  def open!(endpoint) do
    with path when is_binary(path) <- path(endpoint), do: File.chmod!(path, 0o660)
    :ok
  end

  defp path(endpoint) do
    case endpoint[:server] && endpoint[:http][:ip] do
      {:local, path} -> path
      _ -> nil
    end
  end
end
