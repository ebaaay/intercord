defmodule Intercord.Gateway.Retro do
  @moduledoc "Retro Games sample with a fixed roster and operator-configured permissions."

  alias Intercord.Gateway.{DiscordGuild, Endpoint, RoleConfig, Roles}

  @members [
    {"mina", "Mina", ["owner", "member"]},
    {"sol", "Solstice", ["moderator", "member"]},
    {"nico", "Nico", ["moderator", "member"]},
    {"kit", "kitkat", ["member"]},
    {"ren", "Ren", ["member"]},
    {"jules", "Jules", ["member"]},
    {"pax", "pixelpax", ["member"]},
    {"leo", "Leo", ["member"]},
    {"guest", "Lab guest", ["guest"]}
  ]

  @channels [
    {"announcements", "Start here", "Club news, tournaments and the monthly game pick."},
    {"introductions", "Start here", "Say hi and tell us which game got you hooked."},
    {"general", "Community", "What are you playing? Pull up a chair and join the conversation."},
    {"game-of-the-month", "Community", "This month we're playing OutRun. Share your best route."},
    {"high-scores", "Community", "Post a score with the game, platform and difficulty."},
    {"nintendo", "Platforms", "From the NES to the GameCube, including handhelds."},
    {"sega", "Platforms", "Master System, Mega Drive, Saturn and Dreamcast."},
    {"playstation", "Platforms", "PS1, PS2 and PSP discoveries and recommendations."},
    {"arcade", "Platforms", "Cabinets, local arcades and one-credit clears."},
    {"retro-pc", "Platforms", "DOS, Amiga and the early days of Windows gaming."},
    {"hardware", "Workshop", "Repairs, mods, displays and keeping old gear running."},
    {"collections", "Workshop", "Recent finds, shelf tours and preservation projects."}
  ]

  @conversations %{
    "announcements" => [
      {"mina",
       "Welcome to Retro Games! Drop your first console and a favorite game in #introductions."},
      {"sol", "OutRun won the vote by two points. Any port is welcome in #game-of-the-month."},
      {"mina", "Saturday's arcade meetup starts at 3 pm. The back row is on free play until 5!"}
    ],
    "introductions" => [
      {"jules",
       "Hi! I'm Jules. My first console was a secondhand SNES with a copy of Pilotwings."},
      {"kit", "how many times did you land in the water?"},
      {"jules", "Enough to know that splash sound by heart."},
      {"leo",
       "Hey all, Leo here. I collect big box PC games. Still looking for the original Loom."},
      {"sol", "Welcome in! We have a little DOS crew over in #retro-pc."}
    ],
    "general" => [
      {"ren", "Anyone else keep a notebook of passwords next to the TV?"},
      {"kit", "mine still has the level codes for Lemmings in my brother's handwriting"},
      {"mina", "I found a hand-drawn map of the Lost Woods inside an old manual last week."},
      {"mina", "Tiny arrows in pencil and a huge circle around the wrong exit."},
      {"pax", "That deserves a frame."},
      {"nico", "Speaking of maps, what are we playing on the big TV Saturday?"},
      {"jules", "Super Bomberman 2 if someone brings a multitap."},
      {"sol", "I can bring one and two controllers. Who has the other two?"},
      {"ren", "I've got them. One has a very enthusiastic turbo switch."},
      {"kit", "please let me have that one 😄"},
      {"leo", "Do we need another screen for people waiting between rounds?"},
      {"nico", "Good call. We could put a time trial on the spare CRT."},
      {"mina", "How about F-Zero? Mute City I, three attempts each, best lap goes on the board."},
      {"pax", "I'm in. Just spent my lunch break trying to beat my old time."},
      {"pax", "Turns out ten-year-old me was pretty fast."}
    ],
    "game-of-the-month" => [
      {"sol", "OutRun roll call! Which track are you picking on the radio?"},
      {"kit", "Magical Sound Shower. every single time."},
      {"ren", "Passing Breeze for me. Finally reached the windmills without hitting a truck."},
      {"mina", "Try the left fork at every split for a first clear. Then we can compare endings."}
    ],
    "high-scores" => [
      {"nico", "Galaga • arcade • default settings • 83,450"},
      {"pax", "You got the double ship past stage 8?"},
      {"nico", "Yep! Lost it about two seconds into stage 9 though."}
    ],
    "nintendo" => [
      {"jules", "Packing the GBA for a long train ride. What's a good puzzle game?"},
      {"ren", "Kuru Kuru Kururin. You steer a spinning stick through tiny mazes."},
      {"kit", "also great for passing the console back and forth trying to shave off a second"}
    ],
    "sega" => [
      {"ren", "My Dreamcast still thinks it's 1998 every time I turn it on."},
      {"leo", "Mine too. That date picker is practically part of the startup animation."},
      {"sol", "Perfect excuse for a launch day replay of Sonic Adventure."}
    ],
    "playstation" => [
      {"pax", "Found a memory card with my cousin's Gran Turismo garage intact."},
      {"nico", "What's in there?"},
      {"pax", "Six different colors of the same Skyline and one very tired Civic."}
    ],
    "arcade" => [
      {"mina", "The four-player cabinet by the window is finally back on the floor!"},
      {"jules", "Does the blue stick work now?"},
      {"mina", "All eight directions. I checked twice."}
    ],
    "retro-pc" => [
      {"leo", "Got the old 486 to boot. First order of business was the music in Tyrian."},
      {"kit", "i used to leave the jukebox open while doing homework"},
      {"leo", "The soundtrack still holds up. Next on the list is Jazz Jackrabbit."}
    ],
    "hardware" => [
      {"sol", "Any tricks for keeping track of screws when taking apart a handheld?"},
      {"jules", "I draw the shell on cardboard and push each screw through the matching spot."},
      {"sol", "Trying that tonight. Much better than my collection of tiny bowls."}
    ],
    "collections" => [
      {"kit", "thrift shop find of the day was a whole stack of game magazines from 1996"},
      {"ren", "Are the demo discs still in there?"},
      {"kit", "two of them! and a fold-out map that takes up the entire kitchen table"}
    ]
  }

  @history Map.new(@conversations, fn {channel, rows} ->
             messages =
               Enum.with_index(rows, fn {author, content}, index ->
                 time = DateTime.add(~U[2025-11-07 18:20:00Z], 68 * (index + 1), :second)

                 %{
                   id: "#{channel}-#{index + 1}",
                   authorId: author,
                   content: content,
                   createdAt: DateTime.to_iso8601(time)
                 }
               end)

             {channel, messages}
           end)

  def id, do: "0194ad36-298f-7b7a-aee5-a860e50fef23"
  def name, do: "Retro Games"
  def branding, do: %{version: 1, description: "A community for classic games, hardware and high scores.", icon: nil}

  def guild do
    host = Application.fetch_env!(:gateway, Endpoint)[:url][:host]
    DiscordGuild.new(host, id(), name())
  end

  def load!(path) do
    config = if path, do: RoleConfig.read!(path), else: %{}

    config
    |> RoleConfig.build!(@members, @channels)
    |> DiscordGuild.identify(guild())
  end

  def put_directory(directory) do
    public = for c <- directory.channels, Roles.allowed?(c.publicPermissions, :history), do: c
    {_, previous, revision, _} = :persistent_term.get(__MODULE__, {nil, nil, nil, nil})
    revision = if public == previous, do: revision, else: make_ref()
    :persistent_term.put(__MODULE__, {directory, public, revision, MapSet.new(public, & &1.id)})
  end

  def configured_directory, do: elem(:persistent_term.get(__MODULE__), 0)

  def public_index do
    {_, _, revision, channels} = :persistent_term.get(__MODULE__)
    {revision, channels}
  end

  def directory(latest \\ %{}) do
    {directory, public, _, _} = :persistent_term.get(__MODULE__)
    channels =
      for channel <- public do
        fixture = List.last(messages(channel.id))
        Map.put(channel, :latestMessageId, Map.get(latest, channel.id, fixture.id))
      end

    %{directory | channels: channels}
  end

  @doc "The channel with this `:id` or `:discordId`. One that guests cannot open does not exist for them."
  def channel(id, key \\ :id) do
    case Enum.find(configured_directory().channels, &(Map.fetch!(&1, key) == id)) do
      %{publicPermissions: bits} = channel ->
        if Roles.allowed?(bits, :history), do: {:ok, channel}, else: {:error, :unavailable_channel}

      nil ->
        {:error, :unavailable_channel}
    end
  end

  def authorize(id, action) do
    with {:ok, channel} <- channel(id) do
      writable = channel.type == "text" and Roles.allowed?(channel.guestPermissions, :send)
      if action == :history or (action == :send and writable), do: :ok, else: {:error, :forbidden}
    end
  end

  def messages(channel), do: Map.fetch!(@history, channel)
end
