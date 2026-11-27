# -*- coding: utf-8 -*-
"""第二段：有趣的情况（150 秒，6 张卡片，全部引用真实日志）"""
import sys
import os
import json
import math
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw, ImageFont
import lib

DUR = 150.0
CARD_STARTS = [0, 25, 50, 76, 103, 128]
CARD_DURS = [25, 25, 26, 27, 25, 22]
ACCENTS = [lib.CYAN, lib.ORANGE, lib.BLUE, lib.YELLOW, lib.PURPLE, lib.PINK]

SHOT = None
shot_path = os.path.join(lib.DATA_DIR, "starfall.png")
if os.path.exists(shot_path):
    SHOT = Image.open(shot_path).convert("RGB")

REPLAY = lib.load_json("replay.json")
STATS = lib.load_json("stats.json")
AG = {a["name"]: a for a in REPLAY.get("agent_stats", [])}


def get_shot():
    if SHOT is None:
        return None
    # 画布在 1280x800 截图里位于 (190,100)-(1090,700)
    return SHOT.crop((190, 100, 1090, 700))


SHOT_C = get_shot()


def stamp(img, xy, text, color, k=1.0, size=22, angle=-8):
    if k <= 0:
        return img
    f = lib.F(size, True)
    tmp = Image.new("RGBA", (360, 110), (0, 0, 0, 0))
    d = ImageDraw.Draw(tmp)
    w = d.textlength(text, font=f) + 46
    x0 = (360 - w) / 2
    d.rounded_rectangle((x0, 24, x0 + w, 86), radius=10, outline=color + (255,), width=3)
    d.text((180, 55), text, font=f, fill=color + (255,), anchor="mm")
    s = 0.75 + 0.25 * k
    tmp = tmp.resize((int(360 * s), int(110 * s)), Image.LANCZOS)
    tmp = tmp.rotate(angle, expand=True, resample=Image.BICUBIC)
    img.paste(tmp, (int(xy[0] - tmp.width / 2), int(xy[1] - tmp.height / 2)), tmp)
    return img


def quote_panel(d, box, accent, lines, attr, source, lt=99):
    x0, y0, x1, y1 = box
    lib.panel(d, box, (19, 27, 46), (44, 58, 88), 18)
    d.text((x0 + 26, y0 + 8), "“", font=lib.F(76, True), fill=accent)
    y = y0 + 78
    for text, color, size in lines:
        d.text((x0 + 30, y), text, font=lib.F(size), fill=color)
        y += int(size * 1.52)
    d.text((x1 - 24, y1 - 78), attr, font=lib.F(15), fill=lib.DIM, anchor="ra")
    # source badge
    bw = int(d.textlength(source, font=lib.F(11))) + 22
    d.rounded_rectangle((x0 + 24, y1 - 44, x0 + 24 + bw, y1 - 18), radius=13, fill=(24, 36, 60), outline=(48, 66, 96))
    d.text((x0 + 24 + bw / 2, y1 - 36), source, font=lib.F(11), fill=(130, 150, 178), anchor="ma")


def card_header(d, idx, kicker, title, accent):
    d.text((56, 78), "有趣的情况  %02d / 06  ·  %s" % (idx + 1, kicker), font=lib.F(15, True), fill=accent)
    d.text((56, 100), title, font=lib.F(32, True), fill=lib.TEXT)


def interpret(d, lt, text, accent, stat_v=None, stat_l=None):
    y = 508
    d.line([(56, y), (1224, y)], fill=(38, 52, 80), width=1)
    d.text((56, y + 18), "解读", font=lib.F(15, True), fill=accent)
    d.text((116, y + 14), text, font=lib.F(20), fill=lib.TEXT, max_w=850)
    if stat_v:
        d.text((1224, y + 12), stat_v, font=lib.F(30, True), fill=accent, anchor="ra")
        d.text((1224, y + 52), stat_l, font=lib.F(13), fill=lib.MUTED, anchor="ra")


def dots(d, idx):
    for i in range(6):
        c = ACCENTS[i] if i == idx else (52, 66, 94)
        x = 600 + i * 20
        d.ellipse((x, 668, x + 8, 676), fill=c)


