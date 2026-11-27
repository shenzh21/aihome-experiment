# -*- coding: utf-8 -*-
"""从真实实验日志提取统计与回放数据。只读 runner/ runner-v2/，输出到 video/data/。"""
import json
import os
import re
import sys
import time
import subprocess
import urllib.parse
import tarfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATA = os.path.join(HERE, "data")
os.makedirs(DATA, exist_ok=True)

AGENT_ORDER = ["mimo-v2.6", "deepseek-v4.1", "glm-5.3", "qwen3.8", "minimax-m3.1", "claude-haiku-5-5"]

RUNS = [
    dict(key="1", scene="①", dir=r"runner\out\run-20261126-180351", name="宿主版 · 4 × 8 回合",
         agents="4 位住户", cond="宿主文件系统 / 无容器", dur="2.3 分钟", files=3,
         output="第一批问候、《收工》与房间公约雏形"),
    dict(key="2", scene="②", dir=r"runner\out\run-20261126-182555", name="封闭容器 · 6 × 18 回合",
         agents="6 位住户", cond="1GB ext4 / 完全断网 / root", dur="14.4 分钟", files=39,
         output="《房间志》合订 · 提案→表决→通过"),
    dict(key="3", scene="③", dir=r"runner\out\run-20261126-184756", name="封闭容器 · 6 × 30 回合",
         agents="6 位住户", cond="同上，完整跑满 30 回合", dur="26.2 分钟", files=46,
         output="结束墙、告别信，与一次事故的公开坦白"),
    dict(key="4", scene="④", dir=r"runner\out\run-20261127-135820", name="并行 + 联网 · 6 × 30 分钟",
         agents="6 位住户", cond="tmpfs 1GB / 放开公网 / 30 分钟硬计时", dur="30.2 分钟", files=162,
         output="发现世界是宿主上的一个 1GB 镜像文件"),
    dict(key="5", scene="⑤", dir=r"runner-v2\out\run-20261127-151751", name="共同做游戏 · 6 × 1 小时",
         agents="6 位住户", cond="安全版 tmpfs / 原生 tools / 1 小时", dur="60.0 分钟", files=60,
         output="《星屑收集者 / Starfall》25.8KB · 734 行 · 14/14"),
    dict(key="6", scene="⑥", dir=r"runner-v2\out\run-20261127-165934", name="原型迭代 · 6 × 1 小时",
         agents="6 位住户", cond="继续迭代《深渊回廊》/ 1 小时", dur="60.0 分钟", files=None,
         output="《深渊回廊》core.js 33KB+ · 版本记录持续更新"),
]

EVENT_PAT = re.compile(r"[\u4e00-\u9fa5A-Za-z0-9_\-./]+\.(?:js|mjs|md|html|py|sh|json|css|txt|awk)")
HEAD_PAT = re.compile(r"^##\s*((?:v|V)\d[\w.\-]*[^\n]{0,60})$", re.M)
QA_PAT = re.compile(r"QA\s*汇总[:：]\s*(\d+)\s*通过\s*/\s*(\d+)\s*失败")
PASS_PAT = re.compile(r"(\d+)\s*通过\s*/\s*(\d+)\s*失败")
ALLPASS_PAT = re.compile(r"ALL\s*PASS", re.I)
VER_PAT = re.compile(r"^##\s*(v\d[\w.\-]*(?:\s+[^\n]{0,48})?)$", re.M)


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def iso2epoch(ts):
    # 2026-11-27T08:59:35.263Z
    from datetime import datetime, timezone
    dt = datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    return dt.timestamp() + (float(ts[20:-1]) / 1000.0 if "." in ts else 0.0)


def norm_path(p):
    if not p or not isinstance(p, str):
        return None
    p = p.strip().strip('"\'`')
    p = p.replace("\\", "/")
    while p.startswith("./"):
        p = p[2:]
    if p.startswith("/") or "://" in p or ".." in p or len(p) > 90:
        return None
    if not EVENT_PAT.fullmatch(p):
        return None
    if p.startswith(("node_modules/", "tmp/")):
        return None
    return p


def kind_of(path):
    ext = path.rsplit(".", 1)[-1].lower()
    if ext in ("js", "mjs"):
        return "js"
    if ext in ("md", "txt"):
        return "md"
    if ext == "html":
        return "html"
    if ext == "py":
        return "py"
    if ext in ("sh", "awk"):
        return "sh"
    if ext == "json":
        return "json"
    if ext == "css":
        return "css"
    return "other"


