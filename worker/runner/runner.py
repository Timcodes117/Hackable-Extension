"""Runs one program against a batch of tests and prints the results as JSON.

Reads one job from stdin and writes one result to stdout. It never sees the
expected outputs: the Worker compares, so student code can't read or forge them.

Job:
  language  "python" | "javascript" | "java" | "cpp"
  mode      "stdio" (whole program, test = stdin text)
            "function" (LeetCode Solution class, test = list of JSON arguments)
  code      source text
  meta      function mode only: {name, params: [type], returns, output_param}
  tests     list of tests
Result:
  {"compile_error": str | null,
   "results": [{"status": "ok" | "error" | "timeout" | "not_run",
                "output": str, "stdout": str, "stderr": str, "ms": int}]}

This process runs as root; everything it starts runs as the `runner` user, with
limits, in a fresh folder, and is killed when its test ends.
"""

import ctypes
import json
import os
import re
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DRIVERS = os.path.join(HERE, "drivers")
BUILT = os.path.join(HERE, "built")
UID = 10001

MB = 1024 * 1024
MEMORY_MB = 256
# CPU seconds. Wall time is allowed to be longer because the container has a
# quarter of a core: 2 s of work can take 8 s on the clock.
CPU_S = {"python": 2, "javascript": 2, "cpp": 2, "java": 5}
WALL_FACTOR = 4
COMPILE_WALL_S = 40
BUDGET_S = 60
OUTPUT_MAX = 64 * 1024
ERROR_MAX = 4000

CXX = ["g++", "-std=c++20", "-O1", "-D_GLIBCXX_ASSERTIONS"]
JAVA_FLAGS = [f"-Xmx{MEMORY_MB}m", "-Xss64m", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-Xshare:auto"]


def adopt_orphans():
    """Become the parent of orphaned grandchildren, so they can be reaped here.
    Otherwise dead ones pile up under PID 1 and use up the process limit."""
    PR_SET_CHILD_SUBREAPER = 36
    ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)


def reap_orphans():
    try:
        while os.waitpid(-1, 0):
            pass
    except ChildProcessError:
        pass


def kill_leftovers():
    """Kill whatever the runner user still has going, daemons included."""
    for _ in range(20):
        found = False
        for pid in filter(str.isdigit, os.listdir("/proc")):
            try:
                if os.stat(f"/proc/{pid}").st_uid != UID:
                    continue
                with open(f"/proc/{pid}/stat") as f:
                    if f.read().rsplit(")", 1)[1].split()[0] == "Z":
                        continue
                os.kill(int(pid), signal.SIGKILL)
                found = True
            except (OSError, IndexError):
                continue
        if not found:
            return
        time.sleep(0.01)


def drop_privileges(cpu_s, address_mb):
    def apply():
        os.setsid()
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        resource.setrlimit(resource.RLIMIT_FSIZE, (16 * MB, 16 * MB))
        resource.setrlimit(resource.RLIMIT_NPROC, (128, 128))
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_s, cpu_s + 1))
        if address_mb:
            resource.setrlimit(resource.RLIMIT_AS, (address_mb * MB, address_mb * MB))
        os.setgroups([])
        os.setgid(UID)
        os.setuid(UID)

    return apply


def read_capped(path, limit):
    try:
        # O_NOFOLLOW: this is root reading a folder the student's code can write.
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return ""
    with os.fdopen(fd, "rb") as f:
        data = f.read(limit + 1)
    text = data[:limit].decode("utf-8", "replace")
    return text + "\n…(truncated)" if len(data) > limit else text


def execute(cmd, cwd, stdin_text, cpu_s, wall_s, address_mb=0, env=None):
    """Run one command as the runner user. Output goes to files, so a flood can't fill memory."""
    logs = tempfile.mkdtemp(prefix="logs-")
    out_path, err_path = os.path.join(logs, "out"), os.path.join(logs, "err")
    started = time.monotonic()
    timed_out = False
    try:
        with open(out_path, "wb") as out, open(err_path, "wb") as err, tempfile.TemporaryFile() as stdin:
            stdin.write(stdin_text.encode())
            stdin.seek(0)
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                stdin=stdin,
                stdout=out,
                stderr=err,
                env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": cwd, "TMPDIR": cwd, "LANG": "C.UTF-8", **(env or {})},
                preexec_fn=drop_privileges(cpu_s, address_mb),
            )
            try:
                proc.wait(timeout=wall_s)
            except subprocess.TimeoutExpired:
                timed_out = True
            kill_leftovers()
            proc.wait()
            reap_orphans()
        code = proc.returncode
        if code == -signal.SIGXCPU:
            timed_out = True
        return {
            "code": code,
            "timed_out": timed_out,
            "stdout": read_capped(out_path, OUTPUT_MAX),
            "stderr": read_capped(err_path, OUTPUT_MAX),
            "ms": int((time.monotonic() - started) * 1000),
        }
    finally:
        shutil.rmtree(logs, ignore_errors=True)


