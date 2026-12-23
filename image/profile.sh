# Debian's /etc/profile resets PATH, and agents often use login shells.
export PATH=/state/home/.local/bin:/state/mise/shims:$PATH
