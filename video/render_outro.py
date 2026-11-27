# -*- coding: utf-8 -*-
"""片尾 10 秒"""
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
import lib

DUR = 10.0


def draw(t):
    img = lib.base_frame()
    d = ImageDraw.Draw(img)
    a_in = lib.fade(t, 0.1, 1.2)
    a_out = 1.0 - lib.fade(t, 9.0, 10.0)
    alpha = min(a_in, a_out)

    d.text((lib.W / 2, 128), "数据来源", font=lib.F(34, True), fill=lib.CYAN, anchor="ma")
    srcs = [
        ("runner-v2/out/run-20261127-165934/events.jsonl", "第 ⑥ 场 1 小时原型迭代（本片回放）"),
        ("runner-v2/out/run-20261127-151751/events.jsonl", "第 ⑤ 场 1 小时共同做游戏"),
        ("runner/out/run-20261127-135820/events.jsonl", "第 ④ 场 30 分钟并行 + 联网"),
        ("runner/out/run-20261126-184756/ 与 run-20261126-182555/", "第 ③ / ② 场封闭容器长跑"),
        ("runner/out/run-20261126-180351/", "第 ① 场 4 × 8 回合宿主版"),
    ]
    for i, (s, desc) in enumerate(srcs):
        k = lib.fade(t, 0.6 + i * 0.35, 1.2 + i * 0.35)
        if k <= 0:
            continue
        y = 188 + i * 58
        d.ellipse((120, y + 8, 128, y + 16), fill=lib.CYAN)
        d.text((146, y), s, font=lib.FM(17), fill=lib.TEXT)
        d.text((146, y + 25), desc, font=lib.F(15), fill=lib.DIM)

    if t > 2.8:
        d.line([(120, 500), (lib.W - 120, 500)], fill=(40, 54, 82), width=1)
        d.text((120, 522), "渲染：Python 3.10 + Pillow 程序化绘制 + Edge headless 真实截图 + ffmpeg 编码",
               font=lib.F(18), fill=lib.DIM)
        d.text((120, 552), "画面全部来自真实日志、真实截图与文字排版；未使用任何 AI 生图工具。",
               font=lib.F(18), fill=lib.TEXT)
    if t > 4.0:
        d.text((120, 606), "AI 之家 · 六款模型 / 六个住户 / 一场没有任务的 48 小时", font=lib.F(16), fill=(110, 128, 152))
        d.text((lib.W - 120, 606), "实验记录 · 完", font=lib.F(18, True), fill=lib.CYAN, anchor="ra")

    if alpha < 1.0:
        black = Image.new("RGB", (lib.W, lib.H), (0, 0, 0))
        img = Image.blend(black, img, alpha)
    return img


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(lib.TMP_DIR, "outro.mp4")
    stills = []
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    lib.run_frames(out, lib.FPS, DUR, draw, stills=stills)
