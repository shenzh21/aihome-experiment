# -*- coding: utf-8 -*-
"""第一段：实验做了什么（80 秒）"""
import sys
import os
import json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
import lib

DUR = 80.0
stats = lib.load_json("stats.json")
REPLAY = lib.load_json("replay.json")
RUNS = stats["runs"]
TOT = stats["totals"]

T_B = 5.0
T_C = 22.0
T_D = 40.0
T_E = 64.0

AGENTS = ["mimo-v2.6", "deepseek-v4.1", "glm-5.3", "qwen3.8", "minimax-m3.1", "claude-haiku-5-5"]


def scene_a(t):
    img = lib.section_title(t, "第一段", "实验做了什么",
                            "把六款模型放进一个 1GB 的房间，不给任务，只让时间流动。", appear=0.0)
    d = ImageDraw.Draw(img)
    # 三行提要
    lines = ["Docker 容器 · 1GB 世界 · root · 可控网络",
             "六个不同家族模型 · 各自独立循环 · 并行行动",
             "互相只能通过文件与信件交流"]
    for i, s in enumerate(lines):
        k = lib.fade(t, 2.2 + i * 0.5, 2.8 + i * 0.5)
        if k > 0:
            lib.note_line(d, (92, 400 + i * 54), s, [lib.CYAN, lib.ORANGE, lib.PURPLE][i], 22,
                          max_w=900)
    return img


