#!/usr/bin/env bash
set -euo pipefail

goose_version=v3.29.0
goose_sha256=cc56e2f75532a4dd52f5ef2d31db0121e91079a9c2617bc0ad4e04e2d41c228b
destino="${RUNNER_TEMP:?}/inventario-bin"
mkdir -p "$destino"
curl --fail --silent --show-error --location --retry 3 \
  "https://github.com/pressly/goose/releases/download/$goose_version/goose_linux_x86_64" \
  --output "$destino/goose"
printf '%s  %s\n' "$goose_sha256" "$destino/goose" | sha256sum --check
chmod +x "$destino/goose"
printf '%s\n' "$destino" >> "${GITHUB_PATH:?}"
