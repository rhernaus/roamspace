# What a workspace runs. roamspace builds it on each machine, so no registry is needed.
# `create` copies it to the disk of a workspace, where every file stays. From then on, that is a system of its own. Only what is
# in /opt/roamspace comes from the newest image at each start, and cannot be changed there.
FROM docker.io/library/ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
# What agents often need. They add the rest with sudo, apt-get, mise, uv and npm. The last lines are what browsers and the
# screens of agents need.
ENV DEBIAN_FRONTEND=noninteractive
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
    libnss3 libglib2.0-0t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 libx11-6 libxcb1 \
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2t64 libexpat1 \
    libcairo2 libcups2t64 libdrm2 libgtk-3-0t64 libpango-1.0-0 xauth xvfb \
    fontconfig fonts-dejavu-core fonts-ipafont-gothic fonts-liberation fonts-noto-color-emoji fonts-noto-core \
    fonts-noto-mono fonts-unifont fonts-wqy-zenhei \
    bsdextrautils cloc gdb inotify-tools iputils-ping libcap2-bin lsb-release socat sudo time uuid-runtime xclip xxd \
    python3-pil python3-pip python3-requests python3-tk python3-websockets python3-yaml libsecret-1-dev \
    at-spi2-core python3-pyatspi x11-xserver-utils \
    libgl1-mesa-dri libvulkan1 mesa-utils mesa-vulkan-drivers vulkan-tools \
    dbus-user-session feh openbox tigervnc-standalone-server tigervnc-tools tint2 x11-utils xdotool xterm \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd && ln -s /usr/lib/postgresql/*/bin/* /usr/local/bin/ 2> /dev/null; \
    rm -rf /etc/ssh/ssh_host_* && initdb --version
# Ubuntu's own core commands are new ones in Rust. Scripts expect GNU's. After all others, which would undo it.
RUN apt-get install -y --allow-remove-essential coreutils-from-gnu coreutils-from-uutils- \
    && stat --version | grep GNU && rm -rf /var/lib/apt/lists/*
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
    && mkdir -p /opt/roamspace/share/novnc && tar xzf /tmp/dl -C /opt/roamspace/share/novnc --strip-components=1 && rm /tmp/dl
# For projects that ask for no version. What mise installs for a project comes first in PATH.
RUN get() { curl -fsSLo /tmp/dl "$1" && echo "$2  /tmp/dl" | sha256sum -c -; } \
    && get https://go.dev/dl/go1.27.5.linux-amd64.tar.gz \
       174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 \
    && tar xzf /tmp/dl -C /usr/local && ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/ \
    && get https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64-baseline.zip \
       95e57eecbe15d4570b0353bad0e9eee33656c8a4e533aee867781adbe2da701d \
    && unzip -qj /tmp/dl '*/bun' -d /usr/local/bin && ln -s bun /usr/local/bin/bunx \
    && get https://github.com/casey/just/releases/download/1.60.0/just-1.60.0-x86_64-unknown-linux-musl.tar.gz \
       c8f0c3c43a4ad4061857a491dce23427f2828f24cff2ebb6dd8d8024ba79a131 \
    && tar xzf /tmp/dl -C /usr/local/bin just \
    && get https://github.com/sharkdp/hyperfine/releases/download/v2.0.0/hyperfine-v2.0.0-x86_64-unknown-linux-musl.tar.gz \
       38e59087bd65520930a13cf513d8a493b7043741e8ad62349a8a9929eb61bc5c \
    && tar xzf /tmp/dl -C /usr/local/bin --strip-components=1 --wildcards '*/hyperfine' && rm /tmp/dl
RUN curl -fsSLo /tmp/node https://nodejs.org/dist/v24.20.0/node-v24.20.0-linux-x64.tar.xz \
    && echo "2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2  /tmp/node" | sha256sum -c - \
    && tar xJf /tmp/node -C /usr/local --strip-components=1 --exclude='*.md' --exclude='*/LICENSE' && rm /tmp/node && node --version
