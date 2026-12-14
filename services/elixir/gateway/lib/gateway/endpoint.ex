defmodule Intercord.Gateway.Endpoint do
  use Phoenix.Endpoint, otp_app: :gateway

  plug(Intercord.Gateway.MemberGateway)
  plug(:public_reads)
  plug(Intercord.Gateway.Router)

  defp public_reads(%{method: "GET", path_info: path} = conn, _opts)
       when hd(path) == "v1" or path == [".well-known", "communities"] do
    Plug.Conn.put_resp_header(conn, "access-control-allow-origin", "*")
  end

  defp public_reads(
         %{method: "GET", path_info: ["api", "v10", "channels", _, "messages"]} = conn,
         _opts
       ) do
    Plug.Conn.put_resp_header(conn, "access-control-allow-origin", "*")
  end

  defp public_reads(%{method: "GET", path_info: ["api", "v10", "guilds", _]} = conn, _opts) do
    Plug.Conn.put_resp_header(conn, "access-control-allow-origin", "*")
  end

  defp public_reads(conn, _opts), do: conn
end
