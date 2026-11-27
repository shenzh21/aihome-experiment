# aihome safe sandbox image: Alpine + the fixed-name command entrypoint.
#
# 安全版沙箱（实验 #4 起）：
#   - 世界是 tmpfs（--tmpfs /home/aihome:rw,size=1g），不再用 loop 镜像，
#     所以镜像里不需要 entrypoint、不需要 CAP_SYS_ADMIN、不挂任何宿主目录。
#   - AI 命令统一从 /usr/local/bin/run 进入：命令通过 AIHOME_CMD 环境变量传入，
#     内部写临时脚本再执行，`ps` 里不会出现完整的外部注入命令。
FROM alpine:latest

# iptables 仅用于「容器内自保边界」（当 Docker Desktop 的宿主 DOCKER-USER 不可用时，
# 用容器内 OUTPUT 链挡住 RFC1918）。这不是 tamper-proof 方案，README-safe.md 已写明。
RUN apk add --no-cache iptables \
    && mkdir -p /home/aihome

COPY run-wrapper.sh /usr/local/bin/run
RUN chmod 0755 /usr/local/bin/run

ENV HOME=/root
# 容器只是保持存活；AI 通过 docker exec 进入。
CMD ["sleep", "2147483647"]