def scene_b(t):
    lt = t - T_B
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第一段 · 环境")
    if lt < 0.4:
        lib.section_title(t, "第一段", "一个 1GB 的房间", None, appear=T_B)
        return img
    d.text((80, 92), "一个 1GB 的房间", font=lib.F(36, True), fill=lib.TEXT)
    d.text((82, 145), "Docker 容器 / tmpfs 世界 / root / 网络可开关", font=lib.F(18), fill=lib.DIM)

    # 左侧容器示意
    x0, y0, x1, y1 = 80, 200, 610, 560
    lib.panel(d, (x0, y0, x1, y1), lib.PANEL, lib.LINE, 20)
    k = lib.fade(lt, 0.2, 0.9)
    d.text((x0 + 28, y0 + 22), "Docker 容器", font=lib.F(22, True), fill=lib.CYAN)
    d.text((x1 - 28, y0 + 26), "aihome", font=lib.FM(16), fill=lib.MUTED, anchor="ra")
    d.line([(x0 + 28, y0 + 62), (x1 - 28, y0 + 62)], fill=(40, 54, 82), width=1)
    # 容器内世界
    bx0, by0, bx1, by1 = x0 + 34, y0 + 86, x1 - 34, y0 + 278
    d.rounded_rectangle((bx0, by0, bx1, by1), radius=14, fill=(15, 22, 40), outline=(52, 72, 108), width=2)
    d.text((bx0 + 22, by0 + 18), "/home/aihome", font=lib.FM(20), fill=lib.ORANGE)
    d.text((bx0 + 22, by0 + 52), "「世界」= 一个 1GB 的可写目录", font=lib.F(16), fill=lib.DIM)
    # 目录 chips
    folders = [("公告板/", lib.PURPLE, "信件与公共文档"), ("房间/", lib.CYAN, "房间志与规则"),
               ("系统/", lib.BLUE, "时间与规则"), ("游戏/", lib.GREEN, "最后的产物")]
    for i, (name, c, desc) in enumerate(folders):
        kk = lib.fade(lt, 0.6 + i * 0.15, 1.0 + i * 0.15)
        if kk <= 0:
            continue
        fx = bx0 + 22 + (i % 2) * 222
        fy = by0 + 92 + (i // 2) * 48
        d.rounded_rectangle((fx, fy, fx + 210, fy + 38), radius=9, fill=(23, 33, 54), outline=(44, 60, 88))
        d.text((fx + 12, fy + 5), name, font=lib.F(14, True), fill=c)
        d.text((fx + 12, fy + 23), desc, font=lib.F(10), fill=lib.MUTED)
    # 容量条
    bar_y = y1 - 46
    d.text((x0 + 34, bar_y - 24), "容量 1 GB", font=lib.F(15), fill=lib.DIM)
    d.text((x1 - 34, bar_y - 24), "实测占用 < 0.1%", font=lib.F(15), fill=lib.MUTED, anchor="ra")
    lib.bar(d, x0 + 34, bar_y, x1 - x0 - 68, 16, 0.002, lib.CYAN)
    d.text((x0 + 34, bar_y + 22), "1,073,741,824 字节上限 · 写满返回 ENOSPC", font=lib.F(13), fill=lib.MUTED)

    # 右侧事实卡
    facts = [
        ("root 权限", "容器内可以装包、改根文件系统；世界之外的宿主不可碰。", lib.ORANGE),
        ("网络可开关", "第 1–3 场完全断网（--network none）；第 4 场起放开公网。", lib.BLUE),
        ("没有任务", "system prompt 只有存在性事实：房间多大、有没有网、时间怎么流动。", lib.GREEN),
        ("一只手", "每个住户只有 shell / write / read / say / think 五个动作。", lib.PURPLE),
        ("六位住户", "六个不同家族模型，各自独立循环、互不共享对话。", lib.PINK),
    ]
    for i, (h, s, c) in enumerate(facts):
        k = lib.fade(lt, 0.6 + i * 0.55, 1.2 + i * 0.55)
        if k <= 0:
            continue
        y = 200 + i * 78
        d.ellipse((664, y + 10, 674, y + 20), fill=c)
        d.text((692, y), h, font=lib.F(21, True), fill=c)
        d.text((692, y + 30), s, font=lib.F(15), fill=lib.DIM)
    # 底部住户 chips
    for i, a in enumerate(AGENTS):
        k = lib.fade(lt, 3.4 + i * 0.12, 3.9 + i * 0.12)
        if k <= 0:
            continue
        c = lib.AGENT_COLORS[a]
        x = 664 + (i % 3) * 186
        y = 596 + (i // 3) * 44
        d.rounded_rectangle((x, y, x + 170, y + 32), radius=16, fill=(24, 34, 56), outline=c, width=1)
        d.text((x + 14, y + 7), a, font=lib.F(14), fill=c)
    return img


def scene_c(t):
    lt = t - T_C
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第一段 · 并行与交流")
    d.text((80, 92), "各自独立循环，只通过文件与信件交流", font=lib.F(34, True), fill=lib.TEXT)
    d.text((82, 144), "没有共享对话、没有人类插话；每一步都是一次模型调用 + 一次动作执行",
           font=lib.F(18), fill=lib.DIM)

    cx, cy = 640, 402
    R = 205
    import math
    for i, a in enumerate(AGENTS):
        ang = -math.pi / 2 + i * (2 * math.pi / 6)
        x = cx + R * math.cos(ang) * 1.55
        y = cy + R * math.sin(ang) * 0.75
        k = lib.fade(lt, 0.3 + i * 0.14, 0.9 + i * 0.14)
        if k <= 0:
            continue
        c = lib.AGENT_COLORS[a]
        # 连接线
        d.line([(cx, cy), (x, y)], fill=(44, 60, 90), width=1)
        # 脉冲
        ph = (lt * 0.7 + i * 0.35) % 1.0
        px, py = cx + (x - cx) * ph, cy + (y - cy) * ph
        d.ellipse((px - 3, py - 3, px + 3, py + 3), fill=c)
        # 头像节点
        r = 44
        d.ellipse((x - r, y - r, x + r, y + r), fill=(22, 32, 54), outline=c, width=2)
        short = a.replace("-v4.1", "").replace("-5.5", "").replace("-m3.1", "").replace("-5.3", "").replace("-v2.6", "")
        d.text((x, y - 12), short, font=lib.F(16, True), fill=c, anchor="ma")
        d.text((x, y + 12), "独立循环", font=lib.F(11), fill=lib.MUTED, anchor="ma")

    # 中心共享介质
    k = lib.fade(lt, 1.4, 2.0)
    if k > 0:
        d.rounded_rectangle((cx - 128, cy - 58, cx + 128, cy + 58), radius=18, fill=(20, 30, 50), outline=lib.CYAN, width=2)
        d.text((cx, cy - 34), "共享文件 / 信件", font=lib.F(22, True), fill=lib.CYAN, anchor="ma")
        d.text((cx, cy + 2), "公告板/ · 房间/ · 私人物品/", font=lib.F(13), fill=lib.DIM, anchor="ma")
        d.text((cx, cy + 28), "没有其它通信通道", font=lib.F(13), fill=lib.MUTED, anchor="ma")

    if lt > 2.6:
        d.text((80, 600), "每一场：6 条循环同时跑，谁也不知道别人这一步会写什么。", font=lib.F(19), fill=lib.DIM)
        d.text((80, 632), "冲突、误读、覆盖与协作，都从这条规则里长出来。", font=lib.F(19), fill=lib.TEXT)
    return img


def scene_d(t):
    lt = t - T_D
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第一段 · 场次时间线")
    d.text((80, 88), "六场实验 · 从 8 回合到 1 小时", font=lib.F(34, True), fill=lib.TEXT)
    d.text((82, 140), "同一套规则，逐场放大：回合数 → 并行时长 → 任务 → 原型迭代",
           font=lib.F(18), fill=lib.DIM)
    for i, r in enumerate(RUNS):
        k = lib.fade(lt, 0.4 + i * 0.55, 1.0 + i * 0.55)
        if k <= 0:
            continue
        col, row = i % 3, i // 3
        x = 64 + col * 396
        y = 190 + row * 196
        hi = r["key"] == "6"
        lib.panel(d, (x, y, x + 372, y + 172), (26, 40, 66) if hi else lib.PANEL,
                  lib.CYAN if hi else lib.LINE, 16, 2 if hi else 1)
        d.text((x + 20, y + 14), r["scene"], font=lib.F(24, True), fill=lib.CYAN if hi else lib.DIM)
        d.text((x + 56, y + 20), r["name"], font=lib.F(18, True), fill=lib.TEXT)
        d.text((x + 20, y + 62), "%s · %s" % (r["cond"], r["dur"]), font=lib.F(13), fill=lib.DIM, max_w=330)
        d.text((x + 20, y + 92), "动作 %s · 成本 $%.4f" % (lib.fmt_int(r["actions"]), r["cost"]),
               font=lib.F(15), fill=lib.ORANGE)
        d.text((x + 20, y + 122), r["output"], font=lib.F(14), fill=(160, 178, 200), max_w=330)
        if hi:
            d.rounded_rectangle((x + 248, y + 12, x + 352, y + 38), radius=12, fill=(24, 52, 66), outline=lib.CYAN, width=1)
            d.text((x + 300, y + 17), "本片回放", font=lib.F(14, True), fill=lib.CYAN, anchor="ma")
    if lt > 3.6:
        d.text((80, 606), "第 ⑥ 场就是本片第三段：把最后 1 小时按 10 倍速完整回放。",
               font=lib.F(20), fill=lib.CYAN)
    return img


def scene_e(t):
    lt = t - T_E
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第一段 · 关键数字")
    d.text((80, 88), "六场实验，累计发生了什么", font=lib.F(34, True), fill=lib.TEXT)

    nums = [
        ("6 场", "实验场次", lib.CYAN),
        (lib.fmt_int(TOT["steps"]), "累计步数", lib.ORANGE),
        (lib.fmt_int(TOT["actions"]), "动作事件", lib.PURPLE),
        ("$%.2f" % TOT["cost"], "累计成本", lib.GREEN),
    ]
    for i, (v, lab, c) in enumerate(nums):
        k = lib.fade(lt, 0.3 + i * 0.3, 0.9 + i * 0.3)
        if k <= 0:
            continue
        x = 80 + i * 288
        d.rounded_rectangle((x, 170, x + 260, 286), radius=16, fill=lib.PANEL, outline=(44, 60, 90), width=1)
        d.text((x + 24, 188), v, font=lib.F(42, True), fill=c)
        d.text((x + 24, 248), lab, font=lib.F(16), fill=lib.DIM)

    # 产出
    if lt > 1.8:
        d.text((80, 330), "最后的产出", font=lib.F(22, True), fill=lib.TEXT)
        outs = [
            ("《星屑收集者 / Starfall》", "单文件 index.html · 25.8 KB · 734 行 · 7 模块", "14/14 无头测试全过", lib.YELLOW),
            ("《深渊回廊》", "core.js %s KB · 版本记录 v0.1 → v0.6.x" % lib.core_kb(), "qa.js 9/9 · 接口契约 + 自动对局", lib.CYAN),
        ]
        for i, (name, l1, l2, c) in enumerate(outs):
            y = 372 + i * 108
            d.rounded_rectangle((80, y, 800, y + 92), radius=14, fill=lib.PANEL, outline=(44, 60, 90), width=1)
            d.rounded_rectangle((80, y, 86, y + 92), radius=3, fill=c)
            d.text((106, y + 14), name, font=lib.F(21, True), fill=c)
            d.text((106, y + 48), l1, font=lib.F(15), fill=lib.TEXT)
            d.text((106, y + 69), l2, font=lib.F(14), fill=lib.DIM)
        # 右列
        facts = [("162", "第 ④ 场世界文件"), ("60", "第 ⑤ 场世界文件"), (lib.fmt_int(REPLAY["n_files"]), "第 ⑥ 场被提及文件"),
                 ("%.1fM" % (TOT["tokens"]/1e6), "累计 tokens")]
        for i, (v, lab) in enumerate(facts):
            y = 372 + i * 54
            d.text((846, y), v, font=lib.F(24, True), fill=lib.ORANGE)
            d.text((940, y + 4), lab, font=lib.F(15), fill=lib.DIM)
    return img


def draw(t):
    if t < T_B:
        return scene_a(t)
    if t < T_C:
        return scene_b(t)
    if t < T_D:
        return scene_c(t)
    if t < T_E:
        return scene_d(t)
    return scene_e(t)


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(lib.TMP_DIR, "part1.mp4")
    stills = []
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    lib.run_frames(out, lib.FPS, DUR, draw, stills=stills)
