#!/bin/sh
set -eu

# Runs from the nginx image's /docker-entrypoint.sh before nginx starts.
# Writes the web client's deployment defaults from environment variables.
#   RUSTDESK_SERVER  rendezvous server address (custom-rendezvous-server)
#   RUSTDESK_RELAY   relay server address (defaults to RUSTDESK_SERVER)
#   RUSTDESK_KEY     server public key
out=/usr/share/nginx/html/config.js

server="${RUSTDESK_SERVER:-}"
relay="${RUSTDESK_RELAY:-$server}"
key="${RUSTDESK_KEY:-}"

if [ -z "$server" ] && [ -z "$relay" ] && [ -z "$key" ]; then
  exit 0
fi

esc() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

{
  printf 'window.__RUSTDESK_WEB_DEFAULTS__ = {'
  sep=''
  if [ -n "$server" ]; then
    printf '%s"custom-rendezvous-server": "%s"' "$sep" "$(esc "$server")"
    sep=','
  fi
  if [ -n "$relay" ]; then
    printf '%s"relay-server": "%s"' "$sep" "$(esc "$relay")"
    sep=','
  fi
  if [ -n "$key" ]; then
    printf '%s"key": "%s"' "$sep" "$(esc "$key")"
  fi
  printf '};\n'
} > "$out"
