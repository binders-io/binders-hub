#!/bin/sh
# Every suite a hub ships on: the Dockerfile's test stage runs it, and so does a server's updater (update.sh), in a
# container of the test environment.
set -e
npm test --prefix hub
npm test --prefix runner
npm test --prefix web
# The web app's types, which its tests don't check and its build does: a hub's build would stop on them.
(cd web && npx tsc -b)
npm run budget --prefix web
