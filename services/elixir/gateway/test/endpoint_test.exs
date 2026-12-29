defmodule Intercord.Gateway.EndpointTest do
  use ExUnit.Case, async: true

  import Phoenix.ConnTest
  import Plug.Conn

  @endpoint Intercord.Gateway.Endpoint
  @example Path.expand("../../../../packages/protocol/examples/discovery.json", __DIR__)

  test "health responds without credentials" do
    conn = get(build_conn(), "/health")
    assert json_response(conn, 200) == %{"status" => "ok"}
  end

  test "anonymous discovery advertises the configured origin and readable default" do
    origin = System.get_env("INTERCORD_ORIGIN", "https://intercord.test")
    example = @example |> File.read!() |> Jason.decode!()

    conn = get(build_conn(), "http://untrusted.example/.well-known/communities")
    document = json_response(conn, 200)
    assert document == Map.put(example, "origin", origin)
    assert get_resp_header(conn, "cache-control") == ["public, max-age=300"]
    assert byte_size(conn.resp_body) <= 16_384

    id = document["communities"][document["default"]]
    metadata = get(build_conn(), "/v1/communities/#{id}")

    assert %{
             "id" => ^id,
             "name" => "Retro Games",
             "branding" => %{"version" => 1, "description" => "A community for classic games, hardware and high scores.", "icon" => nil},
             "messageActions" => %{"version" => 1},
             "liveDelivery" => %{"version" => 1, "publicStream" => 1},
             "guildSnapshot" => %{"version" => 1, "id" => guild}
           } = json_response(metadata, 200)

    assert guild =~ ~r/\A[1-9][0-9]{0,19}\z/
  end

  test "a slug cannot be used as a community ID" do
    conn = get(build_conn(), "/v1/communities/retro")
    assert json_response(conn, 404) == %{"error" => "Not Found"}
  end
end
