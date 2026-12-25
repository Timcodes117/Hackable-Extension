import java.lang.reflect.Array;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Deque;
import java.util.LinkedList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Calls a LeetCode Solution method with JSON arguments from stdin, by reflection. */
public class Driver {
    private static final int MAX_NODES = 100_000;

    public static void main(String[] argv) throws Exception {
        String meta = Files.readString(Path.of(argv.length > 0 ? argv[0] : ".", "meta.json"));
        Matcher nameField = Pattern.compile("\"name\":\\s*\"(\\w+)\"").matcher(meta);
        nameField.find();
        String name = nameField.group(1);
        Matcher outField = Pattern.compile("\"output_param\":\\s*(\\d+)").matcher(meta);
        int outputParam = outField.find() ? Integer.parseInt(outField.group(1)) : 0;

        String input = new String(System.in.readAllBytes(), StandardCharsets.UTF_8);
        List<?> raw = (List<?>) new Json(input).value();
        Class<?> solution = Class.forName("Solution");
        Method method = null;
        for (Method m : solution.getDeclaredMethods()) {
            if (m.getName().equals(name) && m.getParameterCount() == raw.size()) method = m;
        }
        if (method == null) {
            System.err.println("No method " + name + " with " + raw.size() + " parameters in class Solution");
            System.exit(1);
        }
        method.setAccessible(true);
        Type[] types = method.getGenericParameterTypes();
        Object[] args = new Object[types.length];
        for (int i = 0; i < args.length; i++) args[i] = decode(raw.get(i), types[i]);
        try {
            var ctor = solution.getDeclaredConstructor();
            ctor.setAccessible(true);
            Object result = method.invoke(ctor.newInstance(), args);
            boolean isVoid = method.getReturnType() == void.class;
            StringBuilder out = new StringBuilder();
            encode(isVoid ? args[outputParam] : result, isVoid ? types[outputParam] : method.getGenericReturnType(), out);
            System.out.flush();
            // The sandbox names a file; OnlineCompiler.io returns what is left in OUTPUT_DIR.
            String named = System.getenv("RESULT_PATH");
            Files.writeString(named != null ? Path.of(named) : Path.of(System.getenv("OUTPUT_DIR"), "answer.txt"), out);
        } catch (InvocationTargetException e) {
            // Only the message and the student's own frames.
            Throwable cause = e.getCause();
            System.err.println(cause);
            int shown = 0;
            for (StackTraceElement f : cause.getStackTrace()) {
                if ("Solution.java".equals(f.getFileName()) && shown++ < 6) System.err.println("\tat " + f);
            }
            System.exit(1);
        }
        System.exit(0);
    }

    private static Object decode(Object v, Type type) {
        if (type instanceof ParameterizedType p) {
            if (v == null) return null;
            List<Object> out = new ArrayList<>();
            for (Object x : (List<?>) v) out.add(decode(x, p.getActualTypeArguments()[0]));
            return out;
        }
        Class<?> c = (Class<?>) type;
        if (c == ListNode.class) {
            ListNode dummy = new ListNode(), tail = dummy;
            if (v != null) for (Object x : (List<?>) v) tail = tail.next = new ListNode(((Number) x).intValue());
            return dummy.next;
        }
        if (c == TreeNode.class) return tree((List<?>) v);
        if (v == null) return null;
        if (c.isArray()) {
            List<?> list = (List<?>) v;
            Object out = Array.newInstance(c.getComponentType(), list.size());
            for (int i = 0; i < list.size(); i++) Array.set(out, i, decode(list.get(i), c.getComponentType()));
            return out;
        }
        if (c == int.class || c == Integer.class) return ((Number) v).intValue();
        if (c == long.class || c == Long.class) return ((Number) v).longValue();
        if (c == double.class || c == Double.class) return ((Number) v).doubleValue();
        if (c == char.class || c == Character.class) return ((String) v).charAt(0);
        return v;
    }

