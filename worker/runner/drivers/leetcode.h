// LeetCode's node types plus the JSON in and out used by the generated main().
#pragma once
#include <bits/stdc++.h>

struct ListNode {
  int val;
  ListNode *next;
  ListNode() : val(0), next(nullptr) {}
  ListNode(int x) : val(x), next(nullptr) {}
  ListNode(int x, ListNode *n) : val(x), next(n) {}
};

struct TreeNode {
  int val;
  TreeNode *left;
  TreeNode *right;
  TreeNode() : val(0), left(nullptr), right(nullptr) {}
  TreeNode(int x) : val(x), left(nullptr), right(nullptr) {}
  TreeNode(int x, TreeNode *l, TreeNode *r) : val(x), left(l), right(r) {}
};

namespace hk {

struct Json {
  enum Kind { Null, Atom, String, Array } kind = Null;
  std::string text;
  std::vector<Json> items;
};

class Parser {
  const std::string &s;
  size_t i = 0;
  char peek() {
    while (isspace(static_cast<unsigned char>(s.at(i)))) i++;
    return s.at(i);
  }
  static void utf8(std::string &out, unsigned c) {
    if (c < 0x80) out += char(c);
    else if (c < 0x800) out += {char(0xC0 | c >> 6), char(0x80 | (c & 63))};
    else out += {char(0xE0 | c >> 12), char(0x80 | (c >> 6 & 63)), char(0x80 | (c & 63))};
  }

 public:
  explicit Parser(const std::string &text) : s(text) {}
  Json value() {
    Json v;
    char c = peek();
    if (c == '[') {
      v.kind = Json::Array;
      i++;
      if (peek() == ']') { i++; return v; }
      while (true) {
        v.items.push_back(value());
        peek();
        if (s[i++] == ']') return v;
      }
    }
    if (c == '"') {
      v.kind = Json::String;
      for (i++; s.at(i) != '"'; i++) {
        if (s[i] != '\\') { v.text += s[i]; continue; }
        char e = s.at(++i);
        if (e == 'u') { utf8(v.text, std::stoul(s.substr(i + 1, 4), nullptr, 16)); i += 4; }
        else v.text += e == 'n' ? '\n' : e == 't' ? '\t' : e == 'r' ? '\r' : e == 'b' ? '\b' : e == 'f' ? '\f' : e;
      }
      i++;
      return v;
    }
    while (i < s.size() && (isalnum(static_cast<unsigned char>(s[i])) || strchr("+-.", s[i]))) v.text += s[i++];
    v.kind = v.text == "null" ? Json::Null : Json::Atom;
    return v;
  }
};

inline Json read_args() {
  std::string in((std::istreambuf_iterator<char>(std::cin)), std::istreambuf_iterator<char>());
  return Parser(in).value();
}

template <class T> struct is_vector : std::false_type {};
template <class T> struct is_vector<std::vector<T>> : std::true_type {};

template <class T> T from_json(const Json &j) {
  if constexpr (is_vector<T>::value) {
    T out;
    for (auto &x : j.items) out.push_back(from_json<typename T::value_type>(x));
    return out;
  } else if constexpr (std::is_same_v<T, std::string>) {
    return j.text;
  } else if constexpr (std::is_same_v<T, bool>) {
    return j.text == "true";
  } else if constexpr (std::is_same_v<T, char>) {
    return j.text.empty() ? '\0' : j.text[0];
  } else if constexpr (std::is_same_v<T, double>) {
    return std::stod(j.text);
  } else if constexpr (std::is_same_v<T, ListNode *>) {
    ListNode dummy, *tail = &dummy;
    for (auto &x : j.items) tail = tail->next = new ListNode(std::stoi(x.text));
    return dummy.next;
  } else if constexpr (std::is_same_v<T, TreeNode *>) {
    if (j.items.empty()) return nullptr;
    auto *root = new TreeNode(std::stoi(j.items[0].text));
    std::queue<TreeNode *> q;
    q.push(root);
    size_t i = 1;
    auto next = [&](TreeNode *&slot) {
      if (i < j.items.size() && j.items[i].kind != Json::Null) q.push(slot = new TreeNode(std::stoi(j.items[i].text)));
      i++;
    };
    while (!q.empty() && i < j.items.size()) {
      auto *n = q.front();
      q.pop();
      next(n->left);
      next(n->right);
    }
    return root;
  } else {
    return static_cast<T>(std::stoll(j.text));
  }
}

inline void quote(std::ostream &o, const std::string &s) {
  o << '"';
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') o << '\\' << c;
    else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o << b; }
    else o << c;
  }
  o << '"';
}

constexpr size_t MAX_NODES = 100000;

template <class T> void to_json(std::ostream &o, const T &v) {
  if constexpr (is_vector<T>::value) {
    o << '[';
    for (size_t i = 0; i < v.size(); i++) {
      if (i) o << ',';
      // The cast unwraps vector<bool>'s proxy.
      to_json(o, static_cast<typename T::value_type>(v[i]));
    }
    o << ']';
  } else if constexpr (std::is_same_v<T, std::string>) {
    quote(o, v);
  } else if constexpr (std::is_same_v<T, char>) {
    quote(o, std::string(1, v));
  } else if constexpr (std::is_same_v<T, bool>) {
    o << (v ? "true" : "false");
  } else if constexpr (std::is_same_v<T, double>) {
    if (std::isfinite(v)) o << std::setprecision(15) << v;
    else quote(o, std::to_string(v));
  } else if constexpr (std::is_same_v<T, ListNode *>) {
    std::vector<int> vals;
    for (auto *n = v; n; n = n->next) {
      vals.push_back(n->val);
      if (vals.size() > MAX_NODES) throw std::runtime_error("The returned linked list has a cycle");
    }
    to_json(o, vals);
  } else if constexpr (std::is_same_v<T, TreeNode *>) {
    std::vector<std::string> vals;
    std::queue<TreeNode *> q;
    q.push(v);
    while (!q.empty()) {
      auto *n = q.front();
      q.pop();
      vals.push_back(n ? std::to_string(n->val) : "null");
      if (vals.size() > MAX_NODES) throw std::runtime_error("The returned tree has a cycle");
      if (n) { q.push(n->left); q.push(n->right); }
    }
    while (!vals.empty() && vals.back() == "null") vals.pop_back();
    o << '[';
    for (size_t i = 0; i < vals.size(); i++) o << (i ? "," : "") << vals[i];
    o << ']';
  } else {
    o << v;
  }
}

template <class T> void write_result(const T &v) {
  // The sandbox names a file; OnlineCompiler.io returns what is left in OUTPUT_DIR.
  const char *named = getenv("RESULT_PATH");
  std::ofstream o(named ? std::string(named) : std::string(getenv("OUTPUT_DIR")) + "/answer.txt");
  to_json(o, v);
}

}  // namespace hk
