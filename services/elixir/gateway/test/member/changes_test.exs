defmodule Intercord.Gateway.Member.ChangesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{MemberGateway, VoiceLeases}

  # Whether voice seats end when the worker's answer is lost. Use :ends_voice
  # for a route that can take rights from a member.
  @expected [
    {"POST", {:community, "/membership/resume"}, :keeps_voice},
    {"POST", {:community, "/membership/join"}, :keeps_voice},
    {"DELETE", {:community, "/membership/session"}, :keeps_voice},
    {"DELETE", {:community, "/membership"}, :ends_voice},
    {"PUT", {:community, "/channels"}, :ends_voice},
    {"PUT", {:community, "/roles"}, :ends_voice},
    {"POST", {:community, "/moderation/timeouts"}, :ends_voice},
    {"POST", {:community, "/moderation/kicks"}, :ends_voice},
    {"POST", {:community, "/ownership/transfer"}, :ends_voice},
    {"POST", {:community, "/ownership/consent"}, :keeps_voice},
    {"POST", {:community, "/invites"}, :keeps_voice},
    {"POST", {:community, "/invites/revoke"}, :keeps_voice},
    {"POST", {:community, "/attachments"}, :keeps_voice},
    {"POST", {:community, "/forums/:id/threads"}, :keeps_voice},
    {"POST", {:community, "/threads/:id/messages"}, :keeps_voice},
    {"PATCH", {:community, "/threads/:id"}, :keeps_voice},
    {"POST", "/v1/channels/:id/messages", :keeps_voice},
    {"POST", {:community, "/voice/admit"}, :keeps_voice},
    {"POST", {:community, "/voice/grant"}, :keeps_voice},
    {"POST", {:community, "/voice/renew"}, :keeps_voice},
    {"DELETE", {:community, "/voice/lease"}, :keeps_voice}
  ]

  # Found by their behaviour, so a new feature file cannot be left out.
  defp listed do
    features =
      for module <- Application.spec(:gateway, :modules),
          Code.ensure_loaded!(module),
          MemberGateway in Keyword.get(module.module_info(:attributes), :behaviour, []),
          do: module

    assert length(features) >= 8
    MemberGateway.membership_changes() ++ Enum.flat_map(features, & &1.changes())
  end

  defp url({:community, path}), do: community() <> url(path)
  defp url(path), do: String.replace(path, ":id", "thread-1")

  defp send_empty(conn, method, route),
    do: dispatch(conn, @endpoint, method, url(route), if(method == "DELETE", do: nil, else: "{}"))

  test "every route that is not a GET says whether it ends voice seats" do
    assert Enum.sort(listed()) == Enum.sort(@expected)

    # The route exists and is reached: it refuses a missing session or proof.
    for {method, route, _} <- listed() do
      assert send_empty(request(), method, route).status in [401, 422], "#{method} #{inspect(route)}"
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a method that a feature does not list is refused before the store is asked" do
    known = for {method, route, _} <- listed(), do: {method, route}

    for {_, route} <- known,
        method <- ~w(HEAD OPTIONS POST PUT PATCH DELETE),
        {method, route} not in known do
      assert send_empty(auth(random()), method, route).status == 404, "#{method} #{inspect(route)}"
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a lost answer to leaving ends voice seats, to a consent or a message it does not" do
    member = "m_" <> random()

    for {method, route, body, answers, left} <- [
          {"DELETE", {:community, "/membership"}, nil, [], 0},
          {"POST", {:community, "/ownership/consent"}, %{revision: 1}, [], 1},
          {"POST", "/v1/channels/:id/messages", %{nonce: "n", content: "Hi"}, [active(member)], 1}
        ] do
      scope = {"https://intercord.test", id()}
      :ok = VoiceLeases.revoke_scope(scope)
      {:ok, reservation} = VoiceLeases.reserve(scope, "another session")

      {:ok, _} =
        VoiceLeases.admit(reservation, %{
          member: member,
          generation: 1,
          channel: "voice",
          seat: "listen",
          session_expires: System.system_time(:millisecond) + 60_000
        })

      task =
        Task.async(fn ->
          dispatch(auth(random()), @endpoint, method, url(route), body && Jason.encode!(body))
        end)

      for reply <- answers do
        {from, %{"op" => "auth"}} = command()
        respond(from, reply)
      end

      {from, _} = command()
      GenServer.reply(from, nil)
      assert Task.await(task).status == 503
      {:ok, %{seats: seats}, _} = VoiceLeases.subscribe(scope)
      assert length(seats) == left, "#{method} #{inspect(route)}"
    end
  end
end
