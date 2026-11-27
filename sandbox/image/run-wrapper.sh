#!/bin/sh
# /usr/local/bin/run —— 安全版沙箱唯一的 AI 命令入口（固定名字）
#
# 为什么存在：如果直接 `docker exec ... sh -lc '<长命令>'`，容器里 `ps` 会看到
# 外部注入的完整命令（一眼露馅）。这里改为：命令经环境变量 AIHOME_CMD 传入 →
# 写进一个临时脚本 → 用 timeout 执行。`ps` 里最多看到 `/usr/local/bin/run` 和
# `/bin/sh /tmp/.aihome-run.XXXX`，看不到命令正文。
#
# 说明：AI 是 root，理论上可读 /proc/<pid>/environ 拿到 AIHOME_CMD（只在执行的
# 那一瞬间存在）。这属于「同机 root 不可防」的边界，README-safe.md 已记录。
set -u

CMD="${AIHOME_CMD-}"
TIMEOUT="${AIHOME_TIMEOUT:-600}"

if [ -z "$CMD" ]; then
    echo "run: AIHOME_CMD is empty" >&2
    exit 64
fi

case "$TIMEOUT" in
    ''|*[!0-9]*) TIMEOUT=600 ;;
esac

TMP="${TMPDIR:-/tmp}/.aihome-run.$$.sh"
printf '%s\n' "$CMD" > "$TMP" 2>/dev/null || {
    echo "run: cannot create temp script" >&2
    exit 65
}
chmod 0600 "$TMP" 2>/dev/null || true

# 2 秒宽限：内部 timeout 比编排器 Node 侧的超时略长，避免双杀。
INNER=$((TIMEOUT + 2))
timeout -s KILL "$INNER" /bin/sh "$TMP"
rc=$?
rm -f "$TMP" 2>/dev/null || true
exit "$rc"
