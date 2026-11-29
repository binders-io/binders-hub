# binders-machine: the machine a cloud run boots (docs/DESIGN.md, Cloud runs). One job, then gone: the hub starts it with
# its address and the run's token (BINDERS_URL, BINDERS_TOKEN) and nothing else secret. At boot it fetches the runner
# the hub hands out, so it's always the hub's own version, and runs it in its one-job mode.
#
# Agent tools and what most work needs are here already: Claude Code, Codex, OpenCode, git, GitHub's CLI, ripgrep, a
# compiler, Python and mise (which installs the toolchains a repo's mise.toml or .tool-versions asks for, at the run).

# The relay's end on the machine (runner/src/relay.ts), for a hub the machine can't reach: built here, one file.
FROM node:24-trixie-slim AS relay
WORKDIR /src
COPY shared/package.json shared/package-lock.json shared/
COPY runner/package.json runner/package-lock.json runner/
RUN npm ci --prefix shared --no-audit --no-fund && npm ci --prefix runner --ignore-scripts --no-audit --no-fund
COPY shared shared
COPY runner runner
RUN cd runner && npx esbuild src/relay.ts --bundle --platform=node --target=node20 --format=esm --outfile=dist/binders-relay.mjs --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"

FROM node:24-trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates curl gnupg jq ripgrep python3 python3-venv build-essential unzip openssh-client \
 && mkdir -p -m 755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code @openai/codex opencode-ai && npm cache clean --force
RUN curl -fsSL https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise sh

# Every tool's cache under one folder, which a host of yours mounts as the Binder's cache: mise's toolchains, npm's, Go's,
# pip's, uv's, Cargo's packages, warm from one run to the next.
ENV XDG_CACHE_HOME=/home/agent/.cache \
    MISE_DATA_DIR=/home/agent/.cache/mise MISE_CACHE_DIR=/home/agent/.cache/mise-cache \
    npm_config_cache=/home/agent/.cache/npm GOPATH=/home/agent/.cache/go PIP_CACHE_DIR=/home/agent/.cache/pip \
    UV_CACHE_DIR=/home/agent/.cache/uv CARGO_HOME=/home/agent/.cache/cargo
ENV PATH=/home/agent/.cache/mise/shims:/home/agent/.cache/go/bin:/home/agent/.cache/cargo/bin:$PATH
COPY machine/boot.sh /usr/local/bin/binders-boot
COPY machine/entry.sh /usr/local/bin/binders-machine
COPY machine/session.mjs /usr/local/lib/binders/session.mjs
COPY --from=relay /src/runner/dist/binders-relay.mjs /usr/local/lib/binders/relay.mjs
RUN chmod 755 /usr/local/bin/binders-boot /usr/local/bin/binders-machine && useradd --create-home --uid 1001 agent && mkdir -p /home/agent/.cache && chown agent:agent /home/agent/.cache
# Claude Code's settings, as on a machine where it's been set up: a run watched in a terminal (a live run) has its folder
# trusted by the runner there (runner/src/claudeTrust.ts), which writes only to a settings file that exists, so it never
# waits at "Do you trust this folder?". Runs no one watches (claude -p) never ask.
RUN printf '{"hasCompletedOnboarding":true,"projects":{}}\n' > /home/agent/.claude.json && chown agent:agent /home/agent/.claude.json && chmod 600 /home/agent/.claude.json
USER agent
WORKDIR /home/agent
ENV BINDERS_WORKSPACE=/home/agent/work
# A cloud that starts it before saying what it's for sets BINDERS_SESSION_PORT, and it waits there for the hub's start.
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/binders-machine"]
