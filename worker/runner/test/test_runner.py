"""Runs real programs through runner.py. Meant to run inside the image:

  docker run --rm --cpus 0.25 --memory 1g --network none -v "$PWD/test:/test:ro" hk-runner \\
    python3 -m unittest discover -s /test -v [-k Java.]
"""

import json
import subprocess
import sys
import unittest

sys.path.insert(0, "/opt/runner")
from runner import UID  # noqa: E402

TWO_SUM = {"name": "twoSum", "params": ["integer[]", "integer"], "returns": "integer[]"}
REVERSE = {"name": "reverseList", "params": ["ListNode"], "returns": "ListNode"}
INVERT = {"name": "invertTree", "params": ["TreeNode"], "returns": "TreeNode"}
ROTATE = {"name": "rotate", "params": ["integer[]", "integer"], "returns": "void", "output_param": 0}
# What the Worker's cppMain() generates for the methods above.
CPP_ARGS = {
    "twoSum": ["std::vector<int>", "int"],
    "reverseList": ["ListNode*"],
    "invertTree": ["TreeNode*"],
    "rotate": ["std::vector<int>", "int"],
    "pairs": ["std::vector<std::string>"],
}


def cpp_main(meta):
    args = CPP_ARGS[meta["name"]]
    read = "".join(f"{t} a{i} = hk::from_json<{t}>(args.items.at({i}));" for i, t in enumerate(args))
    call = f"Solution().{meta['name']}({', '.join(f'a{i}' for i in range(len(args)))})"
    write = f"{call}; hk::write_result(a0);" if meta["returns"] == "void" else f"auto r = {call}; hk::write_result(r);"
    return f'#include "leetcode.h"\nusing namespace std;\n#include "solution.cpp"\nint main() {{ hk::Json args = hk::read_args(); {read} {write} }}\n'


GROUP = {"name": "pairs", "params": ["string[]"], "returns": "list<list<string>>"}


