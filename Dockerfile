FROM node:22-bookworm-slim

ARG GODOT_VERSION=4.5.1-stable

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      unzip \
      xvfb \
      libfontconfig1 \
      libgl1 \
      libgl1-mesa-dri \
      libxcursor1 \
      libxinerama1 \
      libxrandr2 \
      libxi6 \
    && ARCH="$(uname -m)" \
    && case "$ARCH" in \
         x86_64) GODOT_ARCH="x86_64" ;; \
         aarch64|arm64) GODOT_ARCH="arm64" ;; \
         *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;; \
       esac \
    && curl -fsSL -o /tmp/godot.zip \
         "https://github.com/godotengine/godot/releases/download/${GODOT_VERSION}/Godot_v${GODOT_VERSION}_linux.${GODOT_ARCH}.zip" \
    && unzip -q /tmp/godot.zip -d /tmp/godot \
    && mv "/tmp/godot/Godot_v${GODOT_VERSION}_linux.${GODOT_ARCH}" /usr/local/bin/godot \
    && chmod +x /usr/local/bin/godot \
    && rm -rf /tmp/godot /tmp/godot.zip /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json tsconfig.json tsup.config.ts ./
COPY src ./src

RUN npm ci && npm run build && npm prune --omit=dev

# Minimal sandbox Godot 4 project so hosted MCP inspectors (e.g. Glama) can run tools out of the box.
RUN mkdir -p /workspace && printf 'config_version=5\n\n[application]\nconfig/name="GodotMcpSandbox"\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n' > /workspace/project.godot

ENV GODOT_PATH=/usr/local/bin/godot

ENTRYPOINT ["node", "/app/dist/cli.js", "--project", "/workspace"]