    private static TreeNode tree(List<?> v) {
        if (v == null || v.isEmpty()) return null;
        TreeNode root = new TreeNode(((Number) v.get(0)).intValue());
        Deque<TreeNode> queue = new ArrayDeque<>(List.of(root));
        for (int i = 1; i < v.size() && !queue.isEmpty(); i += 2) {
            TreeNode node = queue.poll();
            if (v.get(i) != null) queue.add(node.left = new TreeNode(((Number) v.get(i)).intValue()));
            if (i + 1 < v.size() && v.get(i + 1) != null) {
                queue.add(node.right = new TreeNode(((Number) v.get(i + 1)).intValue()));
            }
        }
        return root;
    }

    private static void encode(Object v, Type type, StringBuilder out) {
        if (v == null) {
            // LeetCode writes an empty list or tree as [].
            out.append(type == ListNode.class || type == TreeNode.class ? "[]" : "null");
        } else if (v instanceof ListNode head) {
            List<Object> vals = new ArrayList<>();
            for (ListNode n = head; n != null; n = n.next) {
                vals.add(n.val);
                if (vals.size() > MAX_NODES) throw new IllegalStateException("The returned linked list has a cycle");
            }
            encode(vals, null, out);
        } else if (v instanceof TreeNode root) {
            List<Object> vals = new ArrayList<>();
            LinkedList<TreeNode> queue = new LinkedList<>(List.of(root));
            while (!queue.isEmpty()) {
                TreeNode n = queue.poll();
                vals.add(n == null ? null : n.val);
                if (vals.size() > MAX_NODES) throw new IllegalStateException("The returned tree has a cycle");
                if (n != null) {
                    queue.add(n.left);
                    queue.add(n.right);
                }
            }
            while (vals.get(vals.size() - 1) == null) vals.remove(vals.size() - 1);
            encode(vals, null, out);
        } else if (v.getClass().isArray()) {
            out.append('[');
            for (int i = 0; i < Array.getLength(v); i++) {
                if (i > 0) out.append(',');
                encode(Array.get(v, i), v.getClass().getComponentType(), out);
            }
            out.append(']');
        } else if (v instanceof Collection<?> c) {
            out.append('[');
            boolean first = true;
            for (Object x : c) {
                if (!first) out.append(',');
                first = false;
                encode(x, type instanceof ParameterizedType p ? p.getActualTypeArguments()[0] : null, out);
            }
            out.append(']');
        } else if (v instanceof String || v instanceof Character) {
            quote(v.toString(), out);
        } else if (v instanceof Double d && (d.isNaN() || d.isInfinite())) {
            quote(v.toString(), out);
        } else {
            out.append(v);
        }
    }

    private static void quote(String s, StringBuilder out) {
        out.append('"');
        for (char ch : s.toCharArray()) {
            if (ch == '"' || ch == '\\') out.append('\\').append(ch);
            else if (ch < 0x20) out.append(String.format("\\u%04x", (int) ch));
            else out.append(ch);
        }
        out.append('"');
    }

    /** Just enough JSON for test arguments. */
    private static final class Json {
        private final String s;
        private int i = 0;

        Json(String s) { this.s = s; }

        private char peek() {
            while (Character.isWhitespace(s.charAt(i))) i++;
            return s.charAt(i);
        }

        Object value() {
            char c = peek();
            if (c == '[') {
                List<Object> out = new ArrayList<>();
                i++;
                if (peek() == ']') { i++; return out; }
                while (true) {
                    out.add(value());
                    char sep = peek();
                    i++;
                    if (sep == ']') return out;
                }
            }
            if (c == '"') return string();
            if (s.startsWith("true", i)) { i += 4; return true; }
            if (s.startsWith("false", i)) { i += 5; return false; }
            if (s.startsWith("null", i)) { i += 4; return null; }
            int from = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            String n = s.substring(from, i);
            if (n.matches("-?\\d+")) return Long.parseLong(n);
            return Double.parseDouble(n);
        }

        private String string() {
            StringBuilder out = new StringBuilder();
            i++;
            while (s.charAt(i) != '"') {
                char c = s.charAt(i++);
                if (c != '\\') { out.append(c); continue; }
                char e = s.charAt(i++);
                switch (e) {
                    case 'n' -> out.append('\n');
                    case 't' -> out.append('\t');
                    case 'r' -> out.append('\r');
                    case 'b' -> out.append('\b');
                    case 'f' -> out.append('\f');
                    case 'u' -> { out.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
                    default -> out.append(e);
                }
            }
            i++;
            return out.toString();
        }
    }
}
