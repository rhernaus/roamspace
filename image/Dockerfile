# What a workspace runs. roamspace builds it on each machine, so no registry is needed.
# `create` copies it to the disk of a workspace, where every file stays. From then on, that is a system of its own. Only what is
# in /opt/roamspace comes from the machine at each start, and cannot be changed there. roamspace writes its own scripts and docs over those
# that this copies there. It reads in these COPY lines which file goes where, so they are the whole truth: see src/image.ts.
FROM docker.io/library/ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
# What roamspace, T3 Code and nearly every project need. Agents add what their own project needs, as agents.md tells them, and
# `away` brings that along to other machines. Claude Code reads a PDF with poppler-utils. The last lines are what browsers and
# the screens of agents need.
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git git-lfs gnupg jq openssh-client openssh-server procps psmisc python3 ripgrep sudo tini \
    bind9-dnsutils bzip2 fd-find file iproute2 iputils-ping less libcap2-bin lsof nano netcat-openbsd patch poppler-utils \
    rsync tmux tree unzip wget xz-utils zip zstd \
    build-essential pkg-config python-is-python3 python3-pip python3-venv \
    libnss3 libglib2.0-0t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 libx11-6 libxcb1 \
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2t64 libexpat1 \
    libcairo2 libcups2t64 libdrm2 libgtk-3-0t64 libpango-1.0-0 xauth xvfb \
    fontconfig fonts-dejavu-core fonts-ipafont-gothic fonts-liberation fonts-noto-color-emoji fonts-noto-core \
    fonts-noto-mono fonts-unifont fonts-wqy-zenhei \
    libgl1-mesa-dri libvulkan1 mesa-vulkan-drivers \
    at-spi2-core dbus-user-session feh imagemagick openbox tigervnc-standalone-server tigervnc-tools tint2 x11-utils \
    x11-xserver-utils xdotool xterm \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd && rm -rf /etc/ssh/ssh_host_* /var/lib/apt/lists/*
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
    && get https://github.com/jdx/mise/releases/download/v2026.12.15/mise-v2026.12.15-linux-x64 \
       4c77424757584f22625ded67881298f1a7131da2284ad60aab6b765f24c96b2d \
    && install -m 755 /tmp/dl /usr/local/bin/mise \
    && get https://registry.npmjs.org/@novnc/novnc/-/novnc-1.7.0.tgz \
       32689f18d6abe96bc6530828a6bd0b9ae33bda07c083a6575ed255b5a8f2e903 \
    && mkdir -p /opt/roamspace/share/novnc && tar xzf /tmp/dl -C /opt/roamspace/share/novnc --strip-components=1 && rm /tmp/dl
# For projects that ask for no version. What mise installs for a project comes first in PATH. saves.mjs has to work after someone
# deleted that one, so it has its own: a hard link, so the image does not grow.
RUN curl -fsSLo /tmp/node https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz \
    && echo "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  /tmp/node" | sha256sum -c - \
    && tar xJf /tmp/node -C /usr/local --strip-components=1 --exclude='*.md' --exclude='*/LICENSE' && rm /tmp/node && node --version \
    && mkdir -p /opt/roamspace/lib && ln /usr/local/bin/node /opt/roamspace/lib/node
