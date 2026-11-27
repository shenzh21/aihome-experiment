# -*- coding: utf-8 -*-
"""v2：关键片段精选回放 + 其余四段不变，输出 AI之家实验记录-v2.mp4"""
import os
import sys
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import lib

TMP = os.path.join(HERE, "tmp")
DELIV = os.path.join(os.path.dirname(HERE), "deliverables")
FINAL = os.path.join(DELIV, "AI之家实验记录-v2.mp4")
os.makedirs(DELIV, exist_ok=True)

SEGS = [
    ("intro", "render_intro.py", "intro.mp4"),
    ("part1", "render_part1.py", "part1.mp4"),
    ("part2", "render_part2.py", "part2.mp4"),
    ("replay_v2", "render_replay_v2.py", "replay_v2.mp4"),
    ("outro", "render_outro.py", "outro.mp4"),
]


def py(script, *args):
    cmd = [sys.executable, os.path.join(HERE, script)] + list(args)
    print(">>", " ".join(cmd), flush=True)
    r = subprocess.run(cmd, cwd=HERE)
    if r.returncode != 0:
        raise SystemExit("failed: " + script)


def main():
    parts = []
    for name, script, outfile in SEGS:
        out = os.path.join(TMP, outfile)
        if not os.path.exists(out) or os.path.getsize(out) < 10000:
            py(script, out)
        parts.append(out)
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
    print(">> concat", FINAL, flush=True)
    r = subprocess.run(cmd)
    if r.returncode != 0:
        raise SystemExit("concat failed")
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration,size",
                        "-of", "default=noprint_wrappers=1", FINAL], capture_output=True, text=True)
    print(r.stdout)


if __name__ == "__main__":
    main()
