defmodule Intercord.Gateway.MemberCase do
  @moduledoc """
  Setup and helpers for tests of the member gateway. The test process stands in
  for the storage worker: it receives each command and answers it.

      use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
      use Intercord.Gateway.MemberCase

  `communities/0` runs every test for the sample community's ID and for another
  one, so no member route can depend on a compiled ID.
  """

  import ExUnit.Assertions
  import Phoenix.ConnTest
  import Plug.Conn
  alias Intercord.Gateway.{MemberStore, UploadSlots, VoiceLeases}

  @endpoint Intercord.Gateway.Endpoint
  @origin "https://intercord.test"
  @issuer "https://id.intercord.test"
  @messages "/v1/channels/general/messages"

  defmacro __using__(_) do
    quote do
      import Phoenix.ConnTest
      import Plug.Conn
      import Intercord.Gateway.MemberCase

      @endpoint Intercord.Gateway.Endpoint

      setup :member_gateway
    end
  end

  def communities do
    [
      %{community: Intercord.Gateway.Retro.id()},
      %{community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"}
    ]
  end

  def member_gateway(%{community: community}) do
    {public, private} = :crypto.generate_key(:eddsa, :ed25519)

    config = %{
      origin: @origin,
      community: community,
      slug: "retro",
      old_slugs: [],
      issuer: @issuer,
      public: public,
      key: :crypto.strong_rand_bytes(32)
    }

    Process.register(self(), MemberStore)
    ExUnit.Callbacks.start_supervised!(VoiceLeases)
    ExUnit.Callbacks.start_supervised!({UploadSlots, []})
    :error = Application.fetch_env(:gateway, :membership)
    Application.put_env(:gateway, :membership, config)
    ExUnit.Callbacks.on_exit(fn -> Application.delete_env(:gateway, :membership) end)
    %{private: private, config: config}
  end

  def id, do: Application.fetch_env!(:gateway, :membership).community

  def community, do: "/v1/communities/" <> id()

  def live_port(transport \\ []) do
    server = ExUnit.Callbacks.start_supervised!({Bandit,
      plug: @endpoint, ip: {127, 0, 0, 1}, port: 0, startup_log: false,
      thousand_island_options: [transport_options: transport]})
    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    port
  end

  def live_socket(port, member) do
    {:ok, tcp} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false, packet: :http_bin, recbuf: 1_024])
    token = random()
    sign_in = active(member).sign_in
    :ok = :gen_tcp.send(tcp, [
      "GET #{community()}/channels/live HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
      "authorization: Bearer #{token}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n",
      "sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    ])

    for session <- [sha(token), sha(token), sign_in], do: answer(%{"op" => "auth", "session" => session}, active(member))
    assert {:ok, {:http_response, _, 101, _}} = :gen_tcp.recv(tcp, 0, 5_000)
    upgrade(tcp)
    assert %{"op" => "ready"} = live_frame(tcp)
    {tcp, token, member, sign_in}
  end

  defp upgrade(tcp) do
    case :gen_tcp.recv(tcp, 0, 5_000) do
      {:ok, {:http_header, _, _, _, _}} -> upgrade(tcp)
      {:ok, :http_eoh} -> :ok = :inet.setopts(tcp, packet: :raw)
    end
  end

  def live_frame(tcp) do
    assert {:ok, <<0x81, size>>} = :gen_tcp.recv(tcp, 2, 5_000)
    assert {:ok, data} = :gen_tcp.recv(tcp, size, 5_000)
    Jason.decode!(data)
  end

  def request do
    build_conn()
    |> Map.put(:host, "intercord.test")
    |> put_req_header("x-forwarded-proto", "https")
    |> put_req_header("content-type", "application/json")
  end

  def issue(key, member, overrides \\ []) do
    sign(key, proof_claims(member, overrides), "icp2")
  end

  def proof_claims(member, overrides \\ []) do
    now = System.system_time(:millisecond)

    claims = [
      iss: @issuer,
      aud: @origin,
      community_id: id(),
      discord_id: discord_id(member),
      sub: member,
      jti: random(),
      iat: now - 20,
      exp: now + 60_000,
      intent: "join"
    ]

    apply_overrides(claims, overrides)
  end

  def apply_overrides(claims, overrides) do
    Enum.reduce(overrides, claims, fn
      {:omit, key}, acc -> Keyword.delete(acc, key)
      {key, value}, acc -> List.keystore(acc, key, 0, {key, value})
    end)
  end

  def sign(key, claims, prefix) do
    payload = claims |> Jason.OrderedObject.new() |> Jason.encode!() |> encode()
    signature = :crypto.sign(:eddsa, :none, prefix <> "." <> payload, [key, :ed25519])

    %{
      token: prefix <> "." <> payload <> "." <> encode(signature),
      member: claims[:sub],
      jti: claims[:jti],
      issued: claims[:iat],
      expires: claims[:exp],
      discord_id: Keyword.get(claims, :discord_id),
      format:
        case prefix do
          "icp1" -> if Keyword.has_key?(claims, :discord_id), do: :icp1_bound, else: :icp1_unbound
          "icp2" -> :icp2
        end
    }
  end

  def discord_id(member) do
    <<value::unsigned-big-integer-size(64), _::binary>> = :crypto.hash(:sha256, member)
    if value == 0, do: "1", else: Integer.to_string(value)
  end

  def join(key, member) do
    proof = issue(key, member)
    task = Task.async(fn -> resume(proof.token) end)
    {from, params} = command()

    assert params == %{
             "op" => "resume",
             "expires" => proof.expires,
             "member" => member,
             "discord_id" => proof.discord_id,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => params["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})

    assert %{
             "state" => "inactive",
             "admission" => offer,
             "member_id" => ^member,
             "remaining_ms" => remaining,
             "revision" => 0
           } =
             inactive =
             Task.await(task) |> json_response(200)

    assert remaining in 1..60_000
    refute Map.has_key?(inactive, "credential")
    assert String.starts_with?(offer, "ica2.")
    assert accept(offer, 1).status == 401
    assert accept(offer <> "x", 0).status == 401

    task = Task.async(fn -> accept(offer, 0) end)
    {from, params} = command()

    assert params == %{
             "op" => "join",
             "expires" => proof.expires,
             "member" => member,
             "discord_id" => proof.discord_id,
             "proof" => sha(["join", 0, "icp2", 0, proof.jti]),
             "session" => params["session"],
             "revision" => 0
           }

    respond(from, active(member))
    grant(Task.await(task), member, params["session"])
  end

  def grant(conn, member, digest) do
    id = id()

    assert %{
             "credential" => token,
             "metadata" => %{
               "member_id" => ^member,
               "origin" => @origin,
               "community_id" => ^id,
               "remaining_ms" => remaining
             }
           } = json_response(conn, 200)

    assert remaining in 1..900_000
    assert sha(token) == digest
    assert byte_size(token) == 43
    token
  end

  def send_message(author, token, content, id) do
    session = sha(token)

    task =
      Task.async(fn ->
        post(auth(token), @messages, Jason.encode!(%{nonce: "same", content: content}))
      end)

    answer(%{"op" => "auth", "session" => session}, active(author))

    message = %{
      "id" => id,
      "authorId" => author,
      "content" => content,
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    answer(
      %{
        "op" => "post",
        "session" => session,
        "nonce" => "same",
        "channel" => "general",
        "content" => content
      },
      %{message: message, replay: false}
    )

    assert Task.await(task) |> json_response(200) == message
    message
  end

  # Script the private worker boundary, not the verifier, HTTP calls or claims.
  def command do
    # Long enough for a busy machine.
    assert_receive {:"$gen_call", from, {deadline, bytes, _max_reply}}, 5000
    assert deadline > System.monotonic_time(:millisecond)
    {from, Jason.decode!(bytes)}
  end

  def answer(expected, reply) do
    {from, params} = command()
    assert params == expected
    respond(from, reply)
  end

  def respond(from, reply) do
    wire = reply |> Map.put_new(:ok, true) |> Jason.encode!() |> Jason.decode!()
    GenServer.reply(from, wire)
  end

  def active(member),
    do: %{
      member: member,
      revision: 1,
      active: true,
      expires: System.system_time(:millisecond) + 900_000,
      sign_in: sha(member)
    }

  def encode(bytes), do: Base.url_encode64(bytes, padding: false)

  def random, do: encode(:crypto.strong_rand_bytes(32))

  def sha(data), do: Base.encode16(:crypto.hash(:sha256, data), case: :lower)

  def auth(token), do: request() |> put_req_header("authorization", "Bearer " <> token)

  def resume(proof),
    do: post(request(), community() <> "/membership/resume", Jason.encode!(%{proof: proof}))

  def accept(offer, revision),
    do:
      post(
        request(),
        community() <> "/membership/join",
        Jason.encode!(%{admission: offer, revision: revision})
      )
end
