# Optional: run the bot in a container instead of under systemd.
# The image holds the bot, git and the GitHub CLI. Your repository's own
# toolchain (its runtime, package manager, test tools) is not in it: add it in
# an image built FROM this one, or the agent cannot run your tests.

FROM oven/bun:1 AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --production

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git \
 && install -d -m 755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# The app is owned by root and read-only to the bot, so the agent cannot change it.
COPY --from=build /app/dist /opt/open-victor/dist
COPY --from=build /app/node_modules /opt/open-victor/node_modules
COPY package.json /opt/open-victor/
COPY bin /opt/open-victor/bin

# Permission bypass refuses to run as root, and should.
RUN useradd --create-home --shell /bin/bash victor
USER victor
WORKDIR /home/victor
ENV VICTOR_CONFIG=/etc/victor/victor.config.json
VOLUME /home/victor
CMD ["node", "/opt/open-victor/dist/index.js"]
