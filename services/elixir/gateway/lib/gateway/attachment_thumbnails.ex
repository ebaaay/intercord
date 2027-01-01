defmodule Intercord.Gateway.AttachmentThumbnails do
  @moduledoc """
  Thumbnails of attachments, made on demand and kept in memory.

  This knows nothing about access. Call `get/2` only with an attachment that the
  worker has just returned for this member, also if its thumbnail is here already.

  The key is the SHA-256 of the file, so the same picture is made once for all who
  may see it. Refusals are kept too, or an image that the service cannot handle
  would cost its time at every view. Over the limit, the one that nobody asked for
  the longest goes first.
  """

  use GenServer

  alias Intercord.Gateway.Thumbnails

  @types ["image/png", "image/jpeg", "image/webp"]
  # Together at most eight seconds. See `Member.Attachments`.
  @limits %{turn_ms: 2_000, accept_ms: 2_000, result_ms: 4_000}
  @max_bytes 16 * 1024 * 1024
  # What an entry counts besides its picture, more than it takes.
  @entry_bytes 1_024
  # An image without a result gets one more try, after this time.
  @retry_ms 300_000
  @busy_ms 2_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc """
  The type and bytes of the thumbnail.

    * 415: the attachment is not a PNG, JPEG or WebP.
    * 422: the service cannot make one of this image.
    * `:rate_limited`: too many wait, or this member waits already.
    * 503: the service does not answer.
  """
  def get(%{"contentType" => type}, _) when type not in @types, do: {:error, 415}
  def get(%{"sha256" => digest} = attachment, member), do: find(digest) || make(attachment, member)

  defp make(%{"sha256" => digest, "data" => data}, member) do
    case Base.decode64(data) do
      {:ok, bytes} ->
        # While this waits, it must not also hold the encoded file.
        :erlang.garbage_collect()

        # Whoever was ahead may have asked for the same picture, so look again when
        # the turn comes, and keep the answer before it ends.
        turn = fn ask -> find(digest) || settle(digest, ask.()) end

        # A place of its own, so that a member who looks at pictures can still
        # change the one of the community.
        case Thumbnails.make(bytes, {:attachment, member}, @limits, turn) do
          {:error, :busy} -> find(digest) || {:error, {:rate_limited, @busy_ms, false}}
          {:error, :unavailable} -> {:error, 503}
          {:error, {:refused, _}} -> {:error, 422}
          answer -> answer
        end

      :error ->
        {:error, 503}
    end
  end

  defp settle(digest, {:ok, %{type: type, bytes: thumbnail}}) do
    picture = {:ok, {type, :binary.copy(thumbnail)}}
    keep(digest, picture)
    picture
  end

  defp settle(digest, {:error, {:refused, _}}) do
    keep(digest, {:error, 422})
    {:error, 422}
  end

  defp settle(digest, {:error, :no_result}) do
    keep(digest, :no_result)
    {:error, 422}
  end

  defp settle(_, {:error, :unavailable} = error), do: error

  # Without this process every thumbnail is made again.
  defp find(digest), do: call({:find, digest}, nil)
  defp keep(digest, answer), do: call({:keep, digest, answer}, :ok)

  defp call(message, otherwise) do
    GenServer.call(__MODULE__, message)
  catch
    :exit, _ -> otherwise
  end

  # `entries` has the answer, its size and when it was last used.
  @impl true
  def init(opts) do
    {:ok,
     %{
       entries: %{},
       bytes: 0,
       max_bytes: Keyword.get(opts, :max_bytes, @max_bytes),
       retry_ms: Keyword.get(opts, :retry_ms, @retry_ms)
     }}
  end

  @impl true
  def handle_call({:find, digest}, _, state) do
    case state.entries do
      %{^digest => {answer, size, _}} ->
        {:reply, known(answer), put_in(state.entries[digest], {answer, size, used()})}

      _ ->
        {:reply, nil, state}
    end
  end

  def handle_call({:keep, digest, :no_result}, _, state) do
    # An entry that is still here is the first try.
    answer =
      if is_map_key(state.entries, digest),
        do: {:error, 422},
        else: {:retry, now() + state.retry_ms}

    {:reply, :ok, put(state, digest, answer)}
  end

  def handle_call({:keep, digest, answer}, _, state), do: {:reply, :ok, put(state, digest, answer)}

  defp known({:retry, at}), do: if(now() < at, do: {:error, 422})
  defp known(answer), do: answer

  defp put(state, digest, answer) do
    state = drop(state, digest)
    size = size(answer) + @entry_bytes
    entries = Map.put(state.entries, digest, {answer, size, used()})
    trim(%{state | entries: entries, bytes: state.bytes + size})
  end

  defp trim(%{bytes: bytes, max_bytes: most} = state) when bytes <= most, do: state

  defp trim(state) do
    {oldest, _} = Enum.min_by(state.entries, fn {_, {_, _, used}} -> used end)
    state |> drop(oldest) |> trim()
  end

  defp drop(state, digest) do
    case Map.pop(state.entries, digest) do
      {nil, _} -> state
      {{_, size, _}, entries} -> %{state | entries: entries, bytes: state.bytes - size}
    end
  end

  defp size({:ok, {_, bytes}}), do: byte_size(bytes)
  defp size(_), do: 0

  defp used, do: System.unique_integer([:monotonic])
  defp now, do: System.monotonic_time(:millisecond)
end
