# -*- coding: utf-8 -*-
"""AI 之家实验记录 · 公共绘图/编码库（Python + Pillow + ffmpeg，无 AI 生图）"""
import os
import subprocess
import math
import json

from PIL import Image, ImageDraw, ImageFont

W, H = 1280, 720
FPS = 25
FONT_DIR = r"C:\Windows\Fonts"
HERE = os.path.dirname(os.path.abspath(__file__))
VIDEO_DIR = HERE
DATA_DIR = os.path.join(HERE, "data")
TMP_DIR = os.path.join(HERE, "tmp")
SAMPLE_DIR = os.path.join(HERE, "frames_sample")
os.makedirs(DATA_DIR, exist_ok=True)
os.makedirs(TMP_DIR, exist_ok=True)
os.makedirs(SAMPLE_DIR, exist_ok=True)

# ---------------- 配色 ----------------
BG_TOP = (9, 13, 24)
BG_BOT = (16, 25, 45)
PANEL = (21, 30, 52)
PANEL_2 = (27, 38, 64)
PANEL_3 = (34, 47, 76)
LINE = (46, 60, 92)
TEXT = (231, 237, 246)
DIM = (154, 168, 192)
MUTED = (104, 120, 146)
CYAN = (79, 209, 197)
ORANGE = (246, 173, 85)
BLUE = (99, 179, 237)
PURPLE = (183, 148, 244)
PINK = (246, 135, 179)
GREEN = (104, 211, 145)
YELLOW = (246, 224, 94)
RED = (245, 110, 110)
WHITE = (250, 252, 255)

AGENT_COLORS = {
    "mimo-v2.6": ORANGE,
    "deepseek-v4.1": BLUE,
    "glm-5.3": PURPLE,
    "qwen3.8": CYAN,
    "minimax-m3.1": PINK,
    "claude-haiku-5-5": YELLOW,
    "step-5-preview": (160, 174, 192),
}
AGENT_ORDER = ["mimo-v2.6", "deepseek-v4.1", "glm-5.3", "qwen3.8", "minimax-m3.1", "claude-haiku-5-5"]

_FCACHE = {}
_WCACHE = {}


def F(size, bold=False):
    key = (size, bold)
    if key not in _FCACHE:
        fn = "msyhbd.ttc" if bold else "msyh.ttc"
        _FCACHE[key] = ImageFont.truetype(os.path.join(FONT_DIR, fn), size)
    return _FCACHE[key]


def FM(size, bold=False):
    key = ("m", size, bold)
    if key not in _FCACHE:
        fn = "consolab.ttf" if bold else "consola.ttf"
        _FCACHE[key] = ImageFont.truetype(os.path.join(FONT_DIR, fn), size)
    return _FCACHE[key]


def tw(draw, text, font):
    return draw.textlength(text, font=font)


def wrap(draw, text, font, max_w):
    key = (text, font.size, max_w, font.path if hasattr(font, "path") else id(font))
    if key in _WCACHE:
        return _WCACHE[key]
    lines = []
    for para in str(text).split("\n"):
        if not para:
            lines.append("")
            continue
        cur = ""
        for ch in para:
            if draw.textlength(cur + ch, font=font) <= max_w:
                cur += ch
            else:
                if cur:
                    lines.append(cur)
                cur = ch
        lines.append(cur)
    _WCACHE[key] = lines
    return lines


def draw_text(d, xy, text, size=24, fill=TEXT, bold=False, anchor="la", max_w=None,
              line_h=None, align="left", font=None):
    f = font or F(size, bold)
    x, y = xy
    if max_w:
        lines = wrap(d, text, f, max_w)
        lh = line_h or int(size * 1.42)
        for i, ln in enumerate(lines):
            xx = x
            if align == "center":
                xx = x + max_w / 2
            elif align == "right":
                xx = x + max_w
            aa = {"left": "la", "center": "ma", "right": "ra"}[align]
            d.text((xx, y + i * lh), ln, font=f, fill=fill, anchor=aa)
        return len(lines) * lh
    d.text((x, y), str(text), font=f, fill=fill, anchor=anchor)
    return size * 1.42


def panel(d, box, fill=PANEL, outline=LINE, radius=16, width=1):
    d.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def bar(d, x, y, w, h, frac, color, bg=(40, 52, 80), radius=None):
    frac = max(0.0, min(1.0, frac))
    d.rounded_rectangle((x, y, x + w, y + h), radius=radius if radius is not None else h // 2, fill=bg)
    if frac > 0:
        d.rounded_rectangle((x, y, x + max(h, int(w * frac)), y + h),
                            radius=radius if radius is not None else h // 2, fill=color)


def clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))


def ease_out(x):
    x = clamp(x)
    return 1 - (1 - x) ** 3


def fade(t, a, b):
    if t <= a:
        return 0.0
    if t >= b:
        return 1.0
    return ease_out((t - a) / (b - a))


def pop(t, a, dur=0.5):
    """0→1 with slight overshoot for stamps/badges"""
    x = clamp((t - a) / dur)
    if x <= 0:
        return 0.0
    s = 1.70158
    y = x - 1
    return 1 + (s + 1) * y ** 3 + s * y ** 2


