# -*- coding: utf-8 -*-
"""第三段（v2）：关键片段精选 + 20× 回放。

片段按 events.jsonl 真实时间选取，段间用「跳过 N 分钟 →」过渡卡连接；
段内基准 20×，关键动作 8–15×。顶部时钟仍显示真实分钟数。
30fps 输出：dt = seg_start + (vt - out_start) * speed。
"""
import sys
import os
import bisect
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
import lib

FPS = 25

# (数据起点s, 数据终点s, 速度, 标题, 副标题, 强调色)
SEGMENTS = [
    (0, 180, 10, "00:18  第一个文件落盘 / 开题", "maze.py 与 版本记录.md 同时出现；六人开始各自认领", lib.CYAN),
    (250, 410, 20, "04:10  第一份 qa.js：0 通过 / 1 失败", "glm 写好 qa.js，core.js 还拼不起来——回归是红的", lib.RED),
    (600, 930, 15, "11:25  core.js 首次加载成功（qa 随后转绿）", "minimax 第一次跑通「加载 core.js」；随后 6 通过 / 0 失败", lib.GREEN),
    (930, 1100, 15, "16:01  demo.html 出现 · v0.3 敌人 AI 接入", "浏览器可玩页落地；v0.3 / v0.3.1 写进版本记录", lib.ORANGE),
    (1100, 1200, 10, "18:10  v0.4.1 存档码导出 / 导入", "E 导出 → 刷新 → I 导入，由住户自己验收", lib.PURPLE),
    (1740, 1960, 15, "30:31  npm install jsdom：28 包 / 30 秒", "预装了 node 却没有浏览器，deepseek 自己把 jsdom 拉进世界", lib.BLUE),
    (2110, 2330, 15, "35:34  版本记录到 v0.7.0 · qa 9 / 0", "平衡第一步：让 sim 能走到深层；qa.js 稳定全绿", lib.GREEN),
    (2660, 2900, 10, "45:01  jsdom 抓到浏览器专属 ReferenceError → v0.6.4", "root is not defined @ items_bridge.js:76；修好工厂传参并写进文件头", lib.RED),
    (3480, 3575, 8, "58:45  Boss 通关 bug 定位（qwen 推理）", "core.js L213 把 boss:2 写成 boss:1 → 深渊领主杀死也永远不触发 win", lib.PURPLE),
    (3575, 3612, 5, "59:30  最后 1 分钟：6 人仍在跑 → 到点被杀", "deepseek 在跑 node sim.js 平衡扫描；18:00 硬计时到点", lib.ORANGE),
]

TRANS = 0.9  # 过渡卡时长
FINAL = 5.2  # 结尾统计

R = lib.load_json("replay.json")
AGENTS = R.get("agent_names", lib.AGENT_ORDER)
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

# ---------- 时间轴 ----------
PIECES = []  # (kind, out_start, out_dur, seg_idx)
tcur = 0.0
for i, (s, e, sp, title, sub, color) in enumerate(SEGMENTS):
    if i > 0:
        gap = s - SEGMENTS[i - 1][1]
        if gap >= 15:
            PIECES.append(("trans", tcur, TRANS, i, gap))
            tcur += TRANS
    out_dur = (e - s) / sp
    PIECES.append(("seg", tcur, out_dur, i, 0))
    tcur += out_dur
REPLAY_DUR = tcur
TOTAL_DUR = REPLAY_DUR + FINAL
P_STARTS = [p[1] for p in PIECES]


def fmt_gap(sec):
    sec = int(round(sec))
    m, s = divmod(sec, 60)
    if m and s:
        return "%d 分 %d 秒" % (m, s)
    if m:
        return "%d 分钟" % m
    return "%d 秒" % s


