"""Calls a LeetCode Solution method with JSON arguments from stdin."""

import bisect
import collections
import functools
import heapq
import itertools
import json
import math
import operator
import os
import random
import re
import string
import sys
import traceback
import typing

sys.setrecursionlimit(20000)


class ListNode:
    def __init__(self, val=0, next=None):
        self.val = val
        self.next = next


class TreeNode:
    def __init__(self, val=0, left=None, right=None):
        self.val = val
        self.left = left
        self.right = right


def element(kind):
    if kind.endswith("[]"):
        return kind[:-2]
    m = re.fullmatch(r"list<(.+)>", kind)
    return m.group(1) if m else None


def decode(value, kind):
    if kind == "ListNode":
        head = None
        for v in reversed(value or []):
            head = ListNode(v, head)
        return head
    if kind == "TreeNode":
        if not value:
            return None
        root = TreeNode(value[0])
        queue, i = collections.deque([root]), 1
        while queue and i < len(value):
            node = queue.popleft()
            for side in ("left", "right"):
                if i < len(value) and value[i] is not None:
                    child = TreeNode(value[i])
                    setattr(node, side, child)
                    queue.append(child)
                i += 1
        return root
    inner = element(kind)
    if inner and value is not None:
        return [decode(v, inner) for v in value]
    return float(value) if kind == "double" else value


def encode(value, kind):
    if kind == "ListNode":
        out = []
        while value is not None:
            out.append(value.val)
            if len(out) > 100000:
                raise ValueError("The returned linked list has a cycle")
            value = value.next
        return out
    if kind == "TreeNode":
        out, queue = [], collections.deque([value])
        while queue:
            node = queue.popleft()
            out.append(None if node is None else node.val)
            if len(out) > 100000:
                raise ValueError("The returned tree has a cycle")
            if node is not None:
                queue.append(node.left)
                queue.append(node.right)
        while out and out[-1] is None:
            out.pop()
        return out
    inner = element(kind)
    if inner and value is not None:
        return [encode(v, inner) for v in value]
    return value


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else "."
    with open(os.path.join(folder, "meta.json")) as f:
        meta = json.load(f)
    with open(os.path.join(folder, "solution.py"), encoding="utf-8") as f:
        source = f.read()
    # What LeetCode has imported before the student's first line.
    names = {"__name__": "solution", "ListNode": ListNode, "TreeNode": TreeNode}
    for module in (typing, collections, itertools, functools, heapq, bisect, math, operator, string):
        names.update({n: getattr(module, n) for n in getattr(module, "__all__", dir(module)) if not n.startswith("_")})
    for module in (bisect, collections, functools, heapq, itertools, json, math, operator, random, re, string, sys, typing):
        names[module.__name__] = module
    # math.pow and operator.pow shadow the builtin otherwise.
    names["pow"] = pow
    names["inf"] = math.inf
    args = [decode(v, k) for v, k in zip(json.load(sys.stdin), meta["params"], strict=True)]
    try:
        exec(compile(source, os.path.join(folder, "solution.py"), "exec"), names)
        result = getattr(names["Solution"](), meta["name"])(*args)
        if meta["returns"] == "void":
            i = meta.get("output_param") or 0
            encoded = encode(args[i], meta["params"][i])
        else:
            encoded = encode(result, meta["returns"])
        text = json.dumps(encoded, default=list)
    except Exception as err:
        # Only the student's own frames.
        frames = [f for f in traceback.extract_tb(err.__traceback__) if f.filename.endswith("solution.py")]
        for f in frames[-6:]:
            print(f'  File "solution.py", line {f.lineno}, in {f.name}\n    {f.line}', file=sys.stderr)
        print(f"{type(err).__name__}: {err}", file=sys.stderr)
        sys.exit(1)
    # The sandbox names a file; OnlineCompiler.io returns what is left in OUTPUT_DIR.
    path = os.environ.get("RESULT_PATH") or os.path.join(os.environ["OUTPUT_DIR"], "answer.txt")
    with open(path, "w") as f:
        f.write(text)


main()
