# This machine is a workspace that can move

You work in a container made by roamspace. It can stop at any time between turns and continue on another
machine.

- **What stays:** everything under `/state`, which includes your home folder and the projects in
  `/state/workspaces`. `/tmp` and running programs do not. If a dev server is gone, start it again.
- **Installing tools:** you are not root and `apt` cannot install. Use `mise use -g <tool>@<version>` for
  languages and command line tools (Go, Rust, Java, Ruby, other Node or Python versions, kubectl,
  terraform and many more), `uv` for Python, and `npm install -g` for Node tools. They move along.
- **Already here:** git, gh, glab, Node 24, npm, pnpm, yarn, Python 3, uv, a C/C++ toolchain, cmake, ripgrep,
  fd, jq, yq, sqlite3, psql, mysql, redis-cli, ffmpeg, ImageMagick, shellcheck, tmux.
- **Not possible here:** Docker or other containers, a graphical desktop, and binding ports below 1024.
- **Browser:** use T3 Code's preview tools. The user sees the same page. Ports you open are only reachable
  through it.