def clock_str(sec):
    sec = int(max(0, sec))
    return "%02d:%02d" % (sec // 60, sec % 60)


def cur_state(vt):
    """返回 (kind, seg_idx, data_t, speed)"""
    i = bisect.bisect_right(P_STARTS, vt) - 1
    i = max(0, min(i, len(PIECES) - 1))
    kind, st, dur, seg, gap = PIECES[i]
    if kind == "trans":
        prev = SEGMENTS[seg - 1]
        return "trans", seg, prev[1], 0, gap, (vt - st) / dur
    s, e, sp, title, sub, color = SEGMENTS[seg]
    return "seg", seg, s + (vt - st) * sp, sp, 0, 0


# ---------- UI（沿用 v1 回放布局） ----------
def top_bar(d, dt, speed, seg_idx):
    d.text((24, 16), "第三段 · 关键片段精选", font=lib.F(21, True), fill=lib.CYAN)
    d.text((24, 46), "第 ⑥ 场「原型迭代」· %s · 片段 %d / %d" % (RUN_LABEL, seg_idx + 1, len(SEGMENTS)),
           font=lib.F(11), fill=lib.MUTED)
    d.text((lib.W / 2, 8), clock_str(min(dt, 3600)), font=lib.FM(38, True), fill=lib.WHITE, anchor="ma")
    d.text((lib.W / 2, 52), "第 %d 分钟 / 60 分钟" % min(60, int(dt // 60)), font=lib.F(12), fill=lib.DIM, anchor="ma")
    n = bisect.bisect_right(A_TIMES, dt)
    cost = sum(a[5] for a in ACTIONS[:n])
    d.text((lib.W - 24, 14), "累计动作 %s" % lib.fmt_int(n), font=lib.F(15, True), fill=lib.TEXT, anchor="ra")
    d.text((lib.W - 24, 38), "累计成本 $%.4f" % cost, font=lib.F(13), fill=lib.ORANGE, anchor="ra")
    if speed:
        d.text((lib.W - 24, 58), "%d× 快进" % speed, font=lib.F(13, True), fill=lib.CYAN, anchor="ra")
    x0, x1 = 24, lib.W - 24
    y = 78
    d.rounded_rectangle((x0, y, x1, y + 8), radius=4, fill=(34, 46, 72))
    frac = min(1.0, dt / DATA_DUR) if DATA_DUR else 0
    if frac > 0:
        d.rounded_rectangle((x0, y, x0 + int((x1 - x0) * frac), y + 8), radius=4, fill=lib.CYAN)
        d.ellipse((x0 + int((x1 - x0) * frac) - 6, y - 4, x0 + int((x1 - x0) * frac) + 6, y + 12), fill=lib.WHITE)


def panel_frame(d):
    lib.panel(d, (18, 92, 396, 574), (15, 22, 40), (36, 50, 76), 12)
    lib.panel(d, (408, 92, 910, 574), (15, 22, 40), (36, 50, 76), 12)
    lib.panel(d, (922, 92, 1262, 574), (15, 22, 40), (36, 50, 76), 12)
    lib.panel(d, (18, 586, 1262, 708), (15, 22, 40), (36, 50, 76), 12)


def left_tree(d, dt):
    d.text((32, 104), "世界文件树", font=lib.F(15, True), fill=lib.TEXT)
    n = bisect.bisect_right(F_TIMES, dt)
    fs = FILES[:n]
    dirs = {}
    for t, p, k in fs:
        top = p.split("/")[0] if "/" in p else "（根目录）"
        dd = dirs.setdefault(top, dict(first=t, count=0))
        dd["count"] += 1
    d.text((384, 106), "%d 个文件" % len(fs), font=lib.F(11), fill=lib.MUTED, anchor="ra")
    order = sorted(dirs.items(), key=lambda kv: kv[1]["first"])[-9:]
    y = 132
    for top, info in order:
        d.text((34, y), "▸", font=lib.F(12), fill=lib.CYAN)
        d.text((50, y), top, font=lib.F(13, True), fill=lib.TEXT)
        d.text((380, y + 1), str(info["count"]), font=lib.FM(11), fill=lib.MUTED, anchor="ra")
        y += 24
    y += 6
    d.line([(32, y), (382, y)], fill=(32, 44, 68), width=1)
    y += 8
    d.text((32, y), "最近新增", font=lib.F(11, True), fill=lib.MUTED)
    y += 20
    for t, p, k in fs[-8:]:
        c = FILE_COLOR.get(k, lib.DIM)
        d.ellipse((34, y + 5, 40, y + 11), fill=c)
        name = p if len(p) <= 30 else "…" + p[-29:]
        d.text((48, y), name, font=lib.F(11), fill=(196, 208, 224))
        y += 19


def center_stream(d, dt):
    d.text((422, 104), "动作流", font=lib.F(15, True), fill=lib.TEXT)
    n = bisect.bisect_right(A_TIMES, dt)
    d.text((898, 106), "最近 10 条 / 共 %s" % lib.fmt_int(n), font=lib.F(11), fill=lib.MUTED, anchor="ra")
    recent = ACTIONS[max(0, n - 10):n]
    y = 134
    for a in recent:
        t, ai, act, summ, ok, cost = a
        name = AGENTS[ai] if ai < len(AGENTS) else "?"
        k = KIND_COLOR.get(act, lib.DIM)
        d.text((422, y), clock_str(t), font=lib.FM(10), fill=lib.MUTED)
        d.text((462, y), name[:16], font=lib.F(10, True), fill=lib.AGENT_COLORS.get(name, lib.DIM))
        d.text((560, y), KIND_ICON.get(act, "·"), font=lib.F(12, True), fill=k)
        d.text((578, y), act, font=lib.F(9), fill=k)
        text = summ if len(summ) <= 33 else summ[:32] + "…"
        d.text((618, y), text, font=lib.F(10.5), fill=(200, 212, 228) if act != "invalid" else (200, 140, 140))
        if act == "think":
            d.text((898, y), "·", font=lib.F(12, True), fill=lib.MUTED, anchor="ra")
        else:
            d.text((898, y), "√" if ok else "×", font=lib.F(11, True), fill=lib.GREEN if ok else lib.RED, anchor="ra")
        y += 36


def right_side(d, dt):
    d.text((936, 104), "版本记录.md", font=lib.F(15, True), fill=lib.TEXT)
    shown = [v for v in VERS if v[0] <= dt]
    d.text((1248, 106), "%d 条" % len(shown), font=lib.F(11), fill=lib.MUTED, anchor="ra")
    y = 132
    for label_t, label in shown[-11:]:
        latest = label_t == shown[-1][0]
        short = label.split()[0]
        c = lib.CYAN if latest else (150, 168, 192)
        d.rounded_rectangle((936, y + 2, 940, y + 19), radius=2, fill=c if latest else (58, 74, 104))
        d.text((948, y), short, font=lib.FM(12, True), fill=c)
        rest = label[len(short):].strip()
        if rest:
            d.text((1012, y + 1), rest[:20], font=lib.F(9.5), fill=lib.DIM)
        y += 21
    if not shown:
        d.text((936, 138), "等待第一次读取……", font=lib.F(12), fill=lib.MUTED)
    yq = 386
    d.line([(936, yq - 12), (1248, yq - 12)], fill=(34, 46, 70), width=1)
    d.text((936, yq), "qa.js 回归", font=lib.F(15, True), fill=lib.TEXT)
    n = bisect.bisect_right(QA_TIMES, dt)
    if n == 0:
        d.text((936, yq + 34), "等待第一次 qa.js ……", font=lib.F(12), fill=lib.MUTED)
    else:
        last = QA[n - 1]
        passed, failed = last[1], last[2]
        d.text((936, yq + 30), str(passed), font=lib.F(44, True), fill=lib.GREEN if failed == 0 else lib.DIM)
        d.text((1002, yq + 52), "通过", font=lib.F(13), fill=lib.DIM)
        d.text((1040, yq + 30), str(failed), font=lib.F(44, True), fill=lib.RED if failed else (90, 104, 128))
        d.text((1106, yq + 52), "失败", font=lib.F(13), fill=lib.DIM)
        tot = max(1, passed + failed)
        d.rounded_rectangle((936, yq + 92, 1248, yq + 104), radius=5, fill=(34, 46, 72))
        d.rounded_rectangle((936, yq + 92, 936 + int(312 * passed / tot), yq + 104), radius=5,
                            fill=lib.GREEN if failed == 0 else lib.ORANGE)
        d.text((936, yq + 114), "第 %d 次运行 · %s" % (n, clock_str(last[0])), font=lib.F(10), fill=lib.MUTED)


def bottom_bars(d, dt):
    d.text((32, 596), "六个住户 · 累计步数", font=lib.F(12, True), fill=lib.DIM)
    n = bisect.bisect_right(S_TIMES, dt)
    counts = {a: 0 for a in AGENTS}
    for s in STEPS[:n]:
        if s[1] < len(AGENTS):
            counts[AGENTS[s[1]]] += 1
    vmax = max(20, max(counts.values()))
    y = 620
    for a in AGENTS:
        c = lib.AGENT_COLORS.get(a, lib.DIM)
        d.text((32, y + 1), a[:17], font=lib.F(11), fill=c)
        bx, bw = 186, 880
        d.rounded_rectangle((bx, y + 2, bx + bw, y + 15), radius=6, fill=(30, 42, 66))
        w = int(bw * counts[a] / vmax)
        if w > 0:
            d.rounded_rectangle((bx, y + 2, bx + w, y + 15), radius=6, fill=c)
        d.text((bx + bw + 10, y), str(counts[a]), font=lib.FM(11), fill=lib.TEXT)
        y += 14.6
    d.text((1240, 594), "本场总计 %s 动作 · $%.4f" % (lib.fmt_int(R.get("n_actions", len(ACTIONS))), TOTAL_COST),
           font=lib.F(11), fill=lib.MUTED, anchor="ra")


def caption(d, seg_idx, data_t, speed, vt_piece, dur_piece):
    s, e, sp, title, sub, color = SEGMENTS[seg_idx]
    k = min(lib.fade(vt_piece, 0.0, 0.35), 1.0 - lib.fade(vt_piece, dur_piece - 0.45, dur_piece - 0.1))
    if k <= 0:
        return
    x0, x1 = 420, 898
    y0, y1 = 496, 566
    d.rounded_rectangle((x0, y0, x1, y1), radius=10, fill=(14, 21, 38), outline=(46, 64, 96))
    d.rounded_rectangle((x0 + 1, y0 + 8, x0 + 6, y1 - 8), radius=2, fill=color)
    maxw = (x1 - 24) - (x0 + 18) - 76
    tf = lib.F(16, True)
    for sz in (16, 15, 14, 13, 12):
        tf = lib.F(sz, True)
        if d.textlength(title, font=tf) <= maxw:
            break
    d.text((x0 + 18, y0 + 8), title, font=tf, fill=lib.TEXT)
    sf = lib.F(11)
    for sz in (11, 10, 9, 8):
        sf = lib.F(sz)
        if d.textlength(sub, font=sf) <= maxw + 30:
            break
    d.text((x0 + 18, y0 + 36), sub, font=sf, fill=lib.DIM)
    d.text((x1 - 14, y0 + 8), "%d×" % speed, font=lib.F(14, True), fill=color, anchor="ra")
    d.text((x1 - 14, y0 + 36), "片段 %d/%d" % (seg_idx + 1, len(SEGMENTS)), font=lib.F(10), fill=lib.MUTED, anchor="ra")


def transition(d, seg_idx, gap, frac):
    next_seg = SEGMENTS[seg_idx]
    # 暗化
    d.rectangle((0, 0, lib.W, lib.H), fill=(6, 9, 18))
    k = min(lib.fade(frac, 0.0, 0.18), 1.0 - lib.fade(frac, 0.8, 1.0))
    c = next_seg[5]
    d.text((lib.W / 2, 258), "跳过 %s" % fmt_gap(gap), font=lib.F(44, True), fill=lib.WHITE, anchor="ma")
    d.text((lib.W / 2, 330), "→", font=lib.F(46, True), fill=c, anchor="ma")
    d.text((lib.W / 2, 404), next_seg[3], font=lib.F(20, True), fill=c, anchor="ma")
    d.text((lib.W / 2, 442), next_seg[4], font=lib.F(14), fill=lib.DIM, anchor="ma")
    d.text((lib.W / 2, 520), "关键片段 %d / %d" % (seg_idx + 1, len(SEGMENTS)), font=lib.F(13), fill=(110, 128, 152), anchor="ma")


def kill_banner(d, dt):
    if dt < 3600:
        return
    d.rounded_rectangle((lib.W / 2 + 150, 16, lib.W / 2 + 282, 44), radius=8, fill=(70, 20, 24), outline=lib.RED, width=1)
    d.text((lib.W / 2 + 216, 23), "KILLED  18:00", font=lib.F(13, True), fill=lib.RED, anchor="ma")


def final_overlay(dt, img):
    alpha = lib.fade(dt, 3612.0, 3616.0) if dt >= 3600 else 0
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
    vals = [(lib.fmt_int(n_steps), "累计步数", lib.ORANGE), (lib.fmt_int(n_actions), "累计动作", lib.CYAN),
            ("$%.4f" % TOTAL_COST, "本场成本", lib.GREEN), (lib.fmt_int(n_files), "世界文件", lib.PURPLE)]
    for i, (v, lab, c) in enumerate(vals):
        x = 80 + i * 288
        od.rounded_rectangle((x, 196, x + 260, 310), radius=14, fill=(17, 26, 44), outline=(40, 56, 84))
        od.text((x + 22, 212), v, font=lib.F(38, True), fill=c)
        od.text((x + 22, 272), lab, font=lib.F(15), fill=lib.DIM)
    od.text((80, 344), "qa.js 回归：%d 通过 / %d 失败   ·   版本记录 v0.1 → v0.7.0   ·   接口契约 + 自动对局 + 平衡扫描"
           % (qa_last[1], qa_last[2]), font=lib.F(17), fill=lib.TEXT)
    od.text((80, 374), "它们自己 npm install jsdom 加载 demo.html，抓到浏览器专属 ReferenceError，修成 v0.6.4。",
            font=lib.F(14), fill=lib.DIM)
    od.line([(80, 408), (1200, 408)], fill=(40, 54, 80), width=1)
    od.text((80, 428), "数据来源：runner-v2/out/run-20261127-165934/events.jsonl（真实事件流）", font=lib.F(14), fill=lib.DIM)
    od.text((80, 454), "　　　　　world-snapshot.tgz / summary.json / 版本记录.md / qa.js 输出", font=lib.F(14), fill=lib.DIM)
    od.text((80, 488), "画面：Python 3.10 + Pillow 程序化渲染 · 每一个像素都由日志数据驱动", font=lib.F(15), fill=(150, 168, 192))
    od.text((80, 520), "未使用任何 AI 生图工具", font=lib.F(16, True), fill=lib.ORANGE)
    od.text((1200, 566), "第三段 · 完", font=lib.F(16, True), fill=lib.CYAN, anchor="ra")
    return Image.blend(img, ov, alpha)


def draw_ui(dt, speed, seg_idx):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    top_bar(d, dt, speed, seg_idx)
    panel_frame(d)
    left_tree(d, dt)
    center_stream(d, dt)
    right_side(d, dt)
    bottom_bars(d, dt)
    kill_banner(d, dt)
    return img, d


def draw(vt):
    vt = max(0.0, min(TOTAL_DUR - 0.001, vt))
    if vt >= REPLAY_DUR:
        # 结尾统计卡：底层取最后一帧
        img, _ = draw_ui(3612.0, 0, len(SEGMENTS) - 1)
        dt = 3612.0 + (vt - REPLAY_DUR)
        img = final_overlay(dt, img)
    else:
        kind, seg_idx, data_t, speed, gap, frac = cur_state(vt)
        if kind == "trans":
            img, d = draw_ui(data_t, 0, seg_idx - 1)
            transition(d, seg_idx, gap, frac)
            k = min(lib.fade(frac, 0.0, 0.18), 1.0 - lib.fade(frac, 0.8, 1.0))
            black = Image.new("RGB", (lib.W, lib.H), (6, 9, 18))
            img = Image.blend(black, img, k)
        else:
            img, d = draw_ui(data_t, speed, seg_idx)
            i = bisect.bisect_right(P_STARTS, vt) - 1
            _, st, dur_piece, _, _ = PIECES[i][:5]
            caption(d, seg_idx, data_t, speed, vt - st, dur_piece)
    if vt < 1.4:
        black = Image.new("RGB", (lib.W, lib.H), (5, 8, 16))
        img = Image.blend(black, img, 0.35 + 0.65 * lib.fade(vt, 0.0, 0.5))
    if vt > TOTAL_DUR - 0.8:
        black = Image.new("RGB", (lib.W, lib.H), (0, 0, 0))
        img = Image.blend(img, black, (vt - (TOTAL_DUR - 0.8)) / 0.8)
    return img


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(lib.TMP_DIR, "replay_v2.mp4")
    stills = []
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    print("replay v2: %d segments, replay %.1fs + final %.1fs = %.1fs" % (
        len(SEGMENTS), REPLAY_DUR, FINAL, TOTAL_DUR))
    lib.run_frames(out, FPS, TOTAL_DUR, draw, stills=stills, crf=19)
