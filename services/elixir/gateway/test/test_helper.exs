# Needs the real thumbnail service, so .github/workflows/media.yml runs it.
exclude = if System.get_env("INTERCORD_TEST_MEDIA_SOCKET"), do: [], else: [:media_service]
ExUnit.start(exclude: exclude)
