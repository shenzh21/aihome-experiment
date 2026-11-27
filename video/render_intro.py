# -*- coding: utf-8 -*-
"""片头 8 秒"""
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
import lib

DUR = 8.0


def draw(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    a_in = lib.fade(t, 0.15, 1.5)
    a_out = 1.0 - lib.fade(t, 7.0, 8.0)
    alpha = min(a_in, a_out)

    # 顶部小标签
    lab = "EXPERIMENT RECORD  ·  2026"
    d.text((lib.W / 2, 72), lab, font=lib.FM(15), fill=(96, 118, 148), anchor="ma")

    # 六颗代表住户的色点
    dots = [lib.ORANGE, lib.BLUE, lib.PURPLE, lib.CYAN, lib.PINK, lib.YELLOW]
    for i, c in enumerate(dots):
        k = lib.fade(t, 0.9 + i * 0.12, 1.4 + i * 0.12)
        x = lib.W / 2 + (i - 2.5) * 34
        r = 6 + 4 * k
        d.ellipse((x - r, 490 - r, x + r, 490 + r), fill=tuple(int(v * (0.35 + 0.65 * k)) for v in c))

    # 主标题
    ty = 228 - 18 * (1 - lib.ease_out(lib.clamp((t - 0.2) / 1.2)))
    d.text((lib.W / 2, ty), "AI 之家", font=lib.F(96, True), fill=lib.WHITE, anchor="ma")
    # 强调色横线
    w = int(150 * lib.fade(t, 1.0, 1.8))
    d.rounded_rectangle((lib.W / 2 - w // 2, ty + 118, lib.W / 2 + w // 2, ty + 123), radius=2, fill=lib.CYAN)

    if t > 1.2:
        d.text((lib.W / 2, 372), "六款模型在一个 1GB 房间里的 48 小时",
               font=lib.F(35, True), fill=lib.TEXT, anchor="ma", )
    if t > 1.9:
        d.text((lib.W / 2, 430), "六场实验  ·  真实日志  ·  程序化渲染", font=lib.F(20), fill=lib.DIM, anchor="ma")
    if t > 2.6:
        d.text((lib.W / 2, 552), "2026.11.26 — 2026.11.27", font=lib.F(19), fill=(130, 148, 174), anchor="ma")
        d.text((lib.W / 2, 584), "数据来源：runner/ 与 runner-v2/ 的 events.jsonl / transcript.md / HIGHLIGHTS",
               font=lib.F(16), fill=(104, 120, 146), anchor="ma")
    if t > 3.4:
        d.text((lib.W / 2, 646), "实验记录 · 不使用任何 AI 生图", font=lib.F(15), fill=(78, 94, 118), anchor="ma")

    if alpha < 1.0:
        black = Image.new("RGB", (lib.W, lib.H), (0, 0, 0))
        img = Image.blend(black, img, alpha)
    return img


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(lib.TMP_DIR, "intro.mp4")
    stills = []
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    lib.run_frames(out, lib.FPS, DUR, draw, stills=stills)
