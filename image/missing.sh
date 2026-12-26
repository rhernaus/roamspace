#!/bin/bash
# A command that is not there. Well-known tools are installed and run, by their exact name only. For what Debian has, this
# says how to get it.
name=$1 tool=
case $name in
  act | actionlint | age | ast-grep | btop | buf | consul | cosign | 'delta' | deno | dive | doctl | dotnet | duckdb | flyctl | gitleaks | gradle | hadolint | helm | \
    java | julia | k3d | k9s | kind | kubectl | kustomize | minikube | nomad | osv-scanner | packer | pandoc | poetry | protoc | rclone | restic | \
    ruff | semgrep | sops | terraform | tokei | trivy | usql | vault | watchexec | yt-dlp | zig) tool=$name ;;
  javac | jar | keytool) tool=java ;;
  mvn) tool=maven ;;
  cargo | rustc | rustup | rustfmt) tool=rust ;;
  aws) tool=awscli ;;
  az) tool=azure-cli ;;
  gcloud | gsutil) tool=gcloud ;;
  tofu) tool=opentofu ;;
esac
if [ -n "$tool" ] && [ -z "${ROAMSPACE_MISSING:-}" ]; then
  export ROAMSPACE_MISSING=1 # Not again, if it is still not there afterwards.
  echo "$name is not here yet. Installing it with: mise use -g $tool@latest" >&2
  if flock "/tmp/missing-$(id -u).lock" mise use -g "$tool@latest" >&2 && command=$(mise which "$name" 2> /dev/null); then
    unset ROAMSPACE_MISSING
    shift
    exec mise x -- "$command" "$@"
  fi
fi
echo "$name: command not found" >&2
packages=$(awk -v name="$name" '$1 == name {print $2}' /usr/local/lib/roamspace/commands 2> /dev/null | head -n 4 | paste -sd' ')
case $packages in
  '') echo "Debian has no such command. Look for it with \`apt-cache search\` or \`mise registry\`, or use \`npx\` or \`uvx\`." >&2 ;;
  *' '*) echo "It is in these Debian packages: $packages. Install one with: apt-get install -y <package>" >&2 ;;
  *) echo "Install it with: apt-get install -y $packages" >&2 ;;
esac
exit 127
