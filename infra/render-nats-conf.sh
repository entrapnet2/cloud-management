#!/bin/sh
# Render nats/nats.conf from nats/nats.conf.template using NATS_USER and
# NATS_PASSWORD from the environment (or .env, which is never committed).
# Run before `docker compose up`. Fails closed if either variable is empty.
#
# Substitution is done with POSIX shell parameter expansion (not sed), so
# credential values may contain any characters except a newline.
set -eu

cd "$(dirname "$0")/.."

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

: "${NATS_USER:?NATS_USER is not set. Copy .env.example to .env and fill it in.}"
: "${NATS_PASSWORD:?NATS_PASSWORD is not set. Copy .env.example to .env and fill it in.}"

# Escape a value for use inside a double-quoted NATS config string.
confesc() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

u=$(confesc "$NATS_USER")
p=$(confesc "$NATS_PASSWORD")

while IFS= read -r line || [ -n "$line" ]; do
  while case "$line" in *'${NATS_USER}'*) true;; *) false;; esac; do
    line=${line%%'${NATS_USER}'*}"$u"${line#*'${NATS_USER}'}
  done
  while case "$line" in *'${NATS_PASSWORD}'*) true;; *) false;; esac; do
    line=${line%%'${NATS_PASSWORD}'*}"$p"${line#*'${NATS_PASSWORD}'}
  done
  printf '%s\n' "$line"
done < nats/nats.conf.template > nats/nats.conf
chmod 600 nats/nats.conf
echo "rendered nats/nats.conf (gitignored, mode 600)"
