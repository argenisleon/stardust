# The stardust agent: runs next to Cluster Autoscaler inside a cluster and
# creates or deletes machines with OpenTofu when the autoscaler asks.
# Bun runs the TypeScript sources directly, so there is no build step.
# The canary tags float: pass --build-arg BUN_IMAGE=oven/bun:canary-slim@sha256:...
# to pin the exact build.
ARG BUN_IMAGE=oven/bun:canary-slim

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM ${BUN_IMAGE}
ARG TOFU_VERSION=1.13.11
ARG TARGETARCH=amd64
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl tini unzip \
 && curl -fsSL -o /tmp/tofu.zip "https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/tofu_${TOFU_VERSION}_linux_${TARGETARCH}.zip" \
 && unzip /tmp/tofu.zip tofu -d /usr/local/bin \
 && rm /tmp/tofu.zip \
 && apt-get purge -y curl unzip && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY src src
COPY proto proto
COPY package.json tsconfig.json ./
USER bun
# As the first process of the container, Bun would ignore the order to stop until its code is loaded.
ENTRYPOINT ["tini", "--", "bun", "src/agent-main.ts"]
