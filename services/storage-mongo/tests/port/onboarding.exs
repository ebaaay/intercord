# Run by onboarding_answers.rs: the gateway on a real port, the worker and MongoDB.
import ExUnit.Assertions
alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore, ReadFeed, UploadSlots, VoiceLeases}

[worker, file] = System.argv()

%{"enter" => enter, "late" => late, "back" => back, "again" => again, "tokens" => tokens, "guild" => guild, "channels" => ids, "new" => new} =
  file |> File.read!() |> Jason.decode!()

origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
config = %{executable: worker, origin: origin, community: community, voice_enabled: false, issuer: "https://id.intercord.test",
  slug: "retro", old_slugs: [], key: :crypto.strong_rand_bytes(32)}
Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
Mix.ensure_application!(:inets)
{:ok, _} = Application.ensure_all_started(:inets)
{:ok, _} = Supervisor.start_link([VoiceLeases, ReadFeed, UploadSlots, LiveFeed], strategy: :one_for_one)
{:ok, server} = Bandit.start_link(plug: MemberGateway, port: 0, ip: {127, 0, 0, 1}, startup_log: false)
{:ok, {_, port}} = ThousandIsland.listener_info(server)

start = fn commands ->
  {:ok, store} = MemberStore.start_link(config)
  ready = fn ready, n ->
    if MemberStore.onboarding?() != true do
      assert n > 0
      Process.sleep(100)
      ready.(ready, n - 1)
    end
  end
  ready.(ready, 100)
  for one <- commands, do: assert({:ok, %{"active" => true}} = MemberStore.request(one))
  store
end

send_to = fn method, path, name, body ->
  headers = [
    {~c"host", origin |> URI.parse() |> Map.fetch!(:host) |> to_charlist()},
    {~c"x-forwarded-proto", ~c"https"}
  ]
  headers = if name, do: [{~c"authorization", ~c"Bearer " ++ to_charlist(tokens[name])} | headers], else: headers
  url = ~c"http://127.0.0.1:#{port}#{path}"
  request = if body, do: {url, headers, ~c"application/json", Jason.encode!(body)}, else: {url, headers}
  {:ok, {{_, status, _}, _, answer}} = :httpc.request(method, request, [timeout: 15_000], body_format: :binary)
  {status, if(answer == "", do: nil, else: Jason.decode!(answer))}
end

questions = "/api/v10/guilds/#{guild}/onboarding"
mine = questions <> "-responses"
open = Enum.map(~w(general one two three help news talk), &ids[&1])
store = start.(enter)

{200, metadata} = send_to.(:get, "/v1/communities/" <> community, nil, nil)
assert metadata["memberOnboarding"] == %{"version" => 1}
assert metadata["memberDiscordApi"]["guildId"] == guild

told = fn expected ->
  :sys.get_state(LiveFeed)
  found = receive do: ({:live, %{kind: "update"} = notice} -> notice), after: (0 -> nil)
  assert (found != nil) == expected, inspect(found)
  # Nothing of the questions or answers is in it.
  refute inspect(found) =~ ~r/Games|#{ids["games"]}/
end
{:ok, _, _} = LiveFeed.subscribe_catalog(origin, community, nil)

option = fn title, channels -> %{title: title, channel_ids: Enum.map(channels, &ids[&1])} end
play = %{type: 0, title: "What do you like?", single_select: false, required: true, in_onboarding: true,
  options: [Map.put(option.("Games", ["games"]), :emoji_name, "🎮"), option.("Art", ["art"])]}

# Without one of the rights, in Discord's words. Nothing is saved.
for who <- ~w(bob gil rob) do
  assert {403, %{"code" => 50013, "message" => "Missing Permissions"}} = send_to.(:put, questions, who, %{enabled: false})
end
assert {400, %{"code" => 350_000}} = send_to.(:put, questions, "ann", %{enabled: true, default_channel_ids: tl(open)})
# A hidden channel is refused as one that does not exist.
hidden = send_to.(:put, questions, "ann", %{default_channel_ids: [ids["secret"]]})
assert {400, %{"code" => 50035}} = hidden
assert hidden == send_to.(:put, questions, "ann", %{default_channel_ids: ["7"]})
assert {200, %{"enabled" => false, "intercord_revision" => 0}} = send_to.(:get, questions, "ann", nil)
told.(false)