# Ubuntu has Chromium only as a snap, which needs more than a container has. Google keeps only its newest versions, so this
# one has no fixed version. It brings its own source, so upkeep.sh updates it each day. browser.sh is what people type.
RUN curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get update && apt-get install -y --no-install-recommends /tmp/chrome.deb && rm -rf /tmp/chrome.deb /var/lib/apt/lists/*
COPY --chmod=755 browser.sh /opt/roamspace/bin/google-chrome
RUN cd /opt/roamspace/bin && for name in google-chrome-stable chromium chromium-browser; do ln -s google-chrome $name; done
# The relay's reviewer is the same Claude Code or Codex, but one that no agent can change. Hard links, so the image does not grow.
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.357 @openai/codex@0.180.0 @opencode/cli@2.6.7 \
    && cd /usr/local/lib/node_modules/@opencode/cli && mv -f node_modules/@opencode/cli-linux-x64-baseline/bin/opencode bin/opencode.exe \
    && rm -r node_modules && opencode --version \
    && corepack enable && npm cache clean --force \
    && mkdir -p /opt/roamspace/lib && ln /usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe /opt/roamspace/lib/claude \
    && ln /usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex /opt/roamspace/lib/codex
RUN curl -fsSLo /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64 \
    && echo "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2  /usr/local/bin/cloudflared" | sha256sum -c - \
    && chmod 755 /usr/local/bin/cloudflared
RUN curl -fsSLo /tmp/ts.tgz https://pkgs.tailscale.com/stable/tailscale_1.106.6_amd64.tgz \
    && echo "c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7  /tmp/ts.tgz" | sha256sum -c - \
    && mkdir -p /opt/roamspace/tailscale && tar xzf /tmp/ts.tgz -C /opt/roamspace/tailscale --strip-components=1 && rm /tmp/ts.tgz
ARG T3_VERSION
ARG T3_SHA256=
RUN curl -fsSLo /tmp/t3.tgz "https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-linux-x64.tar.gz" \
    && { [ -z "$T3_SHA256" ] || echo "$T3_SHA256  /tmp/t3.tgz" | sha256sum -c -; } \
    && tar xzf /tmp/t3.tgz -C /tmp && rm /tmp/t3.tgz && mkdir -p /opt/roamspace/bin && mv /tmp/t3-* /opt/roamspace/t3
# Only the commands. What they talk to runs beside the workspace, in the same version: see HELPER_RECIPE. A workspace from before
# 0.20.0 has older ones in /usr/local. Those come later in PATH, and as-root.sh puts these plugins before the older ones.
COPY --from=docker.io/library/docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 \
    /usr/local/bin/docker /opt/roamspace/docker/docker
COPY --from=docker.io/library/docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 \
    /usr/local/libexec/docker/cli-plugins /opt/roamspace/docker/cli-plugins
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
# keybind, they would type a letter in the program there. Openbox also let go of all shortcuts for a moment each time that the keyboard
# changed, such as for a character that is on no key. Then such a letter still got through.
RUN rc=/opt/roamspace/lib/openbox.xml && cp /etc/xdg/openbox/rc.xml $rc \
    && sed -i 's|<number>4</number>|<number>1</number>|; s|<keyboard>|&<rebindOnMappingNotify>no</rebindOnMappingNotify>|; /<keybind key="W-[de]">/,/<\/keybind>/d' $rc && grep -q '<number>1</number>' $rc && grep -q '<keyboard><rebind' $rc && ! grep -qE 'ToggleShowDesktop|kfmclient' $rc \
    && printf '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_menu xmlns="http://openbox.org/3.4/menu"><menu id="root-menu" label="Menu"><item label="Browser"><action name="Execute"><command>chromium</command></action></item><item label="Terminal"><action name="Execute"><command>xterm</command></action></item></menu></openbox_menu>\n' > /opt/roamspace/lib/menu.xml \
    && sed -i 's|<file>menu.xml</file>|<file>/opt/roamspace/lib/menu.xml</file>|; s|</keyboard>|<keybind key="W-a"><action name="ShowMenu"><menu>root-menu</menu><position><x>0</x><y>-28</y></position></action></keybind><keybind key="W-d"><action name="If"/></keybind><keybind key="W-e"><action name="If"/></keybind></keyboard>|' $rc && grep -q W-a $rc && grep -q roamspace/lib/menu.xml $rc
COPY gitconfig /etc/gitconfig
COPY known_hosts /etc/ssh/ssh_known_hosts
# For lent.sh, which writes the user of a machine that lends. In a workspace, its user always has this number.
RUN userdel -r ubuntu && printf 't3:*:1000:1000:T3 Code:/state/home:/bin/bash\n' >> /etc/passwd && printf 't3:x:1000:\n' >> /etc/group \
    && chmod 666 /etc/passwd /etc/group && install -d -m 1777 /state
# The home folder, installed tools and agent state are in /state. Caches are in /tmp, the one place where nothing stays. Of
# what Cargo builds, only the parts go there. The store of pnpm is no cache: what `pnpm add -g` installs are links into it.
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
COPY --chmod=755 t3.sh /opt/roamspace/bin/t3
COPY --chmod=755 lent.sh /opt/roamspace/bin/start-lent
COPY --chmod=755 tailscale.sh /opt/roamspace/bin/tailscale
COPY --chmod=755 away.mjs /opt/roamspace/bin/away
COPY --chmod=755 saves.mjs /opt/roamspace/bin/workspace-save
# The same program for the next two. Not a link, because an update brings no links to the workspaces that run.
COPY --chmod=755 saves.mjs /opt/roamspace/bin/workspace-sign-in
COPY --chmod=755 saves.mjs /opt/roamspace/bin/workspace-secret
COPY --chmod=755 screens.py /opt/roamspace/bin/screens
COPY --chmod=755 doctor.sh /opt/roamspace/bin/workspace-doctor
COPY --chmod=755 docker.sh /opt/roamspace/bin/docker
COPY --chmod=755 apt.sh /opt/roamspace/bin/apt-get
COPY --chmod=755 systemctl.sh /opt/roamspace/bin/systemctl
# Twice, because an update brings no links to the workspaces that run.
COPY --chmod=755 pkill.sh /opt/roamspace/bin/pkill
COPY --chmod=755 pkill.sh /opt/roamspace/bin/killall
COPY screen.html main.html sign-in.js /opt/roamspace/share/
COPY chrome.desktop /opt/roamspace/share/applications/google-chrome.desktop
COPY mimeapps.list /opt/roamspace/share/applications/
COPY agents.md hooks opencode.js profile.sh /opt/roamspace/lib/
COPY bash-env.sh /opt/roamspace/lib/bash-env
COPY --chmod=755 missing.sh /opt/roamspace/lib/missing
COPY --chmod=755 upkeep.sh /opt/roamspace/lib/upkeep
COPY --chmod=755 health.sh /opt/roamspace/lib/health
COPY --chmod=755 news.sh /opt/roamspace/lib/news
COPY --chmod=755 load.sh /opt/roamspace/lib/load
COPY --chmod=755 as-root.sh /opt/roamspace/lib/as-root
COPY --chmod=755 fill.mjs /opt/roamspace/lib/fill
COPY --chmod=755 session.sh /opt/roamspace/lib/session
COPY --chmod=440 sudoers /etc/sudoers.d/roamspace
# Links, so that a workspace gets the newest ones too. Claude Code reads the note besides the user's own file, and start.sh
# gives Codex its copy. The commands are also where older versions had them, which some settings in /state name.
# The list of packages is not a program of roamspace: it belongs to this system, and says to `away` what was installed later.
RUN cd /opt/roamspace && cp /usr/bin/tini bin/tini \
    && ln -s workspace-save bin/workspace-restore && ln -s workspace-save bin/workspace-restart && ln -s workspace-save bin/roamspace && ln -s apt-get bin/apt && ln -s apt-get bin/apt-cache \
    && for name in service systemd-run journalctl; do ln -s systemctl bin/$name; done && ln -s /opt/roamspace/bin/* /usr/local/bin/ \
    && mkdir -p /etc/claude-code && ln -s /opt/roamspace/lib/agents.md /etc/claude-code/CLAUDE.md \
    && ln -s /opt/roamspace/lib/hooks /etc/claude-code/managed-settings.json && ln -s /opt/roamspace/lib/hooks /etc/codex/hooks.json \
    && ln -s /opt/roamspace/lib/profile.sh /etc/profile.d/roamspace.sh \
    && ln -s google-chrome.desktop share/applications/com.google.Chrome.desktop \
    && sed -i '1i [ -n "${CLAUDE_CONFIG_DIR:-}" ] || . /etc/profile.d/roamspace.sh # a command over SSH\n. /opt/roamspace/lib/bash-env # also without a prompt, for which the next lines stop' /etc/bash.bashrc && visudo -cq \
    && for part in main universe; do curl -fsS http://archive.ubuntu.com/ubuntu/dists/resolute/$part/cnf/Commands-amd64.xz | xz -dc; done \
       | awk '/^name: / {name = $2} /^commands: / {n = split($2, all, ","); for (i = 1; i <= n; i++) print all[i], name}' > lib/commands \
    && grep -qx 'xxd xxd' lib/commands \
    && for part in main universe; do curl -fsS http://archive.ubuntu.com/ubuntu/dists/resolute/$part/binary-amd64/Packages.xz | xz -dc; done \
       | awk 'NR == FNR {known[$2]; next} /^Package: / {name = $2} /^Description: / && name in known {print name "\t" substr($0, 14)}' lib/commands - > lib/descriptions \
    && grep -q '^xxd	' lib/descriptions \
    && mkdir -p /var/lib/roamspace && apt-mark showmanual > /var/lib/roamspace/packages && grep -qx git /var/lib/roamspace/packages
# Last, because these change most. Without the pictures: the text beside each says the same.
COPY docs/ /opt/roamspace/docs/
ENTRYPOINT ["/opt/roamspace/bin/tini", "--", "/opt/roamspace/bin/start-workspace"]
