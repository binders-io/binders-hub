#!/usr/bin/env bash
# Keeps a server's hub on the newest commit of its branch: fetches it, runs the tests, and when they pass, builds and
# restarts. A commit whose tests fail is left alone (the hub keeps running the last good one) until a newer one comes.
# Run every few minutes by a timer, from the clone it lives in.
set -euo pipefail

src=$(cd "$(dirname "$0")/.." && pwd)
data=${BINDERS_DATA:-/var/lib/binders}
etc=${BINDERS_ETC:-/etc/binders}
branch=${BINDERS_BRANCH:-main}
cd "$src"

git fetch -q origin "$branch"
next=$(git rev-parse "origin/$branch")
running=$(cat "$data/deployed" 2>/dev/null || true)
[ "$next" = "$running" ] && exit 0
[ "$next" = "$(cat "$data/failed" 2>/dev/null || true)" ] && exit 0

echo "Updating to $next (running ${running:-nothing})."
git checkout -q -f --detach "$next"
# This script may have just changed under itself: the commit's own copy runs instead, once, from the top. Bash reads a
# script as it goes, so without this a commit that changes it is deployed by the one before it.
if [ -z "${BINDERS_UPDATE_AGAIN:-}" ]; then BINDERS_UPDATE_AGAIN=1 exec "$src/deploy/update.sh" "$@"; fi
# What the image is built from, so the hub can say which commit it runs.
export BINDERS_COMMIT=$next
BINDERS_COMMIT_SUBJECT=$(git log -1 --format=%s "$next")
export BINDERS_COMMIT_SUBJECT
# The repo on GitHub, for Settings to link the commit: origin's address, as a web address.
BINDERS_REPO_URL=$(git remote get-url origin 2>/dev/null | sed -E 's#^git@github\.com:#https://github.com/#; s#\.git$##; s#^https://[^@/]*@#https://#')
case $BINDERS_REPO_URL in https://*) ;; *) BINDERS_REPO_URL= ;; esac
export BINDERS_REPO_URL
mkdir -p "$data/hub" "$data/redis" "$data/sandboxes"
# The hub runs as the image's node user, and so do the machines it keeps in the sandbox.
chown 1000:1000 "$data/hub" "$data/sandboxes"

# The tests run in a container of their own, at a low CPU weight and the first the kernel stops if memory runs out, so
# the hub keeps answering its agents meanwhile: a build's steps can't be given a weight, a container can.
if ! { docker build --target testenv -t binders-hub:testenv . &&
  docker run --rm --cpu-shares 128 --oom-score-adj 800 binders-hub:testenv sh deploy/run-tests.sh; } >"$data/test.log" 2>&1; then
  echo "$next" >"$data/failed"
  # For the hub to show its admins: the commit, when, what it was, and how the tests ended.
  { echo "$next"; date -u +%Y-%m-%dT%H:%M:%SZ; echo "$BINDERS_COMMIT_SUBJECT"; tail -n 60 "$data/test.log"; } >"$data/hub/update-failed.txt"
  chown 1000:1000 "$data/hub/update-failed.txt" 2>/dev/null || true
  tail -n 40 "$data/test.log"
  echo "Tests failed on $next: still running ${running:-nothing}."
  exit 1
fi

# The hub on a port of this machine, for what serves it from here: Caddy or nginx on loopback (the default), or the
# devices of a mesh (Tailscale's, Covee's), with HUB_BIND=0.0.0.0 in hub.env on a server nothing else can come in to.
# HUB_BIND and HUB_PORT are read from hub.env as compose's env_file reads it, quoted or not. With a tunnel's settings,
# the tunnel too.
for name in HUB_BIND HUB_PORT; do
  value=$(sed -n "s/^$name=//p" "$etc/hub.env" 2>/dev/null | tail -n 1 | sed -E 's/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')
  if [ -n "$value" ]; then export "$name=$value"; fi
done
compose=(-f deploy/compose.yml -f deploy/compose.port.yml)
if [ -f "$etc/tunnel.env" ]; then compose+=(--profile tunnel); fi
# A machine the hub keeps for agents that have none: the sandbox service, when the hub's settings hold the secret both
# ends need. The hub reads its address and secret from hub.env; compose reads the secret here, for the sandbox itself.
# Quoted or not, as compose's env_file reads it for the hub, so both ends have the same secret.
sandbox_secret=$(sed -n 's/^BINDERS_SANDBOX_SECRET=//p' "$etc/hub.env" 2>/dev/null | tail -n 1 | sed -E 's/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')
if [ -n "${sandbox_secret:-}" ]; then
  export BINDERS_SANDBOX_SECRET=$sandbox_secret
  compose+=(--profile sandbox)
fi
# --wait ends when the hub says it's ready, once every Binder has started: up to ten minutes, as compose.yml allows.
docker compose "${compose[@]}" up -d --build --remove-orphans --wait --wait-timeout 660
echo "$next" >"$data/deployed"
rm -f "$data/failed" "$data/hub/update-failed.txt"
docker image prune -f >/dev/null
echo "Running $next."
