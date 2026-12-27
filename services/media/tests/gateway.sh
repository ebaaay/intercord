#!/bin/bash
# Installs the unit with the commands in README.md, then asks it for thumbnails through the
# gateway's own code. Needs sudo and leaves the unit behind, so it is for a CI machine only.
set -euo pipefail
cd "$(dirname "$0")/../../.."
samples=$(mktemp -d)
(
  cd services/media
  cargo build --locked --release
  MEDIA_LARGE=$samples cargo test --locked --release --test thumbnail -- --ignored write_samples
)
sed -n '/^groupadd/,/^systemctl daemon-reload/p' services/media/README.md | sudo bash -eux
sudo systemctl start intercord-media.socket
sudo usermod -aG intercord "$(id -un)"
export INTERCORD_TEST_MEDIA_SOCKET=/run/intercord-media.sock INTERCORD_TEST_MEDIA_SAMPLES=$samples
cd services/elixir/gateway
# The new group counts only for processes that start with it.
sg intercord -c 'mix test test/thumbnails_service_test.exs'
