#!/usr/bin/env python3
"""開発が進んでいるかを点検するフック（決まりは CLAUDE.md の第 4 章）。

サブエージェントへ次の作業を頼む時（Agent・SendMessage）に、最後のマージからの時間を調べる。
マージしていない作業があり、3 時間を超えていれば、Claude に知らせる。

  - Claude に知らせるだけで、操作は止めず、ユーザーの確認も求めない。調べられない時も、何も出さずに終わる
  - 同じ知らせは 1 時間に 1 回まで。サブエージェントの中では知らせない
  - 時間は、最後のマージと、マージしていない最初のコミットの、新しい方から数える
    （前の開発から日がたっていても、作業を始めてからの時間だけを数えるため）
"""
import json
import os
import subprocess
import sys
import tempfile
import time

LIMIT = 3 * 3600   # v1.3.0 の PR 1〜6 は、長くても 2 時間 30 分の間隔でマージできた
REPEAT = 3600
ACTIVE = 24 * 3600  # 最後のコミットがこれより古いブランチは、今の作業に数えない


def git(root, *args):
    r = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True, timeout=10)
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return r.stdout.split()


def stalled(root, now):
    """マージされないまま続いている秒数と、コミットの数。作業がなければ None。"""
    merged = int(git(root, "log", "-1", "--first-parent", "--format=%ct", "origin/main")[0])
    refs = git(root, "for-each-ref", "--no-merged=origin/main", "--format=%(committerdate:unix) %(refname)", "refs/heads")
    active = [name for when, name in zip(refs[::2], refs[1::2]) if now - int(when) < ACTIVE]
    if not active:
        return None
    times = [int(t) for t in git(root, "log", "--format=%ct", *active, "--not", "origin/main")]
    return now - max(merged, min(times)), len(times)


def main():
    data = json.load(sys.stdin)
    if data.get("agent_id"):
        return
    root = os.environ.get("CLAUDE_PROJECT_DIR") or data["cwd"]
    now = int(time.time())
    found = stalled(root, now)
    if not found or found[0] < LIMIT:
        return
    mark = os.path.join(tempfile.gettempdir(), "clm-progress-%s" % data.get("session_id", ""))
    if os.path.exists(mark) and now - os.path.getmtime(mark) < REPEAT:
        return
    with open(mark, "w"):
        pass
    text = (
        "進み具合の点検: %.1f 時間、main へのマージがありません（マージしていないコミット %d 件）。"
        "次の作業を頼む前に、CLAUDE.md の第 4 章に従って、マージできる分を先にマージするか、PR を分けてください。"
        % (found[0] / 3600, found[1])
    )
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": text}}))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass  # 点検の失敗で、作業を止めない
