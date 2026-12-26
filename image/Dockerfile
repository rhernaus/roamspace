# What a workspace runs. roamspace builds it on each machine, so no registry is needed.
# Everything a workspace must keep is under /state. Nothing else survives a move.
FROM docker.io/library/node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e
# Agents are not root here and cannot use apt, so system libraries, headers and servers have to be in
# the image. mise, uv and npm add the rest. The last lines are what browsers and the
# screens of agents need.
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-common \
    && sed -i 's/^#\?create_main_cluster.*/create_main_cluster = false/' /etc/postgresql-common/createcluster.conf \
    && apt-get install -y --no-install-recommends \
    ca-certificates curl git git-lfs gnupg jq openssh-client openssh-server procps psmisc python3 ripgrep tini \
    bc bind9-dnsutils bzip2 fd-find file gettext-base iproute2 less lsof nano netcat-openbsd patch poppler-utils \
    python-is-python3 python3-dev python3-venv rsync shellcheck strace tmux tree unzip vim-tiny wget xz-utils zip zstd \
    build-essential autoconf bison clang cmake libclang-dev lld ninja-build pkg-config re2c \
    libbz2-dev libcurl4-openssl-dev libffi-dev libgmp-dev libicu-dev liblzma-dev libonig-dev libpng-dev \
    libpq-dev default-libmysqlclient-dev libreadline-dev libsqlite3-dev libssl-dev libxml2-dev libxslt1-dev \
    libyaml-dev libzip-dev zlib1g-dev \
    default-mysql-client postgresql redis-server redis-tools sqlite3 ffmpeg imagemagick \
    libnss3 libglib2.0-0 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libdbus-1-3 libx11-6 libxcb1 \
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2 libexpat1 \
    libcairo2 libcups2 libdrm2 libgtk-3-0 libpango-1.0-0 xauth xvfb \
    fontconfig fonts-liberation fonts-noto-color-emoji fonts-wqy-zenhei \
    chromium dbus-user-session openbox tigervnc-standalone-server tigervnc-tools x11-utils xdotool xterm \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd && ln -s /usr/lib/postgresql/*/bin/* /usr/local/bin/ 2> /dev/null; \
    rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* && initdb --version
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
    && install -m 755 /tmp/dl /usr/local/bin/mise \
    && get https://registry.npmjs.org/@novnc/novnc/-/novnc-1.7.0.tgz \
       32689f18d6abe96bc6530828a6bd0b9ae33bda07c083a6575ed255b5a8f2e903 \
    && mkdir /usr/local/share/novnc && tar xzf /tmp/dl -C /usr/local/share/novnc --strip-components=1 && rm /tmp/dl
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.353 @openai/codex@0.179.0 \
    && corepack enable && npm cache clean --force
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
# Only the commands. What they talk to runs beside the workspace, if its owner turned that on.
COPY --from=docker.io/library/docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 \
    /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker.io/library/docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 \
    /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
# See screens.py. A program that uses too much memory ends on its own screen, and leaves the workspace alone.
RUN cd /etc/systemd/user && mkdir -p screen-.slice.d /etc/codex \
    && printf '[Unit]\nDescription=What runs beside T3 Code\nWants=screens.service dbus.socket\n' > roamspace.target \
    && printf '[Service]\nExecStart=/usr/local/bin/screens serve\nRestart=always\nRestartSec=2\n' > screens.service \
    && printf '[Slice]\nMemoryMax=6G\nMemorySwapMax=1G\n' > screen-.slice.d/limit.conf \
    && printf '[mcp_servers.screen]\ncommand = "/usr/local/bin/screens"\nargs = ["tools"]\ndefault_tools_approval_mode = "approve"\n' > /etc/codex/config.toml \
    && printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && chmod 755 /usr/sbin/policy-rc.d \
    && echo 'DPkg::Post-Invoke { "[ -e /run/roamspace ] || cp /etc/passwd /etc/group /usr/local/lib/roamspace/"; };' > /etc/apt/apt.conf.d/roamspace
COPY gitconfig /etc/gitconfig
COPY known_hosts /etc/ssh/ssh_known_hosts
COPY profile.sh /etc/profile.d/roamspace.sh
# Claude Code reads this besides the user's own file. start.sh gives Codex its copy.
COPY agents.md /etc/claude-code/CLAUDE.md
# The base image's user has the ID that most owners have. start.sh writes the real one, which is safe:
# there is one user, and nothing here can gain privileges.
# as-root.sh, which the service runs right after a start, makes these two files root's again. The copies also get the
# users of packages in an image that is made from this one, by the line for apt above.
RUN userdel -r node && mkdir /usr/local/lib/roamspace && cp /etc/passwd /etc/group /usr/local/lib/roamspace/ \
    && chmod 666 /etc/passwd /etc/group && install -d -m 1777 /state
# The home folder, installed tools and agent state are in /state, so they move along. /state/cache stays
# on the machine. Chrome's own sandbox needs privileges that this container does not have.
ENV HOME=/state/home SHELL=/bin/bash LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 \
    XDG_CACHE_HOME=/state/cache NPM_CONFIG_CACHE=/state/cache/npm PLAYWRIGHT_BROWSERS_PATH=/state/cache/playwright \
    COREPACK_HOME=/state/cache/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NPM_CONFIG_PREFIX=/state/home/.local \
    MISE_DATA_DIR=/state/mise MISE_YES=1 MISE_TRUSTED_CONFIG_PATHS=/state/workspaces:/state/t3/worktrees \
    MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS=node,python,ruby,java,go,rust \
    PATH=/state/home/.local/bin:/state/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    T3CODE_HOME=/state/t3 T3CODE_CLOUDFLARED_PATH=/usr/local/bin/cloudflared T3CODE_SERVER_BROWSER_SANDBOX=0 \
    CLAUDE_CONFIG_DIR=/state/claude CODEX_HOME=/state/codex CODEX_SQLITE_HOME=/state/codex/sqlite \
    DISABLE_AUTOUPDATER=1 DOCKER_HOST=unix:///state/cache/docker.sock
COPY --chmod=755 start.sh /usr/local/bin/start-workspace
COPY --chmod=755 lent.sh /usr/local/bin/start-lent
COPY --chmod=755 tailscale.sh /usr/local/bin/tailscale
COPY --chmod=755 away.mjs /usr/local/bin/away
COPY --chmod=755 screens.py /usr/local/bin/screens
COPY screen.html /usr/local/share/roamspace/screen.html
COPY --chmod=755 apt.sh /usr/local/bin/apt-get
RUN ln -s apt-get /usr/local/bin/apt && ln -s apt-get /usr/local/bin/sudo
COPY --chmod=755 as-root.sh /usr/local/lib/roamspace/as-root
COPY --chmod=755 session.sh /usr/local/lib/roamspace/session
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-workspace"]