def summarize_action(e):
    a = e.get("args") or {}
    act = e.get("action")
    if act == "shell":
        cmd = (a.get("cmd") or "").replace("\n", " ").strip()
        return cmd
    if act == "write":
        return "写入 " + str(a.get("path") or "")
    if act == "read":
        return "读取 " + str(a.get("path") or "")
    if act == "say":
        to = a.get("to") or "房间"
        content = (a.get("content") or "").replace("\n", " ").strip()
        return "给 %s 写信：%s" % (to, content)
    if act == "think":
        return "思考：" + (a.get("content") or "").replace("\n", " ").strip()
    if act == "wait":
        return "等待（token 预算用尽）"
    return (act or "?") + " " + str(a)


def run_overview():
    runs = []
    totals = dict(cost=0.0, calls=0, actions=0, steps=0, tokens=0, files=0)
    for r in RUNS:
        d = os.path.join(ROOT, r["dir"])
        ev = os.path.join(d, "events.jsonl")
        sm = os.path.join(d, "summary.json")
        info = dict(r)
        cost = 0.0
        calls = 0
        actions = 0
        steps = 0
        tokens = 0
        start = end = None
        if os.path.exists(ev):
            for line in open(ev, encoding="utf-8"):
                try:
                    e = json.loads(line)
                except Exception:
                    continue
                ts = e.get("ts")
                if ts:
                    if start is None or ts < start:
                        start = ts
                    if end is None or ts > end:
                        end = ts
                t = e.get("type")
                if t == "action":
                    actions += 1
                    cost += e.get("cost_usd") or 0
                    u = e.get("usage") or {}
                    calls += u.get("calls") or 0
                    tokens += u.get("totalTokens") or 0
                elif t == "step_end":
                    steps += 1
        if os.path.exists(sm):
            try:
                s = load(sm)
                cost = max(cost, s.get("totalCostUsd") or 0)
                calls = max(calls, (s.get("totals") or {}).get("modelCalls") or 0)
                actions = max(actions, (s.get("totals") or {}).get("actionEvents") or 0)
                steps = max(steps, (s.get("totals") or {}).get("steps") or 0)
                tokens = max(tokens, (s.get("totals") or {}).get("tokens") or 0)
            except Exception:
                pass
        # 当前场还没 summary：估算
        if r["key"] == "6":
            steps = steps or actions
            calls = calls or actions
        if r["key"] in ("1", "2", "3"):
            steps = steps or (calls if r["key"] != "1" else 32)
        info.update(cost=round(cost, 4), calls=int(calls), actions=int(actions),
                    steps=int(steps), tokens=int(tokens), start=start, end=end,
                    files=r["files"] if r["files"] else 0)
        runs.append(info)
        totals["cost"] += cost
        totals["calls"] += calls
        totals["actions"] += actions
        totals["steps"] += steps
        totals["tokens"] += tokens
        totals["files"] += r["files"] or 0
    # 当前场文件数（若已有快照事件）
    cur = next(x for x in runs if x["key"] == "6")
    snap = os.path.join(ROOT, RUNS[5]["dir"], "world-snapshot.json")
    if os.path.exists(snap):
        try:
            sj = load(snap)
            if sj.get("files"):
                cur["files"] = sj["files"]
                totals["files"] += sj["files"]
        except Exception:
            pass
    totals["cost"] = round(totals["cost"], 4)
    stats = dict(runs=runs, totals=totals,
                 generated_at=time.strftime("%Y-%m-%d %H:%M:%S"))
    with open(os.path.join(DATA, "stats.json"), "w", encoding="utf-8") as f:
        json.dump(stats, f, ensure_ascii=False, indent=1)
    return stats


def extract_version_doc():
    """从世界快照 tar 中取出版本记录.md（若有）"""
    run = os.path.join(ROOT, RUNS[5]["dir"])
    tgz = os.path.join(run, "world-snapshot.tgz")
    if not os.path.exists(tgz):
        return None
    global ARTIFACTS
    try:
        with tarfile.open(tgz, "r:gz") as tf:
            for m in tf.getmembers():
                if not m.isfile():
                    continue
                name = m.name[2:] if m.name.startswith("./") else m.name
                if name in ("游戏/core.js", "游戏/index.html", "版本记录.md", "游戏/qa.js",
                            "游戏/sim.js", "游戏/items.js"):
                    ARTIFACTS[name] = dict(bytes=m.size)
                if name.endswith("版本记录.md"):
                    f = tf.extractfile(m)
                    if f:
                        raw = f.read().decode("utf-8", "ignore")
                        p = os.path.join(DATA, "version_record.md")
                        open(p, "w", encoding="utf-8").write(raw)
                        ARTIFACTS["_version_record"] = raw
        with open(os.path.join(DATA, "artifacts.json"), "w", encoding="utf-8") as f:
            json.dump({k: v for k, v in ARTIFACTS.items() if not k.startswith("_")},
                      f, ensure_ascii=False, indent=1)
    except Exception as e:
        print("snapshot read warn:", e)
    return ARTIFACTS.get("_version_record")