setup = %{enabled: true, default_channel_ids: open, prompts: [play]}
{200, saved} = send_to.(:put, questions, "ann", setup)
told.(true)
assert %{"enabled" => true, "below_requirements" => false, "intercord_revision" => 1, "mode" => 0} = saved
# The same once more keeps every ID and tells nobody.
assert send_to.(:put, questions, "ann", setup) == {200, saved}
told.(false)
assert {409, _} = send_to.(:put, questions, "ann", Map.put(setup, :intercord_revision, 0))
{200, seen} = send_to.(:get, questions, "bob", nil)
assert seen == Map.delete(saved, "below_requirements")
[%{"options" => [games, art]}] = seen["prompts"]
assert games["emoji"] == %{"id" => nil, "name" => "🎮", "animated" => false}

# Bob was there before. Who joins now is asked.
assert {200, %{"pending" => false, "channel_ids" => nil}} = send_to.(:get, mine, "bob", nil)
for one <- late, do: assert({:ok, _} = MemberStore.request(one))
{200, first} = send_to.(:get, mine, "new", nil)
assert %{"pending" => true, "revision" => 0, "onboarding_revision" => 1} = first
assert Enum.sort(first["channel_ids"]) == Enum.sort(open)
wishes = Map.take(first, ~w(onboarding_responses added_channel_ids removed_channel_ids show_all_channels revision onboarding_revision))
assert {400, _} = send_to.(:put, mine, "new", wishes)
unseen = send_to.(:put, mine, "new", %{wishes | "onboarding_responses" => [games["id"]], "added_channel_ids" => [ids["secret"]]})
assert {400, _} = unseen
assert unseen == send_to.(:put, mine, "new", %{wishes | "onboarding_responses" => [games["id"]], "added_channel_ids" => ["7"]})

{200, before} = send_to.(:get, "/v1/communities/" <> community <> "/channels", "new", nil)
chosen = %{wishes | "onboarding_responses" => [games["id"]], "removed_channel_ids" => [ids["news"]]}
{200, done} = send_to.(:put, mine, "new", chosen)
assert %{"pending" => false, "revision" => 1} = done
assert Enum.sort(done["channel_ids"]) == Enum.sort([ids["games"] | open] -- [ids["news"]])
assert send_to.(:put, mine, "new", chosen) == {200, done}
assert {409, _} = send_to.(:put, mine, "new", %{chosen | "onboarding_responses" => [art["id"]]})
# What they may read is as before, and nobody else heard of it.
assert {200, ^before} = send_to.(:get, "/v1/communities/" <> community <> "/channels", "new", nil)
told.(false)

# After a restart of the gateway's store and the worker, with a new sign-in.
GenServer.stop(store)
start.(again)
assert send_to.(:get, mine, "new-2", nil) == {200, done}

# Kicked and back: nothing is left, and they are asked again.
kick = %{target: new, target_generation: 1, request_id: "k"}
assert {200, _} = send_to.(:post, "/v1/communities/" <> community <> "/moderation/kicks", "owner-2", kick)
assert {401, _} = send_to.(:get, mine, "new-2", nil)
for one <- back, do: assert({:ok, _} = MemberStore.request(one))
assert {200, %{"pending" => true, "revision" => 0, "onboarding_responses" => []}} = send_to.(:get, mine, "new-3", nil)

# A default channel is deleted: off for members, and only the editor sees why.
gone = %{name: "one", request_id: "d"}
assert {200, _} = send_to.(:post, "/v1/communities/" <> community <> "/channel-settings/one/delete", "owner-2", gone)
assert {200, %{"enabled" => false, "prompts" => [], "default_channel_ids" => []}} = send_to.(:get, questions, "new-3", nil)
assert {200, %{"enabled" => false, "pending" => false, "channel_ids" => nil}} = send_to.(:get, mine, "new-3", nil)
assert {200, %{"enabled" => true, "below_requirements" => true}} = send_to.(:get, questions, "owner-2", nil)
assert {400, %{"code" => 350_001}} = send_to.(:put, questions, "owner-2", %{prompts: []})
