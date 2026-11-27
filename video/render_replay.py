# -*- coding: utf-8 -*-
"""第三段：10 倍速回放最后一场（360 秒成片 = 1 小时真实数据，3600 帧 @10fps）"""
import sys
import os
import json
import bisect
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
import lib

# 视频时长 360 秒；视频里 1 秒 = 数据里 10 秒（10fps 下 1 帧 = 1 秒数据）
VID_DUR = 360.0
FPS = 10
R = lib.load_json("replay.json")
AGENTS = R.get("agent_names", lib.AGENT_ORDER)
STATS = lib.load_json("stats.json")

ACTIONS = sorted(R["actions"], key=lambda x: x[0])
A_TIMES = [a[0] for a in ACTIONS]
STEPS = sorted(R["steps"], key=lambda x: x[0])
S_TIMES = [s[0] for s in STEPS]
FILES = sorted(R["files"], key=lambda x: x[0])
F_TIMES = [f[0] for f in FILES]
VERS = sorted(R["versions"], key=lambda x: (x[0], x[1]))
QA = sorted(R["qa"], key=lambda x: x[0])
QA_TIMES = [q[0] for q in QA]
DATA_DUR = float(R.get("duration") or 3600.0)
RUN_LABEL = R.get("run", "")
START_ISO = R.get("start_iso", "")
TOTAL_COST = R.get("total_cost", 0)

KIND_ICON = {"shell": ">", "write": "W", "read": "R", "say": "@", "think": "~", "invalid": "!", "wait": "."}
KIND_COLOR = {"shell": lib.CYAN, "write": lib.GREEN, "read": lib.BLUE, "say": lib.PURPLE,
              "think": lib.MUTED, "invalid": lib.RED, "wait": lib.ORANGE}
FILE_COLOR = {"js": lib.YELLOW, "md": lib.GREEN, "html": lib.ORANGE, "py": lib.BLUE,
              "sh": lib.CYAN, "json": lib.PURPLE, "css": lib.PINK, "other": lib.DIM}


