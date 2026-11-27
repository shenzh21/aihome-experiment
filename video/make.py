# -*- coding: utf-8 -*-
"""串联全片：prep_data → 各段渲染 → ffmpeg 拼接 → deliverables"""
import os
import sys
import time
import shutil
import subprocess
import argparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import lib

ROOT = os.path.dirname(HERE)
TMP = os.path.join(HERE, "tmp")
DELIV = os.path.join(ROOT, "deliverables")
FINAL = os.path.join(DELIV, "AI之家实验记录.mp4")
os.makedirs(DELIV, exist_ok=True)

SEGS = [
    ("intro", "render_intro.py", "intro.mp4", 8.0, 25),
    ("part1", "render_part1.py", "part1.mp4", 80.0, 25),
    ("part2", "render_part2.py", "part2.mp4", 150.0, 25),
    ("replay", "render_replay.py", "replay.mp4", 360.0, 10),
    ("outro", "render_outro.py", "outro.mp4", 10.0, 25),
]


def py(script, *args, **kw):
    cmd = [sys.executable, os.path.join(HERE, script)] + list(args)
    print(">>", " ".join(cmd))
    r = subprocess.run(cmd, cwd=HERE, **kw)
    if r.returncode != 0:
        raise SystemExit("failed: " + script)


def prep():
    py("prep_data.py")


def render_one(name, script, outfile, dur, fps):
    out = os.path.join(TMP, outfile)
    if os.path.exists(out) and os.path.getsize(out) > 10000:
        print("skip existing", outfile)
        return out
    t0 = time.time()
    py(script, out)
    print("  ->%s (%.1fs, %.1f MB)" % (outfile, time.time() - t0, os.path.getsize(out) / 1e6))
    return out


def stills():
    """关键帧预览"""
    req = {
        "render_intro.py": ("intro", [0.8, 3.0, 6.0]),
        "render_part1.py": ("part1", [3.0, 14.0, 30.0, 52.0, 72.0]),
        "render_part2.py": ("part2", [8.0, 33.0, 60.0, 88.0, 116.0, 140.0]),
        "render_replay.py": ("replay", [1.5, 60.0, 180.0, 300.0, 356.5]),
        "render_outro.py": ("outro", [5.0]),
    }
    for script, (prefix, ts) in req.items():
        py(script, os.path.join(TMP, prefix + ".mp4"),
           "--stills", ",".join(str(x) for x in ts))
    for f in os.listdir(TMP):
        if f.startswith("still_") and f.endswith(".png"):
            dst = os.path.join(lib.SAMPLE_DIR, f[6:])
            shutil.copyfile(os.path.join(TMP, f), dst)
            print("sample:", dst)


def concat(parts):
    # 用 filter_complex 统一到 25fps 再拼接：避免 concat demuxer 在 10fps/25fps 混合时时间轴错乱
    inputs = []
    for p in parts:
        inputs += ["-i", p]
    n = len(parts)
    chain = "".join("[%d:v]fps=25,setpts=PTS-STARTPTS[v%d];" % (i, i) for i in range(n))
    chain += "".join("[v%d]" % i for i in range(n)) + "concat=n=%d:v=1:a=0[out]" % n
    cmd = [lib.FFMPEG, "-y", "-hide_banner", "-loglevel", "error"] + inputs + [
        "-filter_complex", chain, "-map", "[out]", "-an",
        "-c:v", "libx264", "-preset", "medium", "-crf", "18",
        "-pix_fmt", "yuv420p", "-r", "25", "-movflags", "+faststart", FINAL]
    print(">> concat", FINAL)
    r = subprocess.run(cmd)
    if r.returncode != 0:
        raise SystemExit("concat failed")


def probe():
    cmd = ["ffprobe", "-v", "error", "-show_entries", "format=duration,size,bit_rate",
           "-of", "default=noprint_wrappers=1", FINAL]
    print(subprocess.run(cmd, capture_output=True, text=True).stdout)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--skip-prep", action="store_true")
    ap.add_argument("--stills", action="store_true")
    ap.add_argument("--keep", action="store_true", help="保留分段 mp4")
    args = ap.parse_args()
    if not args.skip_prep:
        prep()
    if args.stills:
        stills()
        return
    only = set(x.strip() for x in args.only.split(",") if x.strip())
    parts = []
    for name, script, outfile, dur, fps in SEGS:
        if only and name not in only:
            p = os.path.join(TMP, outfile)
            if os.path.exists(p):
                parts.append(p)
            continue
        parts.append(render_one(name, script, outfile, dur, fps))
    if len(parts) == len(SEGS):
        concat(parts)
        probe()
        if not args.keep:
            for p in parts:
                try:
                    os.remove(p)
                except OSError:
                    pass
    else:
        print("missing segments:", [s[0] for s in SEGS if os.path.join(TMP, s[2]) not in parts])


if __name__ == "__main__":
    main()
