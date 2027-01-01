defmodule Intercord.Gateway.ThumbnailsServiceTest do
  @moduledoc """
  Against the real `intercord-media` unit. Set INTERCORD_TEST_MEDIA_SOCKET to
  its socket and INTERCORD_TEST_MEDIA_SAMPLES to the images that `write_samples`
  in services/media/tests/thumbnail.rs makes.
  """
  use ExUnit.Case

  alias Intercord.Gateway.Thumbnails

  @moduletag :media_service
  @moduletag timeout: 120_000

  setup do
    path = System.fetch_env!("INTERCORD_TEST_MEDIA_SOCKET")
    start_supervised!({Thumbnails, address: {:local, path}, port: 0})
    samples = System.fetch_env!("INTERCORD_TEST_MEDIA_SAMPLES")
    {:ok, sample: &File.read!(Path.join(samples, &1))}
  end

  test "makes thumbnails and survives an image that ends the service", %{sample: sample} do
    assert {:ok, photo} = Thumbnails.make(sample.("photo.jpg"), "m")

    assert %{
             type: "image/jpeg",
             width: 384,
             height: 512,
             original: %{type: "image/jpeg", width: 3420, height: 4560}
           } = photo

    refute photo.bytes =~ "Exif"
    assert {:ok, %{type: "image/png"}} = Thumbnails.make(sample.("clear.webp"), "m")
    assert Thumbnails.make("GIF89a", "m") == {:error, {:refused, :unsupported_type}}
    assert Thumbnails.make(sample.("tables.webp"), "m") == {:error, :no_result}
    assert {:ok, ^photo} = Thumbnails.make(sample.("photo.jpg"), "m")
  end

  test "makes a still picture as small as asked", %{sample: sample} do
    on_exit(fn -> Thumbnails.put_sides(false) end)
    probe = start_supervised!({Intercord.Gateway.ThumbnailSides, "the one from above"})
    :sys.get_state(probe)
    assert Thumbnails.sides?()
    assert {:ok, %{width: 96, height: 128}} = Thumbnails.make(sample.("photo.jpg"), "m", %{side: 128})
    assert Thumbnails.make(sample.("animated.webp"), "m", %{side: 128}) == {:error, {:refused, :animated}}
    assert {:ok, _} = Thumbnails.make(sample.("animated.webp"), "m")
  end

  test "serves nine callers in turn, one connection at a time", %{sample: sample} do
    photo = sample.("photo.jpg")
    tasks = for n <- 1..9, do: Task.async(fn -> Thumbnails.make(photo, n) end)
    for result <- Task.await_many(tasks, 60_000), do: assert({:ok, _} = result)
  end

  test "waits for a place that someone else holds", %{sample: sample} do
    other = hold(System.fetch_env!("INTERCORD_TEST_MEDIA_SOCKET"))
    # The service ends that connection by itself after ten seconds.
    started = System.monotonic_time(:millisecond)
    assert {:ok, _} = Thumbnails.make(sample.("clear.png"), "m")
    assert System.monotonic_time(:millisecond) - started > 5_000
    :gen_tcp.close(other)
  end

  # The process of the test before may not have left yet.
  defp hold(path) do
    {:ok, socket} = :gen_tcp.connect({:local, path}, 0, [:binary, packet: 4, active: false])

    case :gen_tcp.recv(socket, 0, 5_000) do
      {:ok, _} ->
        socket

      {:error, :closed} ->
        Process.sleep(100)
        hold(path)
    end
  end
end
