#!/bin/sh
# A cloud run's machine, booting: the runner the hub hands out, then its one job (binders-runner boot).
set -eu
: "${BINDERS_URL:?the hub sets BINDERS_URL}"
: "${BINDERS_TOKEN:?the hub sets BINDERS_TOKEN}"
runner="$HOME/.binders-runner.mjs"
for try in 1 2 3; do
  if curl -fsSL --retry 2 "$BINDERS_URL/runner/binders-runner.mjs" -o "$runner"; then break; fi
  [ "$try" = 3 ] && { echo "Couldn’t fetch the runner from $BINDERS_URL." >&2; exit 1; }
  sleep 2
done
exec node "$runner" boot --workspace "${BINDERS_WORKSPACE:-$HOME/work}"
