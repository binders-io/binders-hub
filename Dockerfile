# The hub, serving the web app and handing out the runner. `docker build --target test .` runs the tests too.

FROM node:26-trixie-slim AS base
# Git for the notes repo and the working copies change sets merge in.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS build
COPY shared/package.json shared/package-lock.json shared/
COPY hub/package.json hub/package-lock.json hub/
COPY web/package.json web/package-lock.json web/
COPY runner/package.json runner/package-lock.json runner/
RUN npm ci --prefix shared && npm ci --prefix hub && npm ci --prefix web && npm ci --prefix runner
COPY . .
RUN npm run build --prefix web && npm run build --prefix runner

FROM build AS test
# Redis for the change log's own tests, Python for the agents' terminals' (the runner's pseudo-terminal), and curl and
# OpenSSL for the cloud setup scripts', which tell the hub how they're going with curl and seal what they made for it
# with OpenSSL, as they do in a cloud's own shell.
RUN apt-get update && apt-get install -y --no-install-recommends redis-server python3 curl openssl && rm -rf /var/lib/apt/lists/*
RUN git config --global user.name Tests && git config --global user.email tests@binders.invalid && git config --global init.defaultBranch main
RUN npm test --prefix hub && npm test --prefix runner && npm test --prefix web && npm run budget --prefix web

FROM base AS hub
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4400 WEB_DIR=/app/web/dist
# Go, to pin Go modules across a change's repos when a shared tree ships and a change set merges (hub/src/goPins.ts). A
# go.mod asking for a newer Go gets it from the Go module proxy.
COPY --from=golang:1.26.11-trixie /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
COPY shared/package.json shared/package-lock.json shared/
COPY hub/package.json hub/package-lock.json hub/
RUN npm ci --omit=dev --prefix shared && npm ci --omit=dev --prefix hub && npm cache clean --force
COPY shared shared
COPY hub/src hub/src
COPY --from=build /app/web/dist web/dist
COPY --from=build /app/runner/dist runner/dist
# The hub keeps its secret, notes and working copies in .data: a volume on a server.
RUN mkdir -p hub/.data && chown node:node hub/.data
# Last, so a new commit rebuilds only this.
ARG COMMIT=
ARG COMMIT_SUBJECT=
ARG REPO_URL=
ENV BINDERS_COMMIT=$COMMIT BINDERS_COMMIT_SUBJECT=$COMMIT_SUBJECT BINDERS_REPO_URL=$REPO_URL
USER node
WORKDIR /app/hub
EXPOSE 4400
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s CMD ["node", "-e", "fetch('http://127.0.0.1:4400/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]

# A machine the hub keeps for an agent that has none: the Binders runner in a sandbox of its own, with a clone of the
# Binder's repo. It holds no model key and none of the hub's data. deploy/compose.yml runs it with the sandbox profile.
FROM base AS sandbox
ENV NODE_ENV=production
COPY --from=build /app/runner/dist runner/dist
RUN mkdir -p /var/lib/binders/sandboxes && chown node:node /var/lib/binders/sandboxes
USER node
WORKDIR /app
EXPOSE 4500
CMD ["node", "runner/dist/binders-runner.mjs", "sandbox", "--port", "4500", "--root", "/var/lib/binders/sandboxes"]