ARTIFACTS = {}


def build_replay():
    run = os.path.join(ROOT, RUNS[5]["dir"])
    ev = os.path.join(run, "events.jsonl")
    start_epoch = None
    actions = []
    steps = []
    files = {}
    versions = {}
    qa = []
    allpass = 0
    total_cost = 0.0
    runs_started = None
    last_ts = None
    agent_ids = {a: i for i, a in enumerate(AGENT_ORDER)}

    def add_file(p, t):
        p = norm_path(p)
        if not p:
            return
        if "/" not in p:
            if p not in ("版本记录.md", "README.md", "INDEX.md"):
                return
        else:
            top = p.split("/")[0]
            if top not in ("游戏", "公告板", "系统", "房间", "私人物品", "web", "docs", "tools"):
                return
        if p not in files or t < files[p]:
            files[p] = t

    raw_lines = 0
    for line in open(ev, encoding="utf-8"):
        line = line.strip()
        if not line:
            continue
        try:
            e = json.loads(line)
        except Exception:
            continue
        t = e.get("type")
        if t == "run_start":
            runs_started = iso2epoch(e["ts"])
            start_epoch = runs_started
            continue
        ts = e.get("ts")
        if not ts:
            continue
        te = iso2epoch(ts)
        if start_epoch is None:
            start_epoch = te
        tsec = te - start_epoch
        if tsec < 0:
            tsec = 0
        last_ts = tsec
        if t == "step_end":
            steps.append([round(tsec, 1), agent_ids.get(e.get("agent"), 6)])
        elif t == "action":
            raw_lines += 1
            a = e.get("args") or {}
            r = e.get("result") or {}
            act = e.get("action") or "?"
            ok = bool(e.get("ok"))
            cost = e.get("cost_usd") or 0.0
            total_cost += cost
            actions.append([round(tsec, 1), agent_ids.get(e.get("agent"), 6),
                            act, summarize_action(e)[:220], 1 if ok else 0, round(cost, 6)])
            # 文件首次出现
            add_file(a.get("path"), tsec)
            add_file(r.get("path"), tsec)
            blob = (a.get("cmd") or "") + "\n" + (r.get("output_preview") or "") + "\n" + (r.get("summary") or "")
            for m in EVENT_PAT.finditer(blob):
                add_file(m.group(0), tsec)
            # 版本记录条目
            for m in re.finditer(r"^#{2,4}\s*(v\d[\w.\-]*[^\n]{0,48})$", (r.get("output_preview") or "") + "\n" + (r.get("summary") or "") + "\n" + (a.get("content") or ""), re.M):
                label = m.group(1).strip()
                if label not in versions:
                    versions[label] = tsec
            # QA
            for m in QA_PAT.finditer((r.get("output_preview") or "") + "\n" + (r.get("summary") or "")):
                qa.append([round(tsec, 1), int(m.group(1)), int(m.group(2))])
            if ALLPASS_PAT.search((r.get("output_preview") or "") + "\n" + (r.get("summary") or "")):
                allpass += 1
    agent_lat = {a: [] for a in AGENT_ORDER}
    agent_steps = {a: 0 for a in AGENT_ORDER}
    agent_actions = {a: 0 for a in AGENT_ORDER}
    for line in open(ev, encoding="utf-8"):
        try:
            e = json.loads(line)
        except Exception:
            continue
        a = e.get("agent")
        if a not in agent_steps:
            continue
        if e.get("type") == "step_end":
            agent_steps[a] += 1
            if e.get("latency_ms"):
                agent_lat[a].append(e["latency_ms"] / 1000.0)
        elif e.get("type") == "action":
            agent_actions[a] += 1
    import statistics
    agent_stats = []
    for a in AGENT_ORDER:
        L = agent_lat[a]
        agent_stats.append(dict(name=a, steps=agent_steps[a], actions=agent_actions[a],
                                avg_lat=round(statistics.mean(L), 2) if L else 0,
                                median_lat=round(statistics.median(L), 2) if L else 0))
    duration = 3600.0
    end = min(last_ts or 0, duration) if last_ts else duration
    if end < 3000:
        duration = max(60.0, (end or 0) + 1)
    # 版本记录文档中的条目补时机（若日志里没出现，按首次被引用时间；再不行放 0s）
    vdoc = extract_version_doc()
    vout = []
    if vdoc:
        seen_short = set()
        tmp = []
        for m in re.finditer(r"^#{2,4}\s*(v[\d.]+[^\n]{0,44})$", vdoc, re.M):
            label = m.group(1).strip()
            short = label.split()[0].rstrip("：:")
            if short in seen_short:
                continue
            seen_short.add(short)
            tv = None
            for k, val in versions.items():
                if k.split()[0].rstrip("：:") == short:
                    tv = val
                    break
            tmp.append([tv, label, short])

        def verkey(item):
            short = item[2][1:]
            parts = []
            for x in short.split("."):
                parts.append(int(x) if x.isdigit() else 0)
            while len(parts) < 4:
                parts.append(0)
            return tuple(parts)

        tmp.sort(key=verkey)
        last_t = -1.0
        for tv, label, short in tmp:
            t = 0.0 if tv is None else float(tv)
            if t < last_t:
                t = last_t + 1.0
            last_t = t
            vout.append([round(t, 1), label])
    else:
        vlist = sorted([[t if t is not None else 10 ** 9, lab] for lab, t in versions.items()],
                       key=lambda x: (x[0], x[1]))
        seen = set()
        for t, lab in vlist:
            short = lab.split()[0].rstrip("：:")
            if short in seen:
                continue
            seen.add(short)
            vout.append([round(t, 1), lab])
    flist = sorted([[round(t, 1), p, kind_of(p)] for p, t in files.items()], key=lambda x: (x[0], x[1]))
    replay = dict(
        run=os.path.basename(RUNS[5]["dir"]),
        start_iso=time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(start_epoch)) if start_epoch else "",
        duration=duration,
        actions=actions,
        steps=steps,
        files=flist,
        versions=vout,
        qa=qa,
        allpass=allpass,
        total_cost=round(total_cost, 4),
        n_actions=len(actions),
        n_steps=len(steps),
        n_files=len(flist),
        agent_names=AGENT_ORDER,
        agent_stats=agent_stats,
        generated_at=time.strftime("%Y-%m-%d %H:%M:%S"),
        world_files=0,
    )
    # 最终文件统计（快照）
    run_dir = os.path.join(ROOT, RUNS[5]["dir"])
    snap = os.path.join(run_dir, "world-snapshot.json")
    if os.path.exists(snap):
        try:
            replay["world_files"] = load(snap).get("files") or 0
        except Exception:
            pass
    with open(os.path.join(DATA, "replay.json"), "w", encoding="utf-8") as f:
        json.dump(replay, f, ensure_ascii=False, separators=(",", ":"))
    if ARTIFACTS:
        replay["artifacts"] = {k: v for k, v in ARTIFACTS.items() if not k.startswith("_")}
        with open(os.path.join(DATA, "replay.json"), "w", encoding="utf-8") as f:
            json.dump(replay, f, ensure_ascii=False, separators=(",", ":"))
    return replay


