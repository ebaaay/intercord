# These need a real service, so .github/workflows/media.yml and sfu.yml run them.
services = [media_service: "INTERCORD_TEST_MEDIA_SOCKET", sfu_service: "INTERCORD_TEST_SFU"]
ExUnit.start(exclude: for({tag, name} <- services, System.get_env(name) == nil, do: tag))
