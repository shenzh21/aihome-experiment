# -*- coding: utf-8 -*-
"""扫描第 ⑥ 场日志，定位关键片段（只读）"""
import json, re, os
from datetime import datetime, timezone

P = r"<repo>\runner-v2\out\run-20261127-165934\events.jsonl"
OUT = r"<repo>\video\data\highlights_scan.txt"


def ep(ts):
    dt = datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    return dt.timestamp() + (float(ts[20:-1]) / 1000.0 if "." in ts else 0.0)


rows = []
start = None
first_write = None
versions = {}
demo_first = None
markers = {
    "jsdom": [], "added28": [], "ref_err": [], "boss_win": [], "win_word": [],
    "core_load": [], "qa_pass": [], "qa_fail": [], "sim_balance": [], "node_install": [],
    "kill": [], "write_tail": [],
}
qa_first = None
writes = []

for line in open(P, encoding="utf-8"):
    line = line.strip()
    if not line:
        continue
    e = json.loads(line)
    t = e.get("type")
    if t == "run_start":
        start = ep(e["ts"])
        rows.append(("RUN_START", 0, str(e.get("agents"))[:80]))
        continue
    ts = e.get("ts")
    if not ts or start is None:
        continue
    rel = ep(ts) - start
    blob = line
    if t == "action":
        a = e.get("args") or {}
        r = e.get("result") or {}
        act = e.get("action")
        if act == "write":
            writes.append((rel, e.get("agent"), a.get("path"), len(a.get("content") or "")))
            if first_write is None:
                first_write = (rel, e.get("agent"), a.get("path"))
        if "demo.html" in blob and demo_first is None and act in ("write", "shell"):
            demo_first = (rel, e.get("agent"), act, (a.get("path") or a.get("cmd") or "")[:120])
        op = (r.get("output_preview") or "") + "\n" + (r.get("summary") or "")
        if "jsdom" in blob and ("npm install" in blob or "added 28" in blob or "jsdom" in op):
            markers["jsdom"].append((rel, e.get("agent"), (a.get("cmd") or "")[:160], op[:200].replace("\n", " ⏎ "), e.get("step")))
        if "added 28" in blob:
            markers["added28"].append((rel, e.get("agent"), op[:120].replace("\n", " "), e.get("step")))
        if "root is not defined" in blob or "ReferenceError" in blob:
            markers["ref_err"].append((rel, e.get("agent"), act, (a.get("cmd") or a.get("path") or "")[:140], op[:260].replace("\n", " ⏎ "), e.get("step")))
        if "永远不会触发 win" in blob or "触发 win" in blob or "boss: 1" in blob:
            markers["boss_win"].append((rel, e.get("agent"), act, (a.get("cmd") or "")[:200], op[:300].replace("\n", " ⏎ "), e.get("step")))
        if "core.js 加载成功" in op or "core.js 加载成功" in blob:
            markers["core_load"].append((rel, e.get("agent"), e.get("step"), op[:120].replace("\n", " ")))
        for mm in re.finditer(r"QA\s*汇总[:：]\s*(\d+)\s*通过\s*/\s*(\d+)\s*失败", op):
            rec = (rel, int(mm.group(1)), int(mm.group(2)), e.get("agent"), e.get("step"))
            if int(mm.group(1)) + int(mm.group(2)) > 0:
                if qa_first is None:
                    qa_first = rec
                if int(mm.group(2)) == 0:
                    markers["qa_pass"].append(rec)
                else:
                    markers["qa_fail"].append(rec)
        if act == "shell" and "sim.js" in (a.get("cmd") or "") and rel > 3300:
            markers["sim_balance"].append((rel, e.get("agent"), (a.get("cmd") or "")[:180], e.get("step")))
        if act == "shell" and ("apk add" in (a.get("cmd") or "") or "npm install" in (a.get("cmd") or "")) and rel < 1200:
            markers["node_install"].append((rel, e.get("agent"), (a.get("cmd") or "")[:140]))
        if rel > 3480 and act in ("write", "shell"):
            markers["write_tail"].append((rel, e.get("agent"), act, (a.get("path") or a.get("cmd") or "")[:120]))
    if t == "run_end":
        markers["kill"].append((rel, e.get("stopReason"), e.get("totals", {}).get("steps"), e.get("totalCostUsd")))

lines = []
lines.append("RUN_START first_write=%s demo_first=%s qa_first=%s" % (first_write, demo_first, qa_first))
lines.append("first 15 writes:")
for w in writes[:15]:
    lines.append("  t=%.1f %s %s %dB" % (w[0], w[1], w[2], w[3]))
lines.append("last 10 writes:")
for w in writes[-10:]:
    lines.append("  t=%.1f %s %s %dB" % (w[0], w[1], w[2], w[3]))
for k, v in markers.items():
    lines.append("== %s (%d) ==" % (k, len(v)))
    for r in v[:8]:
        lines.append("  %s" % (r,))
# 按版本号找首次出现
for line in open(P, encoding="utf-8"):
    e = json.loads(line)
    if e.get("type") != "action":
        continue
    r = e.get("result") or {}
    op = (r.get("output_preview") or "") + "\n" + (r.get("summary") or "")
    for m in re.finditer(r"^#{2,4}\s*(v[\d.]+[^\n]{0,40})$", op, re.M):
        lab = m.group(1).strip()
        short = lab.split()[0]
        if short not in versions:
            versions[short] = (ep(e["ts"]) - start, lab)
lines.append("== versions ==")
for k, v in sorted(versions.items(), key=lambda x: x[1][0]):
    lines.append("  %s  t=%.1f  %s" % (k, v[0], v[1]))
open(OUT, "w", encoding="utf-8").write("\n".join(lines))
print("written", OUT, len(lines))
