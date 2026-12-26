unshare -Ur chroot / true 2> /dev/null || export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox"