def write(folder, name, text):
    with open(os.path.join(folder, name), "w", encoding="utf-8") as f:
        f.write(text)


def fresh_dir(prefix, writable):
    path = tempfile.mkdtemp(prefix=prefix)
    os.chmod(path, 0o755)
    if writable:
        os.chown(path, UID, UID)
    return path


def clip_error(text):
    """Keep both ends: the message is last in Python and first in the others."""
    text = text.strip()
    if len(text) <= ERROR_MAX:
        return text
    half = ERROR_MAX // 2
    return text[:half] + "\n…\n" + text[-half:]


# ------------------------------------------------------------------ languages


def cpp_type(name):
    base = {
        "integer": "int",
        "long": "long long",
        "double": "double",
        "boolean": "bool",
        "string": "std::string",
        "character": "char",
        "ListNode": "ListNode*",
        "TreeNode": "TreeNode*",
    }
    if name.endswith("[]"):
        return f"std::vector<{cpp_type(name[:-2])}>"
    inner = re.fullmatch(r"list<(.+)>", name)
    if inner:
        return f"std::vector<{cpp_type(inner.group(1))}>"
    if name not in base:
        raise ValueError(f"unsupported type {name}")
    return base[name]


def cpp_main(meta):
    params = meta["params"]
    lines = [
        '#include "leetcode.h"',
        "using namespace std;",
        '#include "solution.cpp"',
        "int main() {",
        "  hk::Json args = hk::read_args();",
    ]
    for i, p in enumerate(params):
        lines.append(f"  {cpp_type(p)} a{i} = hk::from_json<{cpp_type(p)}>(args.items.at({i}));")
    call = f"Solution().{meta['name']}({', '.join(f'a{i}' for i in range(len(params)))})"
    if meta["returns"] == "void":
        lines += [f"  {call};", f"  hk::write_result(a{meta.get('output_param') or 0});"]
    else:
        lines += [f"  auto r = {call};", "  hk::write_result(r);"]
    return "\n".join(lines + ["}", ""])


JAVA_IMPORTS = (
    "import java.util.*; import java.util.function.*; import java.util.stream.*; import java.math.*; "
)


def java_main_class(code):
    """Class that holds main(), and the file name javac wants."""
    public = re.search(r"\bpublic\s+(?:final\s+|abstract\s+)*class\s+(\w+)", code)
    main = re.search(r"\bstatic\s+(?:public\s+)?void\s+main\s*\(", code)
    owner = None
    if main:
        for m in re.finditer(r"\bclass\s+(\w+)", code[: main.start()]):
            owner = m.group(1)
    return owner or "Solution", (public.group(1) if public else "Solution")


def build(job, folder):
    """Write and compile the program. Returns (command, address-space limit in MB, compile error)."""
    lang, code, function = job["language"], job["code"], job["mode"] == "function"
    meta = job.get("meta")
    if function:
        write(folder, "meta.json", json.dumps(meta))

    if lang == "python":
        write(folder, "solution.py", code)
        check = execute(
            ["python3", "-c", "import sys; compile(open('solution.py', encoding='utf-8').read(), 'solution.py', 'exec')"],
            folder, "", 5, COMPILE_WALL_S,
        )
        if check["code"] != 0:
            # Drop the frame that points at the check above.
            return None, 0, re.sub(r'\A.*?(?=  File "solution.py")', "", check["stderr"], flags=re.S)
        entry = os.path.join(DRIVERS, "driver.py") if function else os.path.join(folder, "solution.py")
        return ["python3", entry, folder], MEMORY_MB, None

    if lang == "javascript":
        write(folder, "solution.js", code)
        check = execute(["node", "--check", "solution.js"], folder, "", 5, COMPILE_WALL_S)
        if check["code"] != 0:
            return None, 0, check["stderr"]
        entry = os.path.join(DRIVERS, "driver.js") if function else os.path.join(folder, "solution.js")
        # Node reserves far more address space than it uses, so cap its heap instead.
        return ["node", f"--max-old-space-size={MEMORY_MB}", "--stack-size=3900", entry, folder], 0, None

    out = fresh_dir("build-", writable=True)
    job["_build"] = out
    if lang == "cpp":
        write(folder, "solution.cpp", code)
        source = "solution.cpp"
        if function:
            write(folder, "main.cpp", cpp_main(meta))
            source = "main.cpp"
        # -I puts the precompiled headers ahead of the system ones.
        cmd = [*CXX, "-I", BUILT, "-o", os.path.join(out, "prog"), source]
        run, address = [os.path.join(out, "prog")], MEMORY_MB
    else:
        # LeetCode imports these for the student. Same line, so line numbers hold.
        main, name = ("Driver", "Solution") if function else java_main_class(code)
        write(folder, f"{name}.java", JAVA_IMPORTS + code if function else code)
        cmd = ["javac", "-J-Xmx384m", "-J-XX:+UseSerialGC", "-J-XX:TieredStopAtLevel=1", "-nowarn", "-g",
               "-cp", BUILT, "-d", out, f"{name}.java"]
        run, address = ["java", *JAVA_FLAGS, "-cp", f"{out}:{BUILT}", main, folder], 0
    result = execute(cmd, folder, "", 30, COMPILE_WALL_S)
    if result["code"] != 0:
        return None, 0, "Compiling took too long" if result["timed_out"] else result["stderr"] or result["stdout"]
    os.chown(out, 0, 0)
    return run, address, None


