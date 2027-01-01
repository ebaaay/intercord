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
  alias Intercord.Gateway.{MemberStore, ReadFeed, Thumbnails, UploadSlots, VoiceLeases}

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
      voice_enabled: true,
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
    ExUnit.Callbacks.start_supervised!(ReadFeed)
    ExUnit.Callbacks.start_supervised!({UploadSlots, []})
    :error = Application.fetch_env(:gateway, :membership)
    Application.put_env(:gateway, :membership, config)
    ExUnit.Callbacks.on_exit(fn -> Application.delete_env(:gateway, :membership) end)
    %{private: private, config: config}
  end

  def id, do: Application.fetch_env!(:gateway, :membership).community

  def community, do: "/v1/communities/" <> id()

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
    assert_receive {:"$gen_call", from, {{:from, _, _, deadline}, bytes, _max_reply}}, 5000
    deadline = case deadline do
      {kind, deadline} when kind in [:voice, :polls] -> deadline
      {:authority, deadline, _} -> deadline
      deadline -> deadline
    end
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

  @thumbnail <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 2::32, 3::32, 8, 6, 0, 0, 0>>

  @doc "What `thumbnail_service/1` answers for every picture."
  def thumbnail, do: @thumbnail

  @doc """
  A stand-in for the thumbnail service, which sends each request to the test as
  `{:media, header, image}`. With `reason` it refuses them all.
  """
  def thumbnail_service(config, reason \\ nil) do
    test = self()
    {:ok, listener} = :gen_tcp.listen(0, [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(listener)
    ExUnit.Callbacks.start_supervised!({Task, fn -> thumbnails(listener, test, reason) end})
    ExUnit.Callbacks.start_supervised!({Thumbnails, address: {127, 0, 0, 1}, port: port})
    Application.put_env(:gateway, :membership, Map.put(config, :media_socket, "/media"))
    Thumbnails.put_sides(true)
    ExUnit.Callbacks.on_exit(fn -> Thumbnails.put_sides(false) end)
  end

  defp thumbnails(listener, test, reason) do
    with {:ok, socket} <- :gen_tcp.accept(listener),
         :ok <- :gen_tcp.send(socket, ~s({"version":1,"status":"ready"})),
         {:ok, header} <- :gen_tcp.recv(socket, 0, 5_000),
         {:ok, image} <- :gen_tcp.recv(socket, 0, 5_000) do
      send(test, {:media, header, image})
      size = %{type: "image/png", width: 2, height: 3}
      made = %{version: 1, status: "ok", original: size, thumbnail: size, length: byte_size(@thumbnail)}

      frames =
        if reason,
          do: [Jason.encode!(%{version: 1, status: "refused", reason: reason})],
          else: [Jason.encode!(made), @thumbnail]

      for frame <- frames, do: :gen_tcp.send(socket, frame)
      :gen_tcp.recv(socket, 0, 1_000)
      :gen_tcp.close(socket)
      thumbnails(listener, test, reason)
    end
  end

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