def money(v):
    if v >= 100:
        return f"${v:,.2f}"
    return f"${v:.4f}" if v < 1 else f"${v:.3f}"


def fmt_int(n):
    return f"{int(n):,}"


# ---------------- 背景 ----------------
def make_bg():
    img = Image.new("RGB", (W, H), BG_TOP)
    d = ImageDraw.Draw(img)
    for y in range(H):
        k = y / (H - 1)
        c = tuple(int(BG_TOP[i] + (BG_BOT[i] - BG_TOP[i]) * k) for i in range(3))
        d.line([(0, y), (W, y)], fill=c)
    # 网格
    grid = (255, 255, 255)
    for x in range(0, W, 64):
        d.line([(x, 0), (x, H)], fill=(17, 25, 44), width=1)
    for y in range(0, H, 64):
        d.line([(0, y), (W, y)], fill=(17, 25, 44), width=1)
    # 角落光晕
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((-260, -300, 520, 360), fill=(56, 120, 150, 26))
    gd.ellipse((W - 420, H - 300, W + 220, H + 240), fill=(120, 80, 170, 22))
    img = Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")
    # 暗角
    vig = Image.new("L", (W, H), 0)
    vd = ImageDraw.Draw(vig)
    vd.rectangle((0, 0, W, H), fill=120)
    vd.ellipse((-W * 0.25, -H * 0.35, W * 1.25, H * 1.35), fill=0)
    black = Image.new("RGB", (W, H), (0, 0, 0))
    img = Image.composite(img, black, vig.point(lambda v: 255 - int(v * 1.1)))
    return img


BG = make_bg()


def base_frame():
    """返回带背景的 RGB 图（副本）"""
    return BG.copy()


def header(d, section="", label="AI 之家 · 实验记录", t=None, total=None):
    d.text((36, 24), label, font=F(17), fill=(120, 138, 166))
    if section:
        d.text((36 + int(tw(d, label, F(17))) + 18, 22), "·", font=F(17), fill=(80, 96, 122))
        d.text((36 + int(tw(d, label, F(17))) + 38, 23), section, font=F(17, True), fill=CYAN)
    d.line([(36, 52), (W - 36, 52)], fill=(30, 42, 68), width=1)


def footer(d, note="数据：runner/ 与 runner-v2/ 真实运行日志"):
    d.text((36, H - 28), note, font=F(14), fill=(74, 88, 112))


def section_title(t, kicker, title, sub=None, color=CYAN, appear=0.0):
    p = fade(t, appear, appear + 0.7)
    img = BG.copy()
    d = ImageDraw.Draw(img)
    header(d, kicker)
    y = 210
    d.line([(90, y - 44), (90 + int(56 * p), y - 44)], fill=color, width=4)
    draw_text(d, (90, y - 76), kicker, 19, fill=color, bold=True)
    draw_text(d, (90, y - 20), title, 52, fill=TEXT, bold=True)
    if sub:
        draw_text(d, (92, y + 62), sub, 24, fill=DIM, max_w=W - 200)
    return img


def note_line(d, xy, text, color=CYAN, size=18, max_w=None):
    x, y = xy
    d.rounded_rectangle((x, y + 4, x + 6, y + 4 + size + 2), radius=3, fill=color)
    draw_text(d, (x + 16, y), text, size, fill=TEXT, max_w=max_w)


# ---------------- 视频编码 ----------------
FFMPEG = "ffmpeg"


def run_frames(out_path, fps, duration, draw_fn, stills=(), progress_every=150, crf=18):
    """draw_fn(t)->PIL RGB Image；stills=[秒...] 时只导出 PNG 预览"""
    if stills:
        for s in stills:
            img = draw_fn(float(s))
            p = os.path.join(TMP_DIR if not os.path.isabs(out_path) else os.path.dirname(out_path),
                             f"still_{os.path.basename(out_path).split('.')[0]}_{s:.2f}.png")
            img.save(p)
            print("still:", p)
        return
    n = int(round(duration * fps))
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
           "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "rgb24",
           "-s", f"{W}x{H}", "-r", str(fps), "-i", "-",
           "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
           "-pix_fmt", "yuv420p", "-movflags", "+faststart", out_path]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        for i in range(n):
            img = draw_fn(i / fps)
            p.stdin.write(img.tobytes())
            if progress_every and i % progress_every == 0:
                print(f"  {os.path.basename(out_path)} {i}/{n} ({i*100//n}%)", flush=True)
        p.stdin.close()
    except BrokenPipeError:
        pass
    err = p.stderr.read().decode("utf-8", "ignore")
    p.wait()
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {err[-2000:]}")
    print("done:", out_path)


def load_json(name):
    with open(os.path.join(DATA_DIR, name), encoding="utf-8") as f:
        return json.load(f)


def artifacts():
    p = os.path.join(DATA_DIR, "artifacts.json")
    if os.path.exists(p):
        try:
            with open(p, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}
    return {}


def core_kb(default=33):
    b = artifacts().get("游戏/core.js", {}).get("bytes", 0)
    return "%.0f" % (b / 1024.0) if b else str(default)