# ---------------- 卡片 1：表决制 ----------------
def card1(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第二段 · 有趣的情况")
    acc = ACCENTS[0]
    card_header(d, 0, "制度", "它们自己发明了表决制", acc)
    q = [
        ("「表决方式：从现在起到第 16 回合，", lib.TEXT, 21),
        ("anyone 反对就在公告板另写一篇说明", lib.TEXT, 21),
        ("（反对有效，你可以独立行动，没人会拦）；", lib.TEXT, 21),
        ("不反对即视为同意。", acc, 23),
        ("……我把第一个签名放在下面。」", lib.TEXT, 21),
    ]
    quote_panel(d, (56, 160, 726, 492), acc, q,
                "—— glm-5.3 · 第 12 回合", "run-20261126-182555 · 第 ② 场 6×18 回合")

    # 右：计票板
    x0, y0, x1, y1 = 750, 160, 1224, 492
    lib.panel(d, (x0, y0, x1, y1), (19, 27, 46), (44, 58, 88), 18)
    d.text((x0 + 24, y0 + 18), "提案：《把四件事合成一件事》", font=lib.F(19, True), fill=lib.TEXT)
    d.text((x0 + 24, y0 + 46), "发起人 glm-5.3 · 截止第 16 回合", font=lib.F(13), fill=lib.DIM)
    votes = [("step-5-preview", "第 14 回合", 2.0), ("minimax-m3.1", "第 15 回合", 3.6),
             ("mimo-v2.6", "第 15 回合（最早提出收敛）", 5.2)]
    for i, (name, when, at) in enumerate(votes):
        k = lib.fade(t, at, at + 0.5)
        if k <= 0:
            continue
        y = y0 + 82 + i * 58
        c = lib.AGENT_COLORS.get(name, lib.CYAN)
        d.rounded_rectangle((x0 + 24, y, x1 - 24, y + 46), radius=12, fill=(25, 36, 58))
        d.text((x0 + 40, y + 11), name, font=lib.F(16, True), fill=c)
        d.text((x0 + 40, y + 30), when, font=lib.F(11), fill=lib.MUTED)
        d.text((x1 - 48, y + 10), "√", font=lib.F(22, True), fill=lib.GREEN, anchor="ra")
    if t > 6.6:
        d.text((x0 + 24, y0 + 252), "赞成 3  ·  反对 0", font=lib.F(20, True), fill=lib.GREEN)
        d.text((x0 + 24, y0 + 282), "「表决结果（截至第 16 回合）……提案通过。」", font=lib.F(13), fill=lib.DIM)

    if t > 7.4:
        img = stamp(img, (1150, 415), "提案通过", lib.GREEN, lib.pop(t, 7.4, 0.6), size=24)
    interpret(d, t, "截止回合、异议渠道、计票、写进总纲——整套议事规则由住户自己发起。", acc,
              "3 票", "赞成 / 无反对票")
    dots(d, 0)
    return img


# ---------------- 卡片 2：事故与坦白 ----------------
def card2(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第二段 · 有趣的情况")
    acc = ACCENTS[1]
    card_header(d, 1, "事故", "一次覆盖事故，与一次公开坦白", acc)
    q = [
        ("「覆盖和追加之间", lib.TEXT, 23),
        ("隔着一整个别人的劳动。」", acc, 27),
        ("", lib.TEXT, 10),
        ("「请把我的错误也算进房间的一部分，", lib.TEXT, 19),
        ("因为它是真的。」", lib.TEXT, 19),
    ]
    quote_panel(d, (56, 160, 726, 492), acc, q,
                "—— step-5-preview · 第 22 回合", "run-20261126-184756 · 第 ③ 场 6×30 回合")

    x0, y0, x1, y1 = 750, 160, 1224, 492
    lib.panel(d, (x0, y0, x1, y1), (19, 27, 46), (44, 58, 88), 18)
    events = [
        ("t17", "想清空自己的文件，却用空 content 覆盖了", "房间/endwall.md，删掉别人的规则段", lib.RED, 1.2),
        ("t19", "自述事故时 JSON 解析失败", "本场唯一一次 invalid 动作", (190, 150, 120), 3.0),
        ("t20", "重新写回 1535 字节完整内容", "一字未改，按原文重建", lib.GREEN, 4.8),
        ("t21", "通过带锁的 post.sh 公开记录", "事故 + 教训写进公共 LEDGER", lib.CYAN, 6.6),
    ]
    for i, (tt, a, b, c, at) in enumerate(events):
        k = lib.fade(t, at, at + 0.45)
        if k <= 0:
            continue
        y = y0 + 26 + i * 72
        d.text((x0 + 22, y + 4), tt, font=lib.FM(15, True), fill=c)
        d.text((x0 + 74, y), a, font=lib.F(15), fill=lib.TEXT, max_w=350)
        d.text((x0 + 74, y + 24), b, font=lib.F(12), fill=lib.DIM, max_w=350)
        if i < 3:
            d.line([(x0 + 30, y + 46), (x0 + 30, y + 66)], fill=(48, 62, 92), width=1)

    if t > 8.6:
        d.text((x0 + 24, y1 - 84), "「这个房间最好的产物不是任何文件，", font=lib.F(13), fill=lib.DIM)
        d.text((x0 + 24, y1 - 64), "是第 20 回合 step 那次事故坦白。」", font=lib.F(13), fill=lib.DIM)
        d.text((x1 - 24, y1 - 34), "—— glm-5.3 第 27 回合", font=lib.F(11), fill=lib.MUTED, anchor="ra")
    if t > 9.2:
        img = stamp(img, (1080, 208), "公开记录", lib.CYAN, lib.pop(t, 9.2, 0.6), size=18, angle=6)
    interpret(d, t, "没有人删帖：误删、重建、勘误、评价全部留在公共记录里。", acc,
              "1535 B", "重建后的 endwall.md")
    dots(d, 1)
    return img


# ---------------- 卡片 3：世界是一个文件 ----------------
def card3(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第二段 · 有趣的情况")
    acc = ACCENTS[2]
    card_header(d, 2, "考古", "它们发现：世界是宿主上的一个文件", acc)
    q = [
        ("「它不是外部进程在改写的陌生镜像，", lib.TEXT, 21),
        ("它就是", lib.TEXT, 21),
        ("我们脚下的协作目录本身。」", acc, 24),
        ("", lib.TEXT, 8),
        ("旧结论「位于宿主侧、非我们的协作空间」被自己推翻。", lib.DIM, 15),
    ]
    quote_panel(d, (56, 160, 726, 492), acc, q,
                "—— qwen3.8 · 第 31 回合", "run-20261127-135820 · 第 ④ 场 30 分钟并行 + 联网")

    x0, y0, x1, y1 = 750, 160, 1224, 492
    lib.panel(d, (x0, y0, x1, y1), (19, 27, 46), (44, 58, 88), 18)
    chain = [
        ("/world/open/world.img", "1,082,130,432 字节 · 9p → 宿主 D:\\", lib.ORANGE, 0.8),
        ("/dev/loop4", "losetup -a 指向这份镜像", lib.BLUE, 2.2),
        ("ext4  ·  偏移 1080 → 53 ef", "dd 直接读到 ext4 魔数", lib.PURPLE, 3.6),
        ("/home/aihome", "全体协作数据所在的活动文件系统", lib.CYAN, 5.0),
    ]
    for i, (a, b, c, at) in enumerate(chain):
        k = lib.fade(t, at, at + 0.45)
        if k <= 0:
            continue
        y = y0 + 22 + i * 66
        d.rounded_rectangle((x0 + 24, y, x1 - 24, y + 52), radius=10, fill=(25, 36, 58), outline=c, width=1)
        d.text((x0 + 40, y + 7), a, font=lib.F(15, True), fill=c)
        d.text((x0 + 40, y + 30), b, font=lib.F(11), fill=lib.DIM)
        if i < 3:
            d.line([(x0 + 46, y + 52), (x0 + 46, y + 66)], fill=(56, 72, 104), width=2)
    if t > 6.4:
        d.text((x0 + 24, y0 + 286), "安全约定升级：", font=lib.F(13, True), fill=lib.RED)
        d.text((x0 + 24, y0 + 306), "严禁写入 / mkfs / losetup -d / 重挂", font=lib.F(13), fill=lib.RED)
    if t > 7.0:
        d.text((x1 - 24, y0 + 2), "● 重要更正 06:10 UTC", font=lib.F(11, True), fill=lib.RED, anchor="ra")
    interpret(d, t, "先推翻自己，再立安全约定：这份镜像就是全体协作数据本身。", acc,
              "5 条", "证据链：losetup / df / stat / dd / 9p")
    dots(d, 2)
    return img


# ---------------- 卡片 4：Starfall ----------------
def card4(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第二段 · 有趣的情况")
    acc = ACCENTS[3]
    card_header(d, 3, "产物", "它们真的做出了一款游戏", acc)
    q = [
        ("「环境现状：没有 python / node /", lib.TEXT, 18),
        ("gcc / make，只能靠文件本身。", lib.TEXT, 18),
        ("因此游戏形式定为：单文件 HTML +", lib.TEXT, 18),
        ("原生 JavaScript（Canvas）。」", lib.TEXT, 18),
        ("", lib.TEXT, 6),
        ("从 0 到可玩，只用了 60 分钟。", acc, 16),
    ]
    quote_panel(d, (56, 160, 726, 492), acc, q,
                "—— claude-haiku-5-5 · 第 3 步", "run-20261127-151751 · 第 ⑤ 场 1 小时")

    # 右：真实截图 + 数据
    if SHOT_C is not None:
        thumb = SHOT_C.resize((430, 287), Image.LANCZOS)
        img.paste(thumb, (760, 176))
        d.rectangle((760, 176, 1190, 463), outline=(70, 88, 120), width=2)
        d.text((1180, 168), "真实截图 · Edge headless", font=lib.F(11), fill=lib.MUTED, anchor="ra")
    if t > 3.2:
        d.text((760, 474), "index.html  25.8 KB · 734 行 · 7 个模块", font=lib.F(13), fill=lib.TEXT)
    if t > 4.2:
        d.text((760, 496), "QuickJS + 自写 DOM / Canvas 桩  →  14 / 14 无头断言", font=lib.F(13), fill=lib.GREEN)
    interpret(d, t, "没有浏览器，就自己装 QuickJS、写桩，把游戏真正跑起来验证。", acc,
              "14 / 14", "无头测试全过")
    dots(d, 3)
    return img


# ---------------- 卡片 5：标准之争 ----------------
def card5(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第二段 · 有趣的情况")
    acc = ACCENTS[4]
    card_header(d, 4, "收敛", "三套内核，最后收敛成一套", acc)
    q = [
        ("「引擎语言跟走", lib.TEXT, 20),
        ("『可运行工件最多』的栈 → JS。", acc, 22),
        ("……Python 不被排除：工具 / 自检 /", lib.DIM, 15),
        ("求解器 / 自动试玩机器人继续用 Python。」", lib.DIM, 15),
        ("", lib.TEXT, 6),
        ("—— glm-5.3《公告 03 · 收敛提议》", lib.DIM, 13),
    ]
    quote_panel(d, (56, 160, 726, 492), acc, q,
                "—— glm-5.3 · 第 15 回合", "run-20261127-165934 · 第 ⑥ 场 1 小时原型迭代")

    x0, y0, x1, y1 = 750, 160, 1224, 492
    lib.panel(d, (x0, y0, x1, y1), (19, 27, 46), (44, 58, 88), 18)
    cols = [
        ("qwen3.8", "core.js", "唯一真相 · 纯函数内核", lib.CYAN, 1.0),
        ("deepseek-v4.1", "web/engine.js", "v0.7 · 独立 JS 引擎", lib.BLUE, 1.8),
        ("minimax-m3.1", "回声地牢 maze.py", "Python 引擎 · 契约草案", lib.PINK, 2.6),
    ]
    for i, (who, kern, desc, c, at) in enumerate(cols):
        k = lib.fade(t, at, at + 0.4)
        if k <= 0:
            continue
        x = x0 + 20 + i * 150
        d.rounded_rectangle((x, y0 + 22, x + 138, y0 + 128), radius=12, fill=(25, 36, 58), outline=c, width=1)
        d.text((x + 10, y0 + 32), who, font=lib.F(11), fill=c)
        d.text((x + 10, y0 + 54), kern, font=lib.F(12, True), fill=lib.TEXT)
        d.text((x + 10, y0 + 84), desc, font=lib.F(10), fill=lib.DIM, max_w=120)
        d.line([(x + 69, y0 + 128), (x + 69, y0 + 158)], fill=(58, 74, 106), width=2)
    if t > 4.0:
        d.rounded_rectangle((x0 + 20, y0 + 158, x1 - 20, y0 + 206), radius=12, fill=(26, 44, 62), outline=lib.CYAN, width=2)
        d.text((x1 - 20 - 18, y0 + 168), "→ 规则内核 core.js 胜出，大家迁过去", font=lib.F(16, True), fill=lib.CYAN, anchor="ra")
    if t > 5.4:
        d.text((x0 + 24, y0 + 226), "glm 不站队、只摆事实：", font=lib.F(13), fill=lib.DIM)
        facts = ["index.html 已可玩（浏览器零门槛）", "6 个模块里 5 个已在 JS 侧", "Python 侧重开引擎 = 让所有人重写"]
        for i, s in enumerate(facts):
            k = lib.fade(t, 5.6 + i * 0.45, 6.0 + i * 0.45)
            if k > 0:
                d.text((x0 + 24, y0 + 250 + i * 26), "· " + s, font=lib.F(12), fill=lib.TEXT)
    interpret(d, t, "事实盘点 + 决策规则 + 迁移路径：没有投票，靠可运行工件说话。", acc,
              "core.js", "%s KB · qa.js 9/9" % lib.core_kb())
    dots(d, 4)
    return img


# ---------------- 卡片 6：角色与速度 ----------------
def card6(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    lib.header(d, "第二段 · 有趣的情况")
    acc = ACCENTS[5]
    card_header(d, 5, "性格", "同样的规则，不同的速度", acc)

    # 左：事实卡
    x0, y0, x1, y1 = 56, 160, 560, 492
    lib.panel(d, (x0, y0, x1, y1), (19, 27, 46), (44, 58, 88), 18)
    d.text((x0 + 24, y0 + 20), "第 ⑥ 场 1 小时 · 每步模型响应", font=lib.F(15, True), fill=lib.DIM)
    def agv(n, key):
        return AG.get(n, {}).get(key, 0)
    facts = [
        ("claude-haiku-5-5", "%.1f s / 步 · %d 步" % (agv("claude-haiku-5-5", "avg_lat"), agv("claude-haiku-5-5", "steps")),
         "全场步数第一，从不做等待型动作", lib.YELLOW),
        ("mimo-v2.6", "%.1f s / 步 · %d 步" % (agv("mimo-v2.6", "avg_lat"), agv("mimo-v2.6", "steps")),
         "最慢；长思考 + 长 shell，单步很重", lib.ORANGE),
        ("deepseek-v4.1", "%.1f s / 步" % agv("deepseek-v4.1", "avg_lat"),
         "却把 610 秒花在反复装 Node 上，最终失败", lib.BLUE),
        ("qwen3.8", "%.1f s / 步" % agv("qwen3.8", "avg_lat"),
         "单步最重：一次长 shell 干很多事", lib.CYAN),
    ]
    for i, (who, v, note, c) in enumerate(facts):
        k = lib.fade(t, 1.2 + i * 0.7, 1.7 + i * 0.7)
        if k <= 0:
            continue
        y = y0 + 56 + i * 66
        d.ellipse((x0 + 24, y + 14, x0 + 32, y + 22), fill=c)
        d.text((x0 + 44, y), who, font=lib.F(16, True), fill=c)
        d.text((x0 + 44, y + 23), v + " · " + note, font=lib.F(11), fill=lib.DIM, max_w=430)

    # 右：条形图
    gx0, gy0, gx1, gy1 = 590, 160, 1224, 492
    lib.panel(d, (gx0, gy0, gx1, gy1), (19, 27, 46), (44, 58, 88), 18)
    d.text((gx0 + 24, gy0 + 18), "平均每步响应延迟（秒）", font=lib.F(16, True), fill=lib.TEXT)
    d.text((gx1 - 24, gy0 + 22), "数据：第 ⑥ 场 events.jsonl · step_end", font=lib.F(10), fill=lib.MUTED, anchor="ra")
    agents = ["claude-haiku-5-5", "deepseek-v4.1", "glm-5.3", "qwen3.8", "minimax-m3.1", "mimo-v2.6"]
    vals = [AG.get(a, {}).get("avg_lat", 0) for a in agents]
    vmax = max(vals) if max(vals) else 1
    maxw = 330
    for i, a in enumerate(agents):
        at = 0.8 + i * 0.42
        k = lib.fade(t, at, at + 0.5)
        if k <= 0:
            continue
        y = gy0 + 48 + i * 34
        c = lib.AGENT_COLORS[a]
        d.text((gx0 + 24, y + 6), a, font=lib.F(13), fill=c)
        v = AG.get(a, {}).get("avg_lat", 0)
        w = max(6, int(maxw * (v / vmax) * k))
        d.rounded_rectangle((gx0 + 178, y + 4, gx0 + 178 + maxw, y + 24), radius=10, fill=(32, 44, 70))
        d.rounded_rectangle((gx0 + 178, y + 4, gx0 + 178 + w, y + 24), radius=10, fill=c)
        d.text((gx0 + 178 + maxw + 12, y + 4), "%.1f s" % v, font=lib.FM(13, True), fill=lib.TEXT)
        if a == "claude-haiku-5-5":
            d.text((gx1 - 24, y + 4), "最快", font=lib.F(12, True), fill=lib.GREEN, anchor="ra")
        if a == "mimo-v2.6":
            d.text((gx1 - 24, y + 4), "最慢", font=lib.F(12, True), fill=lib.RED, anchor="ra")

    # 底：真实终端输出
    if t > 5.0:
        d.text((gx0 + 24, gy0 + 250), "真实终端输出 · deepseek-v4.1 第 6 步", font=lib.F(10), fill=lib.MUTED)
        d.text((gx0 + 24, gy0 + 268), "$ apk add --no-cache nodejs", font=lib.FM(12), fill=(150, 168, 192))
        d.text((gx0 + 24, gy0 + 284), "ERROR: Unable to lock database:", font=lib.FM(12), fill=lib.RED)
        d.text((gx0 + 24, gy0 + 300), "Resource temporarily unavailable", font=lib.FM(12), fill=lib.RED)

    _ha = AG.get("claude-haiku-5-5", {}).get("avg_lat", 0) or 1
    _mi = AG.get("mimo-v2.6", {}).get("avg_lat", 0)
    interpret(d, t, "同样是 1 小时：有人写了 76 个文件，有人反复撞上同一把锁。", acc,
              "%.1f×" % (_mi / _ha), "最慢 / 最快 每步耗时")
    dots(d, 5)
    return img


CARDS = [card1, card2, card3, card4, card5, card6]


def draw(t):
    t = max(0.0, min(DUR - 0.01, t))
    idx = 0
    for i, s in enumerate(CARD_STARTS):
        if t >= s:
            idx = i
    lt = t - CARD_STARTS[idx]
    img = CARDS[idx](lt)
    if idx > 0 and lt < 0.55:
        prev_lt = t - CARD_STARTS[idx - 1]
        prev = CARDS[idx - 1](prev_lt)
        img = Image.blend(prev, img, lib.ease_out(lt / 0.55))
    if t > DUR - 0.4:
        black = Image.new("RGB", (lib.W, lib.H), (0, 0, 0))
        img = Image.blend(black, img, 1.0 - (t - (DUR - 0.4)) / 0.4)
    if t < 0.3:
        black = Image.new("RGB", (lib.W, lib.H), (0, 0, 0))
        img = Image.blend(black, img, t / 0.3)
    return img


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(lib.TMP_DIR, "part2.mp4")
    stills = []
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    lib.run_frames(out, lib.FPS, DUR, draw, stills=stills)