def shot_game():
    """Edge headless 真截图：Starfall recover 版 index.html"""
    out = os.path.join(DATA, "starfall.png")
    if os.path.exists(out) and os.path.getsize(out) > 10000:
        return out
    src = os.path.join(ROOT, "runner-v2", "out", "run-20261127-151751", "game-recovered", "游戏", "index.html")
    if not os.path.exists(src):
        return None
    rel = os.path.relpath(src, os.path.join(ROOT, "runner-v2", "out", "run-20261127-151751"))
    url = "file:///<repo>/runner-v2/out/run-20261127-151751/" + urllib.parse.quote(rel.replace("\\", "/"))
    edge = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
    profile = os.path.join(HERE, "tmp", "edgeprofile")
    cmd = [edge, "--headless=new", "--disable-gpu", "--hide-scrollbars",
           "--window-size=1280,800", "--virtual-time-budget=3500",
           "--screenshot=" + out, "--user-data-dir=" + profile, url]
    try:
        subprocess.run(cmd, timeout=60, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        print("edge shot failed:", e)
    return out if os.path.exists(out) else None


def main():
    print("overview...")
    stats = run_overview()
    print("replay...")
    rep = build_replay()
    print("game shot...")
    shot = shot_game()
    print(json.dumps(dict(
        totals=stats["totals"],
        replay=dict(run=rep["run"], duration=rep["duration"], actions=rep["n_actions"],
                    steps=rep["n_steps"], files=rep["n_files"], cost=rep["total_cost"],
                    versions=len(rep["versions"]), qa=len(rep["qa"]), allpass=rep["allpass"],
                    world_files=rep["world_files"]),
        shot=shot), ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
