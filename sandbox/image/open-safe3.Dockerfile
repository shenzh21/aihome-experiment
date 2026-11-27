# aihome safe sandbox image v3: v2 工具链 + 无头 Chromium（AI 自己截图「看」画面）+ 中文字体
#
# 背景（v3 新增）：
#   - 镜像里预装 chromium-headless-shell，是给编排器的 look 工具用的：由 docker exec 在容器内
#     打开网页/本地文件截图，png 读回宿主后作为 image_url 内容追加进该 AI 自己的 messages，
#     它下一回合就"看见"了。不需要第二个视觉模型，也不需要把画面转成文字。
#   - 中文渲染依赖 font-noto-cjk（Alpine community 的 CJK 字体包），否则中文会显示成豆腐块。
#   - 版本无关：先 sed 把 dl-cdn 换成 aliyun（v2 实测快 ~30x）；若 apk update 失败，恢复官方源
#     再试一次，不锁 Alpine 版本（latest 走哪个分支都能构建）。
FROM alpine:latest

# 换成国内镜像源（main + community）；失败自动回退官方源重试
RUN sed -i 's/dl-cdn\.alpinelinux\.org/mirrors.aliyun.com/g' /etc/apk/repositories \
    && (apk update || (sed -i 's/mirrors\.aliyun\.com/dl-cdn.alpinelinux.org/g' /etc/apk/repositories && apk update))

# 基础工具链（同 v2）+ 无头 Chromium + CJK/西文可读字体
RUN apk add --no-cache \
    nodejs npm python3 py3-pip git curl ca-certificates iptables \
    chromium-headless-shell font-noto-cjk font-dejavu \
    && mkdir -p /home/aihome

COPY run-wrapper.sh /usr/local/bin/run
RUN chmod 0755 /usr/local/bin/run

ENV HOME=/root
CMD ["sleep", "2147483647"]
