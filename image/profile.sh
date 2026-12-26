# The /etc/profile resets PATH, and agents often use login shells.
# Whoever comes in over SSH gets what the image and the service set.
[ -n "${CLAUDE_CONFIG_DIR:-}" ] || [ ! -r "/run/user/$(id -u)/roamspace" ] || . "/run/user/$(id -u)/roamspace"
export PATH=/state/home/.local/bin:/state/mise/shims:$PATH