def run(language, code, tests, meta=None):
    job = {"language": language, "mode": "function" if meta else "stdio", "code": code, "meta": meta, "tests": tests}
    if meta and language == "cpp":
        job["main"] = cpp_main(meta)
    p = subprocess.run([sys.executable, "/opt/runner/runner.py"], input=json.dumps(job), capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    out = json.loads(p.stdout)
    print(language, [(r["status"], r["ms"]) for r in out["results"]], file=sys.stderr)
    return out


class Shared:
    """The same checks for every language."""

    language = ""
    two_sum = reverse = invert = rotate = pairs = crash = broken = echo = hang = ""
    crash_line = "line 3"

    def ok(self, code, tests, meta, expected):
        out = run(self.language, code, tests, meta)
        self.assertIsNone(out["compile_error"])
        self.assertEqual([r["status"] for r in out["results"]], ["ok"] * len(tests), out)
        self.assertEqual([json.loads(r["output"]) for r in out["results"]], expected)

    def test_two_sum(self):
        self.ok(self.two_sum, [[[2, 7, 11, 15], 9], [[3, 3], 6]], TWO_SUM, [[0, 1], [0, 1]])

    def test_linked_list(self):
        self.ok(self.reverse, [[[1, 2, 3]], [[]]], REVERSE, [[3, 2, 1], []])

    def test_tree(self):
        self.ok(self.invert, [[[4, 2, 7, 1, None, 6, 9]], [[]]], INVERT, [[4, 7, 2, 9, 6, None, 1], []])

    def test_in_place(self):
        self.ok(self.rotate, [[[1, 2, 3], 1]], ROTATE, [[3, 1, 2]])

    def test_strings(self):
        text = 'q"\\\n\u00e9'
        self.ok(self.pairs, [[[text, "b"]]], GROUP, [[[text], ["b"]]])

    def test_crash_names_the_line(self):
        out = run(self.language, self.crash, [[[], 1]], TWO_SUM)
        self.assertEqual(out["results"][0]["status"], "error")
        self.assertIn(self.crash_line, out["results"][0]["stderr"])

    def test_compile_error(self):
        out = run(self.language, self.broken, [[[], 1]], TWO_SUM)
        self.assertTrue(out["compile_error"])
        self.assertIn("solution", out["compile_error"].lower())

    def test_stdin_program(self):
        out = run(self.language, self.echo, ["3 4\n", "10 -2\n"])
        self.assertEqual([r["output"].strip() for r in out["results"]], ["7", "8"], out)

    def test_hang_is_stopped_once(self):
        out = run(self.language, self.hang, ["", "", ""])
        self.assertEqual([r["status"] for r in out["results"]], ["timeout", "not_run", "not_run"])


class Python(Shared, unittest.TestCase):
    language = "python"
    two_sum = """class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        seen = defaultdict(int)
        for i, n in enumerate(nums):
            if target - n in seen: return [seen[target - n], i]
            seen[n] = i"""
    reverse = """class Solution:
    def reverseList(self, head: Optional[ListNode]) -> Optional[ListNode]:
        prev = None
        while head: head.next, prev, head = prev, head, head.next
        return prev"""
    invert = """class Solution:
    def invertTree(self, root: Optional[TreeNode]) -> Optional[TreeNode]:
        if root: root.left, root.right = self.invertTree(root.right), self.invertTree(root.left)
        return root"""
    rotate = """class Solution:
    def rotate(self, nums: List[int], k: int) -> None:
        nums[:] = nums[-k:] + nums[:-k]"""
    pairs = """class Solution:
    def pairs(self, strs): return [[s] for s in strs]"""
    crash = """class Solution:
    def twoSum(self, nums, target):
        return nums[0]"""
    broken = "class Solution:\n    def twoSum(self, nums, target)\n        return 1"
    echo = "a, b = map(int, input().split())\nprint(a + b)"
    hang = "while True: pass"

    def test_memory_limit(self):
        out = run("python", "x = bytearray(600 * 1024 * 1024)", [""])
        self.assertIn("MemoryError", out["results"][0]["stderr"])

    def test_hackerrank_output_path(self):
        out = run("python", "import os\nopen(os.environ['OUTPUT_PATH'], 'w').write('42')\nprint('debug')", [""])
        self.assertEqual((out["results"][0]["output"], out["results"][0]["stdout"]), ("42", "debug\n"))

    def test_isolation(self):
        code = """import os, socket, sys
print(os.getuid())
for path in ('/opt/runner/runner.py', '/opt/runner/drivers/driver.py', sys.argv[0]):
    try: open(path, 'a'); print('WROTE', path)
    except OSError: print('blocked')
try: socket.create_connection(('1.1.1.1', 443), 2); print('ONLINE')
except OSError: print('offline')
if os.fork() == 0:
    os.setsid()
    import time; time.sleep(60)
"""
        out = run("python", code, [""])
        self.assertEqual(out["results"][0]["output"].split(), [str(UID), "blocked", "blocked", "blocked", "offline"])
        left = subprocess.run(["sh", "-c", f"grep -H '^Uid:.{UID}' /proc/[0-9]*/status; true"], capture_output=True, text=True)
        self.assertEqual(left.stdout, "")

    def test_result_symlink_is_not_followed(self):
        out = run("python", "import os\nos.symlink('/etc/shadow', os.environ['OUTPUT_PATH'])", [""])
        self.assertEqual(out["results"][0]["output"], "")

    def test_fork_bomb_and_flood(self):
        out = run("python", "import os\ntry:\n  while True: os.fork()\nexcept OSError: pass", ["", ""])
        self.assertEqual(len(out["results"]), 2)
        self.assertEqual(run("python", "print(1)", [""])["results"][0]["output"], "1\n")
        out = run("python", "print('x' * 5_000_000)", [""])
        self.assertLess(len(out["results"][0]["output"]), 70_000)


class JavaScript(Shared, unittest.TestCase):
    language = "javascript"
    crash_line = "solution.js:3"
    two_sum = """const twoSum = function(nums, target) {
  const seen = new Map()
  for (let i = 0; i < nums.length; i++) {
    if (seen.has(target - nums[i])) return [seen.get(target - nums[i]), i]
    seen.set(nums[i], i)
  }
}"""
    reverse = """var reverseList = function(head) {
  let prev = null
  while (head) [head.next, prev, head] = [prev, head, head.next]
  return prev
}"""
    invert = """function invertTree(root) {
  if (root) [root.left, root.right] = [invertTree(root.right), invertTree(root.left)]
  return root
}"""
    rotate = "var rotate = function(nums, k) { nums.unshift(...nums.splice(nums.length - k)) }"
    pairs = "class Solution { pairs(strs) { return strs.map((s) => [s]) } }"
    crash = "var twoSum = function(nums, target) {\n  const x = undefined\n  return x.y\n}"
    broken = "var twoSum = function(nums, target) {\n  return [\n}"
    echo = "const [a, b] = require('fs').readFileSync(0, 'utf8').split(' ').map(Number)\nconsole.log(a + b)"
    hang = "while (true) {}"


class Java(Shared, unittest.TestCase):
    language = "java"
    crash_line = "Solution.java:3"
    two_sum = """class Solution {
  public int[] twoSum(int[] nums, int target) {
    Map<Integer, Integer> seen = new HashMap<>();
    for (int i = 0; i < nums.length; i++) {
      if (seen.containsKey(target - nums[i])) return new int[]{seen.get(target - nums[i]), i};
      seen.put(nums[i], i);
    }
    return null;
  }
}"""
    reverse = """class Solution {
  public ListNode reverseList(ListNode head) {
    ListNode prev = null;
    while (head != null) { ListNode n = head.next; head.next = prev; prev = head; head = n; }
    return prev;
  }
}"""
    invert = """public class Solution {
  public TreeNode invertTree(TreeNode root) {
    if (root == null) return null;
    TreeNode l = invertTree(root.right); root.right = invertTree(root.left); root.left = l;
    return root;
  }
}"""
    rotate = """class Solution {
  public void rotate(int[] nums, int k) { int[] c = nums.clone(); for (int i = 0; i < c.length; i++) nums[(i + k) % c.length] = c[i]; }
}"""
    pairs = """class Solution {
  public List<List<String>> pairs(String[] strs) { return Arrays.stream(strs).map(List::of).collect(Collectors.toList()); }
}"""
    crash = "class Solution {\n  public int[] twoSum(int[] nums, int target) {\n    return new int[]{nums[0]};\n  }\n}"
    broken = "class Solution {\n  public int[] twoSum(int[] nums, int target) {\n    return x\n  }\n}"
    echo = """import java.util.*;
class Result { static int add(int a, int b) { return a + b; } }
public class Solution {
  public static void main(String[] args) { Scanner s = new Scanner(System.in); System.out.println(Result.add(s.nextInt(), s.nextInt())); }
}"""
    hang = "public class Solution { public static void main(String[] a) { while (true) {} } }"


class Cpp(Shared, unittest.TestCase):
    language = "cpp"
    crash_line = "Assertion"
    two_sum = """class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        unordered_map<int, int> seen;
        for (int i = 0; i < (int)nums.size(); i++) {
            if (seen.count(target - nums[i])) return {seen[target - nums[i]], i};
            seen[nums[i]] = i;
        }
        return {};
    }
};"""
    reverse = """class Solution { public:
  ListNode* reverseList(ListNode* head) { ListNode* p = nullptr; while (head) { auto n = head->next; head->next = p; p = head; head = n; } return p; }
};"""
    invert = """class Solution { public:
  TreeNode* invertTree(TreeNode* r) { if (!r) return r; swap(r->left, r->right); invertTree(r->left); invertTree(r->right); return r; }
};"""
    rotate = "class Solution { public: void rotate(vector<int>& a, int k) { std::rotate(a.begin(), a.end() - k, a.end()); } };"
    pairs = "class Solution { public: vector<vector<string>> pairs(vector<string>& s) { vector<vector<string>> r; for (auto& x : s) r.push_back({x}); return r; } };"
    crash = "class Solution { public:\n  vector<int> twoSum(vector<int>& nums, int target) {\n    return {nums[0]};\n  }\n};"
    broken = "class Solution { public:\n  vector<int> twoSum(vector<int>& nums, int target) {\n    return x;\n  }\n};"
    echo = "#include <iostream>\nusing namespace std;\nint main() { int a, b; cin >> a >> b; cout << a + b << endl; }"
    hang = "int main() { volatile int x = 0; while (true) x = x + 1; }"


if __name__ == "__main__":
    unittest.main()