# Ubuntu has Chromium only as a snap, which needs more than a container has. Google keeps only its newest versions, so this
# one has no fixed version. It brings its own source, so upkeep.sh updates it each day. browser.sh is what people type.
RUN curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get update && apt-get install -y --no-install-recommends /tmp/chrome.deb && rm -rf /tmp/chrome.deb /var/lib/apt/lists/*
COPY --chmod=755 browser.sh /opt/roamspace/bin/google-chrome
RUN cd /opt/roamspace/bin && for name in google-chrome-stable chromium chromium-browser; do ln -s google-chrome $name; done
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.353 @openai/codex@0.179.0 @opencode/cli@2.6.7 \
    && cd /usr/local/lib/node_modules/@opencode/cli && mv -f node_modules/@opencode/cli-linux-x64-baseline/bin/opencode bin/opencode.exe \
    && rm -r node_modules && opencode --version \
    && corepack enable && npm cache clean --force
RUN curl -fsSLo /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64 \
    && echo "ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42  /usr/local/bin/cloudflared" | sha256sum -c - \
    && chmod 755 /usr/local/bin/cloudflared
RUN curl -fsSLo /tmp/ts.tgz https://pkgs.tailscale.com/stable/tailscale_1.106.6_amd64.tgz \
    && echo "c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7  /tmp/ts.tgz" | sha256sum -c - \
    && mkdir -p /opt/roamspace/tailscale && tar xzf /tmp/ts.tgz -C /opt/roamspace/tailscale --strip-components=1 && rm /tmp/ts.tgz
ARG T3_VERSION
ARG T3_SHA256=
RUN curl -fsSLo /tmp/t3.tgz "https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-linux-x64.tar.gz" \
    && { [ -z "$T3_SHA256" ] || echo "$T3_SHA256  /tmp/t3.tgz" | sha256sum -c -; } \
    && tar xzf /tmp/t3.tgz -C /tmp && rm /tmp/t3.tgz && mkdir -p /opt/roamspace/bin && mv /tmp/t3-* /opt/roamspace/t3 && ln -s ../t3/t3 /opt/roamspace/bin/t3
# Only the commands. What they talk to runs beside the workspace, if its owner turned that on.
COPY --from=docker.io/library/docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 \
    /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker.io/library/docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 \
    /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
# See screens.py. A program that uses too much memory ends on its own screen, and leaves the workspace alone.
RUN cd /etc/systemd/user && mkdir -p screen-.slice.d default.target.wants /etc/codex \
    && ln -s ../screens.service default.target.wants/ \
    && printf '[Service]\nExecStart=/opt/roamspace/bin/screens serve\nRestart=always\nRestartSec=2\n' > screens.service \
    && printf '[Slice]\nMemoryMax=6G\nMemorySwapMax=1G\n' > screen-.slice.d/limit.conf \
    && printf '[mcp_servers.screen]\ncommand = "/opt/roamspace/bin/screens"\nargs = ["tools"]\ndefault_tools_approval_mode = "approve"\n' > /etc/codex/config.toml \
    && printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && chmod 755 /usr/sbin/policy-rc.d \
    && echo 'precedence ::ffff:0:0/96  100' >> /etc/gai.conf \
    && for v in 3 4; do mkdir -p /etc/gtk-$v.0 && printf '[Settings]\ngtk-application-prefer-dark-theme=1\n' > /etc/gtk-$v.0/settings.ini; done
COPY tint2rc /etc/xdg/tint2/tint2rc
COPY xterm /opt/roamspace/lib/xterm
# Someone who scrolls or pinches on an empty part of a screen would go to another desktop, and see all windows disappear.
# So would who presses Command and D. With E, Openbox starts a file manager that is not there. Now both do nothing: without a
# keybind, they would type a letter in the program there.
RUN rc=/opt/roamspace/lib/openbox.xml && cp /etc/xdg/openbox/rc.xml $rc \
    && sed -i 's|<number>4</number>|<number>1</number>|; /<keybind key="W-[de]">/,/<\/keybind>/d' $rc && grep -q '<number>1</number>' $rc && ! grep -qE 'ToggleShowDesktop|kfmclient' $rc \
    && cat /opt/roamspace/lib/xterm >> /etc/X11/app-defaults/XTerm \
    && printf '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_menu xmlns="http://openbox.org/3.4/menu"><menu id="root-menu" label="Menu" execute="/opt/roamspace/bin/screens menu"/></openbox_menu>\n' > /etc/xdg/openbox/menu.xml \
    && sed -i 's|</keyboard>|<keybind key="W-a"><action name="ShowMenu"><menu>root-menu</menu><position><x>0</x><y>-28</y></position></action></keybind><keybind key="W-d"><action name="If"/></keybind><keybind key="W-e"><action name="If"/></keybind></keyboard>|' $rc && grep -q W-a $rc
COPY gitconfig /etc/gitconfig
COPY known_hosts /etc/ssh/ssh_known_hosts
# For lent.sh, which writes the user of a machine that lends. In a workspace, its user always has this number.
RUN userdel -r ubuntu && printf 't3:*:1000:1000:T3 Code:/state/home:/bin/bash\n' >> /etc/passwd && printf 't3:x:1000:\n' >> /etc/group \
    && chmod 666 /etc/passwd /etc/group && install -d -m 1777 /state
# The home folder, installed tools and agent state are in /state. All caches are in /tmp, the one place where nothing stays. Of
# what Cargo builds, only the parts go there.
ENV HOME=/state/home SHELL=/bin/bash LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 \
    XDG_CACHE_HOME=/tmp/cache NPM_CONFIG_CACHE=/tmp/cache/npm PLAYWRIGHT_BROWSERS_PATH=/tmp/cache/playwright \
    CARGO_BUILD_BUILD_DIR=/tmp/cache/cargo/{workspace-path-hash} \
    GOBIN=/state/home/.local/bin GOMODCACHE=/tmp/cache/go-mod \
    COREPACK_HOME=/tmp/cache/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NPM_CONFIG_PREFIX=/state/home/.local \
    MISE_DATA_DIR=/state/mise MISE_YES=1 MISE_TRUSTED_CONFIG_PATHS=/state/workspaces:/state/t3/worktrees \
    MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS=node,python,ruby,java,go,rust \
    PATH=/state/home/.local/bin:/state/mise/shims:/opt/roamspace/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    T3CODE_HOME=/state/t3 T3CODE_CLOUDFLARED_PATH=/usr/local/bin/cloudflared \
    PNPM_HOME=/state/home/.local PNPM_CONFIG_STORE_DIR=/state/home/.local/share/pnpm/store PIP_BREAK_SYSTEM_PACKAGES=1 \
    CARGO_INSTALL_ROOT=/state/home/.local BUN_INSTALL=/state/home/.local BASH_ENV=/opt/roamspace/lib/bash-env \
    CLAUDE_CONFIG_DIR=/state/claude CODEX_HOME=/state/codex CODEX_SQLITE_HOME=/state/codex/sqlite \
    DISABLE_AUTOUPDATER=1 DOCKER_HOST=unix:///tmp/docker.sock
COPY --chmod=755 start.sh /opt/roamspace/bin/start-workspace
COPY --chmod=755 lent.sh /opt/roamspace/bin/start-lent
COPY --chmod=755 tailscale.sh /opt/roamspace/bin/tailscale
COPY --chmod=755 away.mjs /opt/roamspace/bin/away
COPY --chmod=755 saves.mjs /opt/roamspace/bin/workspace-save
COPY --chmod=755 screens.py /opt/roamspace/bin/screens
COPY --chmod=755 doctor.sh /opt/roamspace/bin/workspace-doctor
COPY --chmod=755 apt.sh /opt/roamspace/bin/apt-get
COPY --chmod=755 systemctl.sh /opt/roamspace/bin/systemctl
COPY screen.html /opt/roamspace/share/screen.html
COPY chrome.desktop /opt/roamspace/share/applications/google-chrome.desktop
COPY mimeapps.list /opt/roamspace/share/applications/
COPY agents.md hooks profile.sh bash-env.sh /opt/roamspace/lib/
COPY --chmod=755 missing.sh /opt/roamspace/lib/missing
COPY --chmod=755 upkeep.sh /opt/roamspace/lib/upkeep
COPY --chmod=755 news.sh /opt/roamspace/lib/news
COPY --chmod=755 as-root.sh /opt/roamspace/lib/as-root
COPY --chmod=755 session.sh /opt/roamspace/lib/session
COPY --chmod=440 sudoers /etc/sudoers.d/roamspace
# Links, so that a workspace gets the newest ones too. Claude Code reads the note besides the user's own file, and start.sh
# gives Codex its copy. The commands are also where older versions had them, which some settings in /state name.
RUN cd /opt/roamspace && mv lib/bash-env.sh lib/bash-env && cp /usr/bin/tini bin/tini \
    && ln -s workspace-save bin/workspace-restore && ln -s apt-get bin/apt && ln -s apt-get bin/apt-cache \
    && for name in service systemd-run journalctl; do ln -s systemctl bin/$name; done && ln -s /opt/roamspace/bin/* /usr/local/bin/ \
    && mkdir -p /etc/claude-code && ln -s /opt/roamspace/lib/agents.md /etc/claude-code/CLAUDE.md \
    && ln -s /opt/roamspace/lib/hooks /etc/claude-code/managed-settings.json && ln -s /opt/roamspace/lib/hooks /etc/codex/hooks.json \
    && ln -s /opt/roamspace/lib/profile.sh /etc/profile.d/roamspace.sh \
    && ln -s google-chrome.desktop share/applications/com.google.Chrome.desktop \
    && sed -i '1i [ -n "${CLAUDE_CONFIG_DIR:-}" ] || . /etc/profile.d/roamspace.sh # a command over SSH\n. /opt/roamspace/lib/bash-env # also without a prompt, for which the next lines stop' /etc/bash.bashrc && visudo -cq \
    && for part in main universe; do curl -fsS http://archive.ubuntu.com/ubuntu/dists/resolute/$part/cnf/Commands-amd64.xz | xz -dc; done \
       | awk '/^name: / {name = $2} /^commands: / {n = split($2, all, ","); for (i = 1; i <= n; i++) print all[i], name}' > lib/commands \
    && grep -qx 'xxd xxd' lib/commands
ENTRYPOINT ["/opt/roamspace/bin/tini", "--", "/opt/roamspace/bin/start-workspace"]
