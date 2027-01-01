defmodule Intercord.Gateway.LinkCards do
  @moduledoc """
  Gets the card of a link for a message that was just posted or edited.

  The storage worker says which link of the message to fetch, `LinkPreviews` has it
  fetched, and the worker keeps the card if the message still has that link. All of
  this comes after the answer to the author, who never waits for it. A card is a
  nicety: whatever goes wrong, or does not find a place here, leaves the plain link.

  A member has three messages here at most, one after another, and all members
  together sixteen. So nobody holds up the cards of others for long.

  Never log a link, a sign-in or anything from a page.
  """

  use GenServer

  alias Intercord.Gateway.{LinkPreviews, LiveFeed, MemberStore}

  # As in the worker. A larger one comes only from an older thumbnail service.
  @max_side 128
  @max_picture 70 * 1024

  @most 16
  @each 3

  def start_link(config), do: GenServer.start_link(__MODULE__, config, name: __MODULE__)

  @doc "Whether the operator lets this host contact linked sites, and the worker keeps cards."
  def on?(config), do: Map.get(config, :unfurl_socket) != nil and MemberStore.link_previews?() == true

  @doc "Look for a card in the background. `session` is the sign-in of the author."
  def want(config, channel, %{"id" => id, "authorId" => author, "content" => content}, session) do
    if on?(config) and String.contains?(content, "https://"),
      do: GenServer.cast(__MODULE__, {:want, %{author: author, message: id, channel: channel, session: session}})

    :ok
  end

  @impl true
  def init(config) do
    Process.flag(:trap_exit, true)
    {:ok, %{scope: {config.origin, config.community}, running: %{}, waiting: []}}
  end

  @impl true
  def handle_cast({:want, %{author: author} = job}, %{running: running, waiting: waiting} = state) do
    places = Map.values(running) ++ Enum.map(waiting, & &1.author)

    if length(places) < @most and Enum.count(places, &(&1 == author)) < @each,
      do: {:noreply, next(%{state | waiting: waiting ++ [job]})},
      else: {:noreply, state}
  end

  @impl true
  def handle_info({:EXIT, pid, _}, state),
    do: {:noreply, next(%{state | running: Map.delete(state.running, pid)})}

  def handle_info(_, state), do: {:noreply, state}

  # Every member whose last one has ended goes on.
  defp next(state) do
    busy = Map.values(state.running)

    case Enum.find(state.waiting, &(&1.author not in busy)) do
      nil ->
        state

      job ->
        pid = spawn_link(fn -> work(job, state.scope) end)
        next(%{state | running: Map.put(state.running, pid, job.author), waiting: List.delete(state.waiting, job)})
    end
  end

  defp work(%{author: author, channel: channel} = job, {origin, community}) do
    command = Map.take(job, [:channel, :message, :session])

    with {:ok, %{"url" => url}} <- MemberStore.request(Map.put(command, :op, "embed_wanted")),
         {:ok, preview} <- LinkPreviews.fetch(url, author),
         texts = %{title: preview.title, description: preview.description, site: preview.site_name},
         texts when texts != %{} <- Map.reject(texts, fn {_, text} -> is_nil(text) end),
         card = command |> Map.merge(texts) |> Map.merge(picture(preview.image)) |> Map.merge(%{op: "embed_set", url: url}),
         result when result in [{:ok, %{"stored" => true}}, {:error, 503}] <- MemberStore.request(card) do
      # After an unclear answer the card may be there, so clients look again.
      LiveFeed.publish_message(origin, community, channel, :update)
    end
  end

  defp picture(%{width: width, height: height, bytes: bytes})
       when width <= @max_side and height <= @max_side and byte_size(bytes) <= @max_picture,
       do: %{image: %{data: Base.encode64(bytes)}}

  defp picture(_), do: %{}
end
