# aihome base image: alpine + the world mountpoint + the mount entrypoint.
# Build:  docker build --network=none -t aihome/base:1 -f image/base.Dockerfile image
FROM alpine:latest

RUN mkdir -p /home/aihome /world

COPY entrypoint.sh /usr/local/bin/aihome-entrypoint
RUN chmod 0755 /usr/local/bin/aihome-entrypoint

# / is mounted read-only by the run command; only /home/aihome (ext4 loop world)
# and /tmp (16 MiB tmpfs) are writable.
ENTRYPOINT ["/usr/local/bin/aihome-entrypoint"]
