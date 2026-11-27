# aihome safe sandbox image v2: 预装基础工具链（nodejs/npm/python3/py3-pip/git/curl/ca-certificates）
#
# 背景：本机直连 Alpine CDN 只有 30–50KB/s（apk update 实测 5m03s），
#       改用阿里云镜像实测 1.33s（约 30x），构建与在容器内 apk add 都显著加快。
# 注意：这是「预装环境」，不是给 AI 的暗示；工具可用性与使用方式仍需它们自己发现。
#
# 基础镜像不锁版本（alpine:latest）；apk 源也不写死 Alpine 版本号：
#   只把基础镜像自带的 /etc/apk/repositories 里的官方域名换成镜像站域名，
#   版本路径（vX.Y/...）沿用基础镜像自己的，Alpine 升级后不会因写死路径而 404。
#   镜像站不可达时自动回退官方源再试一次，保证国内/海外都能构建。
FROM alpine:latest

ARG APK_MIRROR=https://mirrors.aliyun.com

RUN sed -i "s|https://dl-cdn.alpinelinux.org|${APK_MIRROR}|" /etc/apk/repositories \
    && { apk update && apk add --no-cache \
             nodejs npm python3 py3-pip git curl ca-certificates iptables \
         || { echo "[build] apk mirror unavailable, retrying with official source"; \
              sed -i "s|${APK_MIRROR}|https://dl-cdn.alpinelinux.org|" /etc/apk/repositories; \
              apk update && apk add --no-cache \
                  nodejs npm python3 py3-pip git curl ca-certificates iptables; }; } \
    && mkdir -p /home/aihome

COPY run-wrapper.sh /usr/local/bin/run
RUN chmod 0755 /usr/local/bin/run

ENV HOME=/root
CMD ["sleep", "2147483647"]
