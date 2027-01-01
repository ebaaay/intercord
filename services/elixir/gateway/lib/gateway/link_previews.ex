defmodule Intercord.Gateway.LinkPreviews do
  @moduledoc """
  Asks the separate `intercord-unfurl` service for the preview of one link. See
  services/unfurl/README.md.

  The linked site sees the host's address, so this is off without an address of
  the service. Three links are fetched at once, and eight more can wait. Each
  caller has one place at most, and four new links in a minute. Whoever asks for a
  link that is on its way waits for the same answer. Answers stay in memory for a
  while, so a link that is posted often reaches its site once.

  Never log a link or anything from a page.
  """

  use GenServer
  require Logger

  alias Intercord.Gateway.Member.CommunityText
  alias Intercord.Gateway.Thumbnails

  @max_url 2048
  @max_request 4096
  # All text at its limits, with four bytes for each character, fits.
  @max_answer 4096
  @max_image 2 * 1024 * 1024
  @max_title 256
  @max_description 512
  @max_site_name 100
  @images ["image/jpeg", "image/png", "image/webp"]
  @reasons ~w(invalid_request url_refused dns_failed address_refused connect_failed tls_failed) ++
             ~w(too_many_redirects http_status response_refused timeout nothing_found)

  # The service takes four. One is left for a request that was given up.
  @at_once 3
  @waiting 8
  @defaults %{
    address: nil,
    port: 0,
    # For one of the three places.
    turn_ms: 8_000,
    # For everything after that. The service itself ends after ten seconds.
    work_ms: 12_000,
    # New links of one caller in this time. The host must not become a way to
    # send many requests to a site.
    links: 4,
    links_ms: 60_000,
    kept_ms: 60 * 60_000,
    failed_ms: 5 * 60_000,
    kept: 256,
    kept_bytes: 8 * 1024 * 1024
  }

  @type preview :: %{
          title: String.t() | nil,
          description: String.t() | nil,
          site_name: String.t() | nil,
          image: Thumbnails.thumbnail() | nil
        }

  @doc """
  `address` and `port` as in `:gen_tcp.connect/3`, so `{:local, path}` and 0 for
  the service. Without an address every call is `:unavailable`.
  """
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc """
  Get the preview of a link. `caller` is any term that stands for the one who
  asks, such as a member. The text is plain and can still contain a lie. The
  image is a thumbnail that `Thumbnails` made, never the site's own bytes.

    * `:refused`: no preview. Final for whoever asked. The site may only have been
      down, so the link is fetched again when someone asks after five minutes.
    * `:busy`: too many wait, or this caller has a place already or asked for too
      many links. Or the page has only an image, and there is no thumbnail of it
      now. Try later.
    * `:unavailable`: no service, or it gave no proper answer.
  """
  @spec fetch(term(), term()) :: {:ok, preview()} | {:error, :refused | :busy | :unavailable}
  def fetch(url, caller) do
    if link?(url),
      do: GenServer.call(__MODULE__, {:fetch, url, caller}, :infinity),
      else: {:error, :refused}
  catch
    :exit, _ -> {:error, :unavailable}
  end

  # The rules of the service, as far as they need no address parser. It checks
  # the link again, and turns down every other spelling of an IP address.
  defp link?(url) when is_binary(url) and byte_size(url) <= @max_url do
    with true <- String.valid?(url) and not Regex.match?(~r/[\p{Cc} ]/u, url),
         [_, host] <- Regex.run(~r{\Ahttps://([^/?#\\@:\[\]]+)(?::443)?(?:[/?#\\]|\z)}iu, url) do
      String.contains?(host, ".") and
        not Regex.match?(~r/\.(?:|localhost|[0-9]+|0x[0-9a-f]*)\z/i, host) and
        byte_size(request(url)) <= @max_request
    else
      _ -> false
    end
  end

  defp link?(_), do: false

  defp request(url), do: Jason.encode!(%{version: 1, url: url})

  # The queue. A job is one link with everyone who waits for it. The process
  # that fetches it is linked, so that it ends with this one.

  @impl true
  def init(opts) do
    Process.flag(:trap_exit, true)
    {:ok, %{config: Map.merge(@defaults, Map.new(opts)), jobs: [], kept: %{}, asked: [], away: false}}
  end

  @impl true
  def handle_call(_, _from, %{config: %{address: nil}} = state),
    do: {:reply, {:error, :unavailable}, state}

  def handle_call({:fetch, url, caller}, {pid, _} = from, state) do
    kept = state.kept[url]
    job = Enum.find(state.jobs, &(&1.url == url))

    cond do
      kept && elem(kept, 0) > now() ->
        {:reply, elem(kept, 1), state}

      Enum.any?(state.jobs, fn job -> Enum.any?(job.places, &(&1.caller == caller)) end) ->
        {:reply, {:error, :busy}, state}

      job ->
        place = place(caller, from, pid)
        {:noreply, put(state, %{job | places: job.places ++ [place]})}

      Enum.count(state.jobs, &(&1.task == nil)) >= @waiting ->
        {:reply, {:error, :busy}, state}

      Enum.count(recent(state), &(elem(&1, 0) == caller)) >= state.config.links ->
        {:reply, {:error, :busy}, state}

      true ->
        id = make_ref()
        timer = Process.send_after(self(), {:too_late, id}, state.config.turn_ms)
        # A copy, because the link can be a small part of a large message.
        url = :binary.copy(url)
        job = %{id: id, url: url, places: [place(caller, from, pid)], timer: timer, task: nil}
        asked = [{caller, now()} | recent(state)]
        {:noreply, next(%{state | jobs: state.jobs ++ [job], asked: asked})}
    end
  end

  @impl true
  def handle_info({ref, {result, keep_ms}}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, done(state, ref, result, keep_ms)}
  end

  def handle_info({:DOWN, ref, _, _, _}, state) do
    if Enum.any?(state.jobs, &(&1.task == ref)),
      do: {:noreply, done(state, ref, {:error, :unavailable}, state.config.failed_ms)},
      else: {:noreply, leave(state, ref)}
  end

  def handle_info({:too_late, id}, state) do
    {late, jobs} = Enum.split_with(state.jobs, &(&1.id == id and &1.task == nil))
    for job <- late, do: answer_all(job, {:error, :busy})
    {:noreply, %{state | jobs: jobs}}
  end

  def handle_info(_, state), do: {:noreply, state}

  # Who asked for a new link lately. The time and the places keep this short.
  defp recent(%{asked: asked, config: config}) do
    since = now() - config.links_ms
    Enum.take_while(asked, fn {_, at} -> at > since end)
  end

  defp place(caller, from, pid), do: %{caller: caller, from: from, monitor: Process.monitor(pid)}

  defp put(state, job),
    do: %{state | jobs: Enum.map(state.jobs, &if(&1.id == job.id, do: job, else: &1))}

  # Whoever goes away while the site is being asked keeps the place until the
  # answer. Otherwise one member could ask for many links by hanging up.
  defp leave(state, monitor) do
    jobs =
      Enum.flat_map(state.jobs, fn job ->
        places = Enum.reject(job.places, &(&1.monitor == monitor))

        cond do
          job.task != nil or places == job.places ->
            [job]

          places == [] ->
            Process.cancel_timer(job.timer)
            []

          true ->
            [%{job | places: places}]
        end
      end)

    %{state | jobs: jobs}
  end

  defp next(%{config: config} = state) do
    job = Enum.find(state.jobs, &(&1.task == nil))

    if job && Enum.count(state.jobs, & &1.task) < @at_once do
      Process.cancel_timer(job.timer)
      %{url: url, places: [%{caller: caller} | _]} = job
      task = Task.async(fn -> work(url, caller, config) end)
      next(put(state, %{job | task: task.ref}))
    else
      state
    end
  end

  defp done(state, ref, result, keep_ms) do
    {[job], jobs} = Enum.split_with(state.jobs, &(&1.task == ref))
    answer_all(job, result)
    away = result == {:error, :unavailable}
    if away and not state.away, do: Logger.warning("The link preview service does not answer")
    if state.away and not away, do: Logger.info("The link preview service answers again")
    next(%{state | jobs: jobs, away: away, kept: keep(state, job.url, result, keep_ms)})
  end

  defp answer_all(job, result) do
    for place <- job.places do
      Process.demonitor(place.monitor, [:flush])
      GenServer.reply(place.from, result)
    end
  end

  defp keep(state, _, _, 0), do: state.kept

  defp keep(state, url, result, keep_ms) do
    now = now()

    state.kept
    |> Map.reject(fn {_, {until, _}} -> until <= now end)
    |> Map.put(url, {now + keep_ms, result})
    |> trim(state.config)
  end

  # What would end first goes first.
  defp trim(kept, config) do
    bytes = for {_, {_, {:ok, %{image: %{bytes: bytes}}}}} <- kept, do: byte_size(bytes)

    if map_size(kept) > config.kept or Enum.sum(bytes) > config.kept_bytes do
      {url, _} = Enum.min_by(kept, fn {_, {until, _}} -> until end)
      trim(Map.delete(kept, url), config)
    else
      kept
    end
  end

  # One request. Gives the result and for how long to keep it.

  defp work(url, caller, config) do
    deadline = now() + config.work_ms

    options = [
      :binary,
      packet: 4,
      packet_size: @max_answer,
      active: false,
      send_timeout: config.work_ms,
      send_timeout_close: true
    ]

    case :gen_tcp.connect(config.address, config.port, options, config.work_ms) do
      {:ok, socket} ->
        answer =
          try do
            ask(socket, url, deadline)
          after
            :gen_tcp.close(socket)
          end

        case answer do
          {:ok, text, image} -> finish(text, image, caller, deadline, config)
          {:error, _} = error -> {error, config.failed_ms}
        end

      # Not installed, not running, or its backlog is full. No site was asked, so
      # nothing is kept. A connection that systemd closes, because four are open,
      # is a failure above: a page that ends the service looks the same.
      {:error, _} ->
        {{:error, :unavailable}, 0}
    end
  end

  defp ask(socket, url, deadline) do
    with :ok <- :gen_tcp.send(socket, request(url)),
         {:ok, frame} <- :gen_tcp.recv(socket, 0, remaining(deadline)),
         {:ok, %{"version" => 1} = answer} when map_size(answer) == 3 <- Jason.decode(frame) do
      case answer do
        %{"status" => "refused", "reason" => reason} when reason in @reasons ->
          {:error, :refused}

        %{"status" => "ok", "untrusted" => untrusted} ->
          preview(socket, untrusted, deadline)

        _ ->
          {:error, :unavailable}
      end
    else
      _ -> {:error, :unavailable}
    end
  end

  # The process that read a hostile page could say anything here.
  defp preview(
         socket,
         %{"title" => title, "description" => description, "siteName" => name, "image" => image} =
           untrusted,
         deadline
       )
       when map_size(untrusted) == 4 and (is_nil(title) or is_binary(title)) and
              (is_nil(description) or is_binary(description)) and
              (is_nil(name) or is_binary(name)) do
    with {:ok, bytes} <- image(socket, image, deadline) do
      text = %{
        title: text(title, @max_title),
        description: text(description, @max_description),
        site_name: text(name, @max_site_name)
      }

      {:ok, text, bytes}
    end
  end

  defp preview(_, _, _), do: {:error, :unavailable}

  defp image(_, nil, _), do: {:ok, nil}

  defp image(socket, %{"type" => type, "length" => length} = image, deadline)
       when map_size(image) == 2 and type in @images and length in 1..@max_image do
    with :ok <- :inet.setopts(socket, packet_size: length),
         {:ok, bytes} when byte_size(bytes) == length <-
           :gen_tcp.recv(socket, 0, remaining(deadline)) do
      {:ok, bytes}
    else
      _ -> {:error, :unavailable}
    end
  end

  defp image(_, _, _), do: {:error, :unavailable}

  # The service has cleaned the text. What still breaks the rules is left out.
  defp text(value, max), do: if(CommunityText.showable?(value, max), do: String.trim(value))

  defp finish(text, bytes, caller, deadline, config) do
    {image, final} = thumbnail(bytes, caller, deadline)

    cond do
      image || Enum.any?(Map.values(text)) ->
        {{:ok, Map.put(text, :image, image)}, if(final, do: config.kept_ms, else: config.failed_ms)}

      final ->
        {{:error, :refused}, config.failed_ms}

      true ->
        {{:error, :busy}, config.failed_ms}
    end
  end

  # The thumbnail, and whether another try would give the same.
  defp thumbnail(nil, _, _), do: {nil, true}

  # A place of its own, so that a link does not take the member's place. A card
  # shows a small one, and only a service from before that makes it larger.
  defp thumbnail(bytes, caller, deadline) do
    limits = if Thumbnails.sides?(), do: %{priority: :low, side: 128}, else: %{priority: :low}
    task = Task.async(fn -> Thumbnails.make(bytes, {__MODULE__, caller}, limits) end)

    case Task.yield(task, remaining(deadline)) || Task.shutdown(task, :brutal_kill) do
      {:ok, {:ok, thumbnail}} -> {thumbnail, true}
      {:ok, {:error, {:refused, _}}} -> {nil, true}
      _ -> {nil, false}
    end
  end

  defp remaining(deadline), do: max(deadline - now(), 0)
  defp now, do: System.monotonic_time(:millisecond)
end
