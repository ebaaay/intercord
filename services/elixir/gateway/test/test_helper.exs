# These need a real service, so .github/workflows/media.yml and sfu.yml run them.
services = [media_service: "INTERCORD_TEST_MEDIA_SOCKET", sfu_service: "INTERCORD_TEST_SFU"]
# A busy machine can need longer than the usual 100 ms to pass a message on.
ExUnit.start(assert_receive_timeout: 1_000, exclude: for({tag, name} <- services, System.get_env(name) == nil, do: tag))
