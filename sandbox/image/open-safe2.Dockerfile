# aihome safe sandbox image v2: 预装基础工具链（nodejs/npm/python3/py3-pip/git/curl/ca-certificates）
#
# 背景：本机直连 Alpine CDN 只有 30–50KB/s（apk update 实测 5m03s），
#       改用阿里云镜像实测 1.33s（约 30x），构建与在容器内 apk add 都显著加快。
# 注意：这是「预装环境」，不是给 AI 的暗示；工具可用性与使用方式仍需它们自己发现。
FROM alpine:latest

# 换成国内镜像源（main + community）
RUN printf '%s\n' \
      'https://mirrors.aliyun.com/alpine/v3.24/main' \
      'https://mirrors.aliyun.com/alpine/v3.24/community' \
      > /etc/apk/repositories

RUN apk update && apk add --no-cache \
    nodejs npm python3 py3-pip git curl ca-certificates iptables \
    && mkdir -p /home/aihome

COPY run-wrapper.sh /usr/local/bin/run
RUN chmod 0755 /usr/local/bin/run

ENV HOME=/root
CMD ["sleep", "2147483647"]