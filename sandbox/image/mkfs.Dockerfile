# aihome mkfs helper image: used ONLY on the Windows host to create / fsck the
# 1 GiB ext4 world image. It is never used as the AI sandbox.
# Build:  docker build -t aihome/mkfs:1 -f image/mkfs.Dockerfile image
# (needs network once, to run "apk add e2fsprogs")
FROM alpine:latest

RUN apk add --no-cache e2fsprogs
