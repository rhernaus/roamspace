# Debian's /etc/profile resets PATH, and agents often use login shells.
# Not for root, because agents can write there.
[ "$(id -u)" = 0 ] || export PATH=/state/home/.local/bin:/state/mise/shims:$PATH
