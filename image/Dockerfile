# What a workspace runs. roamspace builds it on each machine, so no registry is needed.
# Everything a workspace must keep is under /state. Nothing else survives a move.
FROM docker.io/library/node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
# Agents are not root here, so what needs apt has to be in the image. mise adds the rest.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git git-lfs jq libnss-wrapper openssh-client procps python3 ripgrep tini \
    build-essential cmake pkg-config libssl-dev libffi-dev zlib1g-dev python3-dev python3-pip python3-venv \
    bc bind9-dnsutils bzip2 fd-find file gettext-base less lsof nano netcat-openbsd patch rsync \
    shellcheck sqlite3 tmux tree unzip vim-tiny wget xz-utils zip zstd \
    default-mysql-client postgresql-client redis-tools ffmpeg imagemagick \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd && rm -rf /var/lib/apt/lists/*
# What T3 Code's built-in browser needs. `t3 browser setup` cannot install it in a container.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libglib2.0-0 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libdbus-1-3 libx11-6 libxcb1 \
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2 \
    libexpat1 fontconfig fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
RUN get() { curl -fsSLo /tmp/dl "$1" && echo "$2  /tmp/dl" | sha256sum -c -; } \
    && get https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz \
       09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e \
    && tar xzf /tmp/dl -C /usr/local/bin --strip-components=2 --wildcards '*/bin/gh' \
    && get https://gitlab.com/gitlab-org/cli/-/releases/v1.141.0/downloads/glab_1.141.0_linux_amd64.tar.gz \
       0147da1669cc0833533cc31d444294a9cac14577637eb181a327383c7a063893 \
    && tar xzf /tmp/dl -C /usr/local/bin --strip-components=1 bin/glab \
    && get https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-unknown-linux-gnu.tar.gz \
       5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9 \
    && tar xzf /tmp/dl -C /usr/local/bin --strip-components=1 \
    && get https://github.com/mikefarah/yq/releases/download/v4.55.1/yq_linux_amd64 \
       6e92be74575f4a03255b0aff9f7fcba37071a26c955387d4f62ca21ed4e190e9 \
    && install -m 755 /tmp/dl /usr/local/bin/yq \
    && get https://github.com/jdx/mise/releases/download/v2026.12.15/mise-v2026.12.15-linux-x64 \
       4c77424757584f22625ded67881298f1a7131da2284ad60aab6b765f24c96b2d \
    && install -m 755 /tmp/dl /usr/local/bin/mise && rm /tmp/dl
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.353 @openai/codex@0.179.0 pnpm@12.30.1 \
    && npm cache clean --force
RUN curl -fsSLo /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64 \
    && echo "ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42  /usr/local/bin/cloudflared" | sha256sum -c - \
    && chmod 755 /usr/local/bin/cloudflared
RUN curl -fsSLo /tmp/ts.tgz https://pkgs.tailscale.com/stable/tailscale_1.106.6_amd64.tgz \
    && echo "c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7  /tmp/ts.tgz" | sha256sum -c - \
    && mkdir /opt/tailscale && tar xzf /tmp/ts.tgz -C /opt/tailscale --strip-components=1 && rm /tmp/ts.tgz
ARG T3_VERSION
ARG T3_SHA256=
RUN curl -fsSLo /tmp/t3.tgz "https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-linux-x64.tar.gz" \
    && { [ -z "$T3_SHA256" ] || echo "$T3_SHA256  /tmp/t3.tgz" | sha256sum -c -; } \
    && tar xzf /tmp/t3.tgz -C /opt && rm /tmp/t3.tgz && ln -s /opt/t3-*/t3 /usr/local/bin/t3
RUN install -d -m 1777 /state
# The home folder, installed tools and agent state are in /state, so they move along. Caches do not.
# Chrome's own sandbox needs privileges that this container does not have.
ENV HOME=/state/home SHELL=/bin/bash LANG=C.UTF-8 XDG_CACHE_HOME=/tmp/cache NPM_CONFIG_CACHE=/tmp/cache/npm \
    NPM_CONFIG_PREFIX=/state/home/.local MISE_DATA_DIR=/state/mise MISE_YES=1 \
    PATH=/state/home/.local/bin:/state/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    T3CODE_HOME=/state/t3 T3CODE_CLOUDFLARED_PATH=/usr/local/bin/cloudflared T3CODE_SERVER_BROWSER_SANDBOX=0 \
    CLAUDE_CONFIG_DIR=/state/claude CODEX_HOME=/state/codex CODEX_SQLITE_HOME=/state/codex/sqlite \
    DISABLE_AUTOUPDATER=1
COPY agents.md /usr/local/share/roamspace/agents.md
COPY --chmod=755 start.sh /usr/local/bin/start-workspace
COPY --chmod=755 tailscale.sh /usr/local/bin/tailscale
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-workspace"]