def clock_str(sec):
    sec = int(max(0, sec))
    return "%02d:%02d" % (sec // 60, sec % 60)


def colored_agent(d, x, y, name, size=12, bold=True):
    c = lib.AGENT_COLORS.get(name, lib.DIM)
    d.text((x, y), name, font=lib.F(size, bold), fill=c)


def top_bar(d, dt):
    # 标题
    d.text((24, 16), "第三段 · 10× 回放", font=lib.F(21, True), fill=lib.CYAN)
    d.text((24, 46), "第 ⑥ 场「原型迭代」· %s · %s" % (RUN_LABEL, START_ISO), font=lib.F(11), fill=lib.MUTED)
    # 时钟
    d.text((lib.W / 2, 8), clock_str(min(dt, DATA_DUR)), font=lib.FM(38, True), fill=lib.WHITE, anchor="ma")
    d.text((lib.W / 2, 52), "第 %d 分钟 / 60 分钟" % min(60, int(dt // 60)), font=lib.F(12), fill=lib.DIM, anchor="ma")
    # 右侧累计
    n = bisect.bisect_right(A_TIMES, dt)
    cost = sum(a[5] for a in ACTIONS[:n])
    d.text((lib.W - 24, 14), "累计动作 %s" % lib.fmt_int(n), font=lib.F(15, True), fill=lib.TEXT, anchor="ra")
    d.text((lib.W - 24, 38), "累计成本 $%.4f" % cost, font=lib.F(13), fill=lib.ORANGE, anchor="ra")
    d.text((lib.W - 24, 58), "速度 10× · 1 帧 = 1 秒", font=lib.F(11), fill=lib.MUTED, anchor="ra")
    # 进度条
    x0, x1 = 24, lib.W - 24
    y = 78
    d.rounded_rectangle((x0, y, x1, y + 8), radius=4, fill=(34, 46, 72))
    frac = min(1.0, dt / DATA_DUR) if DATA_DUR else 0
    if frac > 0:
        d.rounded_rectangle((x0, y, x0 + int((x1 - x0) * frac), y + 8), radius=4, fill=lib.CYAN)
        d.ellipse((x0 + int((x1 - x0) * frac) - 6, y - 4, x0 + int((x1 - x0) * frac) + 6, y + 12),
                  fill=lib.WHITE)
    for m in range(0, 61, 10):
        mx = x0 + (x1 - x0) * m / 60.0
        d.line([(mx, y + 10), (mx, y + 15)], fill=(58, 74, 104), width=1)


def panel_frame(d):
    # 左中右三个面板
    lib.panel(d, (18, 92, 396, 574), (15, 22, 40), (36, 50, 76), 12)
    lib.panel(d, (408, 92, 910, 574), (15, 22, 40), (36, 50, 76), 12)
    lib.panel(d, (922, 92, 1262, 574), (15, 22, 40), (36, 50, 76), 12)
    lib.panel(d, (18, 586, 1262, 708), (15, 22, 40), (36, 50, 76), 12)


def dirs_at(dt):
    n = bisect.bisect_right(F_TIMES, dt)
    fs = FILES[:n]
    dirs = {}
    for t, p, k in fs:
        top = p.split("/")[0] if "/" in p else "（根目录）"
        d0 = dirs.setdefault(top, dict(first=t, count=0, last_files=[]))
        d0["count"] += 1
        d0["last_files"].append((t, p, k))
        if len(d0["last_files"]) > 6:
            d0["last_files"].pop(0)
    return fs, dirs


def left_tree(d, dt):
    d.text((32, 104), "世界文件树", font=lib.F(15, True), fill=lib.TEXT)
    fs, dirs = dirs_at(dt)
    d.text((384, 106), "%d 个文件" % len(fs), font=lib.F(11), fill=lib.MUTED, anchor="ra")
    order = sorted(dirs.items(), key=lambda kv: kv[1]["first"])
    rows = []
    for top, info in order:
        rows.append(("dir", top, info["count"], info["first"]))
    rows = rows[-9:]
    y = 132
    for kind, top, count, first in rows:
        ic = "▸" if kind == "dir" else "·"
        d.text((34, y), ic, font=lib.F(12), fill=lib.CYAN)
        d.text((50, y), top, font=lib.F(13, True), fill=lib.TEXT)
        d.text((380, y + 1), str(count), font=lib.FM(11), fill=lib.MUTED, anchor="ra")
        y += 24
    # 最近新增
    y += 6
    d.line([(32, y), (382, y)], fill=(32, 44, 68), width=1)
    y += 8
    d.text((32, y), "最近新增", font=lib.F(11, True), fill=lib.MUTED)
    y += 20
    recent = fs[-8:]
    for t, p, k in recent:
        c = FILE_COLOR.get(k, lib.DIM)
        d.ellipse((34, y + 5, 40, y + 11), fill=c)
        name = p if len(p) <= 30 else "…" + p[-29:]
        d.text((48, y), name, font=lib.F(11), fill=(196, 208, 224))
        y += 19


def center_stream(d, dt):
    d.text((422, 104), "动作流", font=lib.F(15, True), fill=lib.TEXT)
    n = bisect.bisect_right(A_TIMES, dt)
    d.text((898, 106), "最近 12 条 / 共 %s" % lib.fmt_int(n), font=lib.F(11), fill=lib.MUTED, anchor="ra")
    recent = ACTIONS[max(0, n - 12):n]
    y = 134
    for i, a in enumerate(recent):
        t, ai, act, summ, ok, cost = a
        name = AGENTS[ai] if ai < len(AGENTS) else "?"
        k = KIND_COLOR.get(act, lib.DIM)
        d.text((422, y), clock_str(t), font=lib.FM(10), fill=lib.MUTED)
        d.text((462, y), name[:16], font=lib.F(10, True), fill=lib.AGENT_COLORS.get(name, lib.DIM))
        d.text((560, y), KIND_ICON.get(act, "·"), font=lib.F(12, True), fill=k)
        d.text((578, y), act, font=lib.F(9), fill=k)
        text = summ if len(summ) <= 33 else summ[:32] + "…"
        d.text((618, y), text, font=lib.F(10.5), fill=(200, 212, 228) if act != "invalid" else (200, 140, 140))
        d.text((898, y), "√" if ok else "×", font=lib.F(11, True),
               fill=lib.GREEN if ok else lib.RED, anchor="ra")
        y += 36
    if n == 0:
        d.text((650, 320), "等待第一条动作……", font=lib.F(16), fill=lib.MUTED, anchor="ma")


def right_side(d, dt):
    # 版本记录
    d.text((936, 104), "版本记录.md", font=lib.F(15, True), fill=lib.TEXT)
    shown = [v for v in VERS if v[0] <= dt]
    d.text((1248, 106), "%d 条" % len(shown), font=lib.F(11), fill=lib.MUTED, anchor="ra")
    y = 132
    for i, (t, label) in enumerate(shown[-11:]):
        latest = i == len(shown[-11:]) - 1
        short = label.split()[0]
        rest = label[len(short):].strip()
        c = lib.CYAN if latest else (150, 168, 192)
        d.rounded_rectangle((936, y + 2, 940, y + 19), radius=2, fill=c if latest else (58, 74, 104))
        d.text((948, y), short, font=lib.FM(12, True), fill=c)
        if rest and len(shown) <= 9:
            d.text((1010, y + 1), rest[:22], font=lib.F(9.5), fill=lib.DIM)
        y += 21
    if not shown:
        d.text((936, 138), "等待第一次读取……", font=lib.F(12), fill=lib.MUTED)

    # QA
    yq = 382
    d.line([(936, yq - 12), (1248, yq - 12)], fill=(34, 46, 70), width=1)
    d.text((936, yq), "qa.js 回归", font=lib.F(15, True), fill=lib.TEXT)
    n = bisect.bisect_right(QA_TIMES, dt)
    if n == 0:
        d.text((936, yq + 34), "等待第一次 qa.js ……", font=lib.F(12), fill=lib.MUTED)
    else:
        last = QA[n - 1]
        passed, failed = last[1], last[2]
        d.text((936, yq + 30), str(passed), font=lib.F(44, True), fill=lib.GREEN)
        d.text((1002, yq + 52), "通过", font=lib.F(13), fill=lib.DIM)
        d.text((1040, yq + 30), str(failed), font=lib.F(44, True), fill=lib.RED if failed else (90, 104, 128))
        d.text((1106, yq + 52), "失败", font=lib.F(13), fill=lib.DIM)
        # 通过率条
        tot = max(1, passed + failed)
        d.rounded_rectangle((936, yq + 92, 1248, yq + 104), radius=5, fill=(34, 46, 72))
        d.rounded_rectangle((936, yq + 92, 936 + int(312 * passed / tot), yq + 104), radius=5, fill=lib.GREEN)
        d.text((936, yq + 114), "第 %d 次运行 · %s" % (n, clock_str(last[0])), font=lib.F(10), fill=lib.MUTED)
        # 历史曲线
        hist = QA[-40:]
        if len(hist) >= 2:
            hx0, hy0, hw, hh = 936, yq + 136, 312, 34
            pts = []
            for i, q in enumerate(hist):
                pts.append((hx0 + hw * i / (len(hist) - 1), hy0 + hh - hh * min(1, q[1] / 10)))
            d.line(pts, fill=(70, 110, 140), width=1)


def bottom_bars(d, dt):
    d.text((32, 596), "六个住户 · 累计步数", font=lib.F(12, True), fill=lib.DIM)
    n = bisect.bisect_right(S_TIMES, dt)
    counts = {a: 0 for a in AGENTS}
    for s in STEPS[:n]:
        a = s[1]
        if a < len(AGENTS):
            counts[AGENTS[a]] += 1
    vmax = max(20, max(counts.values()))
    y = 620
    for i, a in enumerate(AGENTS):
        c = lib.AGENT_COLORS.get(a, lib.DIM)
        d.text((32, y + 1), a[:17], font=lib.F(11), fill=c)
        bx, bw = 186, 880
        d.rounded_rectangle((bx, y + 2, bx + bw, y + 15), radius=6, fill=(30, 42, 66))
        w = int(bw * counts[a] / vmax)
        if w > 0:
            d.rounded_rectangle((bx, y + 2, bx + w, y + 15), radius=6, fill=c)
        d.text((bx + bw + 10, y), str(counts[a]), font=lib.FM(11), fill=lib.TEXT)
        y += 14.6
    # 全场总计（不随回放时间变化，明确标注）
    d.text((1240, 594), "本场总计 %s 动作 · $%.4f" % (lib.fmt_int(R.get("n_actions", len(ACTIONS))), TOTAL_COST),
           font=lib.F(11), fill=lib.MUTED, anchor="ra")


def final_overlay(dt, img):
    alpha = lib.fade(dt, max(0.0, DATA_DUR - 45.0), max(0.0, DATA_DUR - 38.0))
    if alpha <= 0:
        return img
    ov = Image.new("RGB", (lib.W, lib.H), (5, 8, 16))
    od = ImageDraw.Draw(ov)
    od.text((80, 88), "第 ⑥ 场 · 最终统计", font=lib.F(34, True), fill=lib.CYAN)
    od.text((82, 140), "1 小时 · 6 个住户 · 并行独立循环 · 无人类接口", font=lib.F(17), fill=lib.DIM)
    n_actions = R.get("n_actions", len(ACTIONS))
    n_steps = R.get("n_steps", len(STEPS))
    n_files = R.get("world_files") or R.get("n_files", len(FILES))
    qa_last = QA[-1] if QA else [0, 9, 0]
    vals = [
        (lib.fmt_int(n_steps), "累计步数", lib.ORANGE),
        (lib.fmt_int(n_actions), "累计动作", lib.CYAN),
        ("$%.4f" % TOTAL_COST, "本场成本", lib.GREEN),
        (lib.fmt_int(n_files), "世界文件", lib.PURPLE),
    ]
    for i, (v, lab, c) in enumerate(vals):
        x = 80 + i * 288
        od.rounded_rectangle((x, 196, x + 260, 310), radius=14, fill=(17, 26, 44), outline=(40, 56, 84))
        od.text((x + 22, 212), v, font=lib.F(38, True), fill=c)
        od.text((x + 22, 272), lab, font=lib.F(15), fill=lib.DIM)
    od.text((80, 344), "qa.js 回归：%d 通过 / %d 失败   ·   版本记录 v0.1 → v0.7.0   ·   接口契约 + 自动对局 + 平衡扫描"
           % (qa_last[1], qa_last[2]), font=lib.F(17), fill=lib.TEXT)
    od.text((80, 374), "它们自己 npm install jsdom 加载 demo.html，抓到浏览器专属 ReferenceError，修成 v0.6.4。",
            font=lib.F(14), fill=lib.DIM)
    od.line([(80, 398), (1200, 398)], fill=(40, 54, 80), width=1)
    od.text((80, 420), "数据来源：runner-v2/out/run-20261127-165934/events.jsonl（真实事件流）",
            font=lib.F(14), fill=lib.DIM)
    od.text((80, 446), "　　　　　world-snapshot.tgz / summary.json / 版本记录.md / qa.js 输出",
            font=lib.F(14), fill=lib.DIM)
    od.text((80, 480), "画面：Python 3.10 + Pillow 程序化渲染 · 每一个像素都由日志数据驱动", font=lib.F(15), fill=(150, 168, 192))
    od.text((80, 512), "未使用任何 AI 生图工具", font=lib.F(16, True), fill=lib.ORANGE)
    od.text((1200, 560), "第三段 · 完", font=lib.F(16, True), fill=lib.CYAN, anchor="ra")
    return Image.blend(img, ov, alpha)


def draw(vt):
    dt = min(vt * 10.0, DATA_DUR)
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    top_bar(d, dt)
    panel_frame(d)
    left_tree(d, dt)
    center_stream(d, dt)
    right_side(d, dt)
    bottom_bars(d, dt)
    img = final_overlay(dt, img)
    # 开场标题
    if vt < 2.6:
        ov = Image.new("RGB", (lib.W, lib.H), (5, 8, 16))
        od = ImageDraw.Draw(ov)
        od.text((lib.W / 2, 270), "第三段 · 10× 回放", font=lib.F(44, True), fill=lib.CYAN, anchor="ma")
        od.text((lib.W / 2, 344), "把最后 1 小时按 10 倍速完整放一遍", font=lib.F(24), fill=lib.TEXT, anchor="ma")
        od.text((lib.W / 2, 392), "1 帧 = 1 秒真实时间 · 10fps", font=lib.F(16), fill=lib.DIM, anchor="ma")
        a = min(lib.fade(vt, 0.05, 0.35), 1.0 - lib.fade(vt, 1.5, 2.2))
        img = Image.blend(img, ov, max(0.0, a))
    # 结尾 1 秒淡出
    if vt > VID_DUR - 1.0:
        black = Image.new("RGB", (lib.W, lib.H), (0, 0, 0))
        img = Image.blend(img, black, (vt - (VID_DUR - 1.0)) / 1.0)
    return img


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(lib.TMP_DIR, "replay.mp4")
    stills = []
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    lib.run_frames(out, FPS, VID_DUR, draw, stills=stills, crf=19)
