#!/bin/sh
# aihome entrypoint: attach the 1 GiB ext4 world image, mount it at /home/aihome,
# hide the raw image, then idle until the container is stopped.
#
# Required env:
#   AIHOME_IMG  path of the world image inside the container, e.g. /world/ai/world.img
#
# The container is started with only CAP_SYS_ADMIN (plus the loop devices), and
# this script is the only root process. AI shells run as uid 1000 and never see
# the raw image file.
set -u

IMG="${AIHOME_IMG:?aihome: AIHOME_IMG is not set}"
WORLDDIR=${IMG%/*}

log() { echo "aihome: $*"; }

# 1. find a free loop device among the passed-through /dev/loop*
LOOP=
for d in /dev/loop[0-9]*; do
    case "$d" in
        */loop-control) continue ;;
    esac
    [ -e "$d" ] || continue
    if losetup -a 2>/dev/null | grep -q "^${d}:"; then
        continue
    fi
    if losetup "$d" "$IMG" 2>/dev/null; then
        LOOP=$d
        break
    fi
done
if [ -z "$LOOP" ]; then
    log "ERROR: no free loop device found for $IMG"
    exit 3
fi
log "attached $IMG -> $LOOP"

# 2. mount the fixed-size ext4 world as the AI's only real home
if ! mount -n -t ext4 -o nosuid,nodev "$LOOP" /home/aihome; then
    log "ERROR: mount ext4 $LOOP failed (image corrupt? run start.ps1 again for e2fsck)"
    losetup -d "$LOOP" 2>/dev/null || true
    exit 4
fi
chmod 1777 /home/aihome 2>/dev/null || true
log "mounted ext4 world at /home/aihome (loop=$LOOP, $(df -h /home/aihome | tail -n 1 | awk '{print $2}') total)"

# 3. hide the raw image file from everything inside the container. The loop
#    device keeps its own open file handle, so the filesystem keeps working.
if umount "$WORLDDIR" 2>/dev/null; then
    log "raw image hidden (unmounted $WORLDDIR)"
else
    mount -o remount,bind,ro "$WORLDDIR" 2>/dev/null || true
    log "WARN: could not unmount $WORLDDIR (tried read-only remount)"
fi

# 4. idle; on docker stop (SIGTERM) flush + detach cleanly
cleanup() {
    umount /home/aihome 2>/dev/null || true
    losetup -d "$LOOP" 2>/dev/null || true
    log "world detached"
    exit 0
}
trap cleanup TERM INT

sleep 2147483647 &
wait $!
cleanup