def run_job(job):
    adopt_orphans()
    lang, function = job["language"], job["mode"] == "function"
    deadline = time.monotonic() + BUDGET_S
    folder = fresh_dir("src-", writable=False)
    os.umask(0o022)
    not_run = {"status": "not_run", "output": "", "stdout": "", "stderr": "", "ms": 0}
    try:
        cmd, address_mb, compile_error = build(job, folder)
        if compile_error is not None:
            return {"compile_error": clip_error(compile_error) or "Compile error", "results": []}
        results = []
        for test in job["tests"]:
            cpu_s = CPU_S[lang]
            # A program that hangs once will hang again; don't pay for it twice.
            if time.monotonic() + cpu_s > deadline or (results and results[-1]["status"] in ("timeout", "not_run")):
                results.append(not_run)
                continue
            work = fresh_dir("run-", writable=True)
            result_file = os.path.join(work, "result")
            try:
                r = execute(
                    cmd, work, json.dumps(test) if function else test,
                    cpu_s, min(cpu_s * WALL_FACTOR, max(1, deadline - time.monotonic())),
                    address_mb,
                    # HackerRank's own driver code writes its answer to OUTPUT_PATH.
                    {"RESULT_PATH": result_file, "OUTPUT_PATH": result_file},
                )
                written = read_capped(result_file, OUTPUT_MAX)
            finally:
                shutil.rmtree(work, ignore_errors=True)
            status = "timeout" if r["timed_out"] else "ok" if r["code"] == 0 else "error"
            stderr = clip_error(r["stderr"])
            if status == "error" and r["code"] < 0:
                name = signal.Signals(-r["code"]).name
                stderr = f"{stderr}\nKilled by {name}".strip()
            results.append({
                "status": status,
                "output": written if function else (written or r["stdout"]),
                "stdout": r["stdout"][:ERROR_MAX] if function or written else "",
                "stderr": stderr,
                "ms": r["ms"],
            })
        return {"compile_error": None, "results": results}
    finally:
        shutil.rmtree(folder, ignore_errors=True)
        if job.get("_build"):
            shutil.rmtree(job["_build"], ignore_errors=True)


def prepare():
    """Image build step: precompiled C++ headers and the Java driver."""
    os.makedirs(os.path.join(BUILT, "bits"), exist_ok=True)
    found = subprocess.run([*CXX, "-E", "-x", "c++", "-"], input="#include <bits/stdc++.h>\n",
                           capture_output=True, text=True, check=True).stdout
    header = re.search(r'"(/[^"]*/bits/stdc\+\+\.h)"', found).group(1)
    shutil.copy(header, os.path.join(BUILT, "bits", "stdc++.h"))
    shutil.copy(os.path.join(DRIVERS, "leetcode.h"), BUILT)
    # g++ uses a precompiled header only for a file's first include, so both kinds
    # of program need their own.
    for name in ("bits/stdc++.h", "leetcode.h"):
        path = os.path.join(BUILT, name)
        subprocess.run([*CXX, "-x", "c++-header", path, "-o", path + ".gch"], check=True)
    java = [os.path.join(DRIVERS, f) for f in ("Driver.java", "ListNode.java", "TreeNode.java")]
    subprocess.run(["javac", "-d", BUILT, *java], check=True)


if __name__ == "__main__":
    if "--prepare" in sys.argv:
        prepare()
    else:
        json.dump(run_job(json.load(sys.stdin)), sys.stdout)
