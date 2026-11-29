#!/bin/sh
# binders-machine's entrypoint: started with its run's variables (a host of yours), it boots the runner for that job;
# started by a cloud that says what it's for afterwards (BINDERS_SESSION_PORT set), it waits for the hub's start.
if [ -n "${BINDERS_SESSION_PORT:-}" ]; then exec node /usr/local/lib/binders/session.mjs; fi
exec /usr/local/bin/binders-boot
