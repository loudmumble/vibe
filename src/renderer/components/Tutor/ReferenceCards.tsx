/**
 * ReferenceCards — Per-language quick reference panel for the tutor sidebar.
 * Shows syntax basics, common patterns, and stdlib highlights.
 * Context-linked: highlights sections relevant to the current lesson topic.
 */
import React, { useState } from 'react';

interface ReferenceSection {
  title: string;
  items: Array<{ label: string; code: string }>;
}

interface LanguageReference {
  language: string;
  icon: string;
  sections: ReferenceSection[];
}

// ── Reference data ────────────────────────────────────────────────────────────

const REFERENCES: Record<string, LanguageReference> = {
  python: {
    language: 'Python',
    icon: '\uD83D\uDC0D',
    sections: [
      {
        title: 'Basics',
        items: [
          { label: 'Variables', code: 'name = "alice"\nage = 30\npi = 3.14' },
          { label: 'f-strings', code: 'f"Hello {name}, age {age}"' },
          { label: 'List comprehension', code: '[x**2 for x in range(10) if x % 2 == 0]' },
          { label: 'Dict comprehension', code: '{k: v for k, v in pairs}' },
        ],
      },
      {
        title: 'Control Flow',
        items: [
          { label: 'If/elif/else', code: 'if x > 0:\n    print("pos")\nelif x == 0:\n    print("zero")\nelse:\n    print("neg")' },
          { label: 'For loop', code: 'for i, val in enumerate(lst):\n    print(i, val)' },
          { label: 'While', code: 'while condition:\n    process()' },
          { label: 'Try/except', code: 'try:\n    risky()\nexcept ValueError as e:\n    handle(e)' },
        ],
      },
      {
        title: 'Functions & Classes',
        items: [
          { label: 'Function', code: 'def greet(name: str) -> str:\n    return f"Hello {name}"' },
          { label: 'Lambda', code: 'square = lambda x: x ** 2' },
          { label: 'Class', code: 'class Dog:\n    def __init__(self, name):\n        self.name = name' },
          { label: 'Decorator', code: '@functools.cache\ndef fib(n): ...' },
        ],
      },
      {
        title: 'Stdlib Essentials',
        items: [
          { label: 'File I/O', code: 'with open("f.txt") as f:\n    data = f.read()' },
          { label: 'subprocess', code: 'import subprocess\nresult = subprocess.run(["ls"], capture_output=True)' },
          { label: 'struct (binary)', code: 'import struct\nstruct.pack("<I", 0xdeadbeef)' },
          { label: 'socket', code: 'import socket\ns = socket.socket()\ns.connect(("host", 80))' },
        ],
      },
    ],
  },
  go: {
    language: 'Go',
    icon: '\uD83D\uDC39',
    sections: [
      {
        title: 'Basics',
        items: [
          { label: 'Variables', code: 'name := "alice"\nvar age int = 30' },
          { label: 'Slices', code: 's := []int{1, 2, 3}\ns = append(s, 4)' },
          { label: 'Maps', code: 'm := map[string]int{"a": 1}\nv, ok := m["a"]' },
          { label: 'Printf', code: 'fmt.Printf("Name: %s, Age: %d\\n", name, age)' },
        ],
      },
      {
        title: 'Control Flow',
        items: [
          { label: 'If + init', code: 'if err := do(); err != nil {\n    log.Fatal(err)\n}' },
          { label: 'For range', code: 'for i, v := range slice {\n    fmt.Println(i, v)\n}' },
          { label: 'Switch', code: 'switch v := x.(type) {\ncase int:\n    fmt.Println(v)\n}' },
          { label: 'Defer', code: 'defer f.Close()' },
        ],
      },
      {
        title: 'Concurrency',
        items: [
          { label: 'Goroutine', code: 'go func() {\n    process()\n}()' },
          { label: 'Channel', code: 'ch := make(chan int, 1)\nch <- 42\nv := <-ch' },
          { label: 'Select', code: 'select {\ncase v := <-ch1:\n    handle(v)\ncase <-time.After(5*time.Second):\n    timeout()\n}' },
          { label: 'WaitGroup', code: 'var wg sync.WaitGroup\nwg.Add(1)\ngo func() { defer wg.Done(); work() }()\nwg.Wait()' },
        ],
      },
      {
        title: 'Error Handling',
        items: [
          { label: 'Error return', code: 'func parse(s string) (int, error) {\n    return strconv.Atoi(s)\n}' },
          { label: 'Custom error', code: 'type NotFoundError struct{ ID string }\nfunc (e *NotFoundError) Error() string { return "not found: " + e.ID }' },
          { label: 'Wrap', code: 'return fmt.Errorf("parse failed: %w", err)' },
        ],
      },
    ],
  },
  javascript: {
    language: 'JavaScript',
    icon: '\uD83D\uDFE8',
    sections: [
      {
        title: 'Basics',
        items: [
          { label: 'Variables', code: 'const name = "alice";\nlet count = 0;' },
          { label: 'Template literals', code: '`Hello ${name}, count: ${count}`' },
          { label: 'Destructuring', code: 'const { a, b } = obj;\nconst [x, ...rest] = arr;' },
          { label: 'Spread', code: 'const merged = { ...obj1, ...obj2 };' },
        ],
      },
      {
        title: 'Async',
        items: [
          { label: 'Promise', code: 'fetch(url).then(r => r.json()).catch(console.error)' },
          { label: 'async/await', code: 'async function get() {\n  const r = await fetch(url);\n  return r.json();\n}' },
          { label: 'Promise.all', code: 'const [a, b] = await Promise.all([p1, p2]);' },
        ],
      },
      {
        title: 'Patterns',
        items: [
          { label: 'Arrow fn', code: 'const add = (a, b) => a + b;' },
          { label: 'Map/Filter', code: 'arr.filter(x => x > 0).map(x => x * 2)' },
          { label: 'Optional chain', code: 'const val = obj?.nested?.deep ?? "default";' },
          { label: 'Closure', code: 'function counter() {\n  let n = 0;\n  return () => ++n;\n}' },
        ],
      },
    ],
  },
  typescript: {
    language: 'TypeScript',
    icon: '\uD83D\uDD37',
    sections: [
      {
        title: 'Types',
        items: [
          { label: 'Interface', code: 'interface User {\n  name: string;\n  age: number;\n  email?: string;\n}' },
          { label: 'Union/Literal', code: "type Status = 'active' | 'inactive';\ntype ID = string | number;" },
          { label: 'Generic', code: 'function first<T>(arr: T[]): T | undefined {\n  return arr[0];\n}' },
          { label: 'Mapped type', code: 'type Readonly<T> = {\n  readonly [K in keyof T]: T[K];\n};' },
        ],
      },
      {
        title: 'Utility Types',
        items: [
          { label: 'Partial/Required', code: 'Partial<User>  // all optional\nRequired<User> // all required' },
          { label: 'Pick/Omit', code: 'Pick<User, "name" | "age">\nOmit<User, "email">' },
          { label: 'Record', code: 'Record<string, number>' },
          { label: 'Extract/Exclude', code: "Extract<Status, 'active'>  // 'active'" },
        ],
      },
    ],
  },
  rust: {
    language: 'Rust',
    icon: '\uD83E\uDD80',
    sections: [
      {
        title: 'Ownership',
        items: [
          { label: 'Move', code: 'let s1 = String::from("hello");\nlet s2 = s1; // s1 is moved' },
          { label: 'Borrow', code: 'fn len(s: &String) -> usize { s.len() }' },
          { label: 'Mut borrow', code: 'fn push(s: &mut String) { s.push_str("!"); }' },
          { label: 'Lifetime', code: "fn longest<'a>(a: &'a str, b: &'a str) -> &'a str { ... }" },
        ],
      },
      {
        title: 'Patterns',
        items: [
          { label: 'Match', code: 'match value {\n    Some(x) => println!("{x}"),\n    None => println!("empty"),\n}' },
          { label: 'Result', code: 'fn parse(s: &str) -> Result<i32, ParseIntError> {\n    s.parse()\n}' },
          { label: '? operator', code: 'let n = s.parse::<i32>()?;' },
          { label: 'Impl', code: 'impl MyStruct {\n    fn new() -> Self { Self { } }\n}' },
        ],
      },
      {
        title: 'Unsafe / Security',
        items: [
          { label: 'Raw pointer', code: 'let p: *const i32 = &x;\nunsafe { *p }' },
          { label: 'Transmute', code: 'unsafe { std::mem::transmute::<u32, f32>(0x41200000) }' },
          { label: 'FFI', code: 'extern "C" { fn puts(s: *const c_char) -> c_int; }' },
        ],
      },
    ],
  },
  c: {
    language: 'C',
    icon: '\u2699\uFE0F',
    sections: [
      {
        title: 'Memory',
        items: [
          { label: 'malloc/free', code: 'int *p = malloc(n * sizeof(int));\nfree(p);' },
          { label: 'Pointer arithmetic', code: 'char *p = buf;\np += offset; // advance by offset bytes' },
          { label: 'Stack buffer', code: 'char buf[256];\nmemset(buf, 0, sizeof(buf));' },
          { label: 'struct layout', code: 'struct __attribute__((packed)) Hdr {\n    uint8_t type;\n    uint32_t len;\n};' },
        ],
      },
      {
        title: 'Security-Relevant',
        items: [
          { label: 'Buffer overflow', code: '// VULNERABLE:\nchar buf[64];\nstrcpy(buf, user_input);\n// SAFE:\nstrncpy(buf, input, sizeof(buf)-1);' },
          { label: 'Format string', code: '// VULNERABLE: printf(user_input);\n// SAFE: printf("%s", user_input);' },
          { label: 'Integer overflow', code: 'if (a + b < a) { /* overflow */ }' },
        ],
      },
    ],
  },
  cpp: {
    language: 'C++',
    icon: '\u2699\uFE0F',
    sections: [
      {
        title: 'Modern C++',
        items: [
          { label: 'Smart pointers', code: 'auto p = std::make_unique<int>(42);\nauto sp = std::make_shared<Obj>();' },
          { label: 'Range-for', code: 'for (const auto& item : vec) { ... }' },
          { label: 'Lambda', code: 'auto add = [](int a, int b) { return a + b; };' },
          { label: 'Optional', code: 'std::optional<int> find(const std::string& key);' },
        ],
      },
      {
        title: 'STL',
        items: [
          { label: 'vector', code: 'std::vector<int> v = {1, 2, 3};\nv.push_back(4);' },
          { label: 'unordered_map', code: 'std::unordered_map<std::string, int> m;\nm["key"] = 42;' },
          { label: 'algorithm', code: 'std::sort(v.begin(), v.end());\nauto it = std::find(v.begin(), v.end(), 42);' },
        ],
      },
    ],
  },
  sql: {
    language: 'SQL',
    icon: '\uD83D\uDDC3\uFE0F',
    sections: [
      {
        title: 'Queries',
        items: [
          { label: 'SELECT', code: 'SELECT name, age FROM users\nWHERE age > 18\nORDER BY name;' },
          { label: 'JOIN', code: 'SELECT u.name, o.total\nFROM users u\nJOIN orders o ON u.id = o.user_id;' },
          { label: 'GROUP BY', code: 'SELECT dept, COUNT(*) as cnt\nFROM employees\nGROUP BY dept\nHAVING cnt > 5;' },
          { label: 'Subquery', code: 'SELECT * FROM users\nWHERE id IN (\n  SELECT user_id FROM orders\n  WHERE total > 100\n);' },
        ],
      },
      {
        title: 'Security',
        items: [
          { label: 'SQL injection', code: "-- VULNERABLE:\n\"SELECT * FROM users WHERE name='\" + input + \"'\"\n-- SAFE: use parameterized queries\ndb.query(\"SELECT * FROM users WHERE name=$1\", [input])" },
          { label: 'Permissions', code: 'GRANT SELECT ON users TO readonly_role;\nREVOKE DELETE ON users FROM app_role;' },
        ],
      },
    ],
  },
  bash: {
    language: 'Bash',
    icon: '\uD83D\uDCBB',
    sections: [
      {
        title: 'Basics',
        items: [
          { label: 'Variables', code: 'NAME="alice"\necho "Hello $NAME"' },
          { label: 'Conditionals', code: 'if [[ "$x" -gt 0 ]]; then\n    echo "positive"\nfi' },
          { label: 'Loops', code: 'for f in *.txt; do\n    echo "$f"\ndone' },
          { label: 'Functions', code: 'greet() {\n    echo "Hello $1"\n}\ngreet "world"' },
        ],
      },
      {
        title: 'Pipelines & Security',
        items: [
          { label: 'Pipes', code: 'cat access.log | grep 404 | sort | uniq -c | sort -rn | head' },
          { label: 'Command sub', code: 'RESULT=$(curl -s http://example.com)' },
          { label: 'Quoting (security)', code: '# VULNERABLE: eval "$user_input"\n# SAFE: use arrays\ncmd=("ls" "-la" "$dir")\n"${cmd[@]}"' },
          { label: 'Here document', code: 'cat <<EOF\nHello $NAME\nEOF' },
        ],
      },
    ],
  },
  assembly: {
    language: 'Assembly',
    icon: '\uD83D\uDD27',
    sections: [
      {
        title: 'x86-64 Basics',
        items: [
          { label: 'Registers', code: 'rax rbx rcx rdx  (64-bit)\neax ebx ecx edx  (32-bit)\nal  bl  cl  dl   (8-bit)' },
          { label: 'Move/Add', code: 'mov rax, 42\nadd rax, rbx\nsub rcx, 1' },
          { label: 'Stack', code: 'push rbp\nmov rbp, rsp\nsub rsp, 32\n; ... locals ...\nleave\nret' },
          { label: 'Syscall', code: 'mov rax, 1    ; write\nmov rdi, 1    ; stdout\nmov rsi, msg\nmov rdx, len\nsyscall' },
        ],
      },
      {
        title: 'Security / Shellcode',
        items: [
          { label: 'NOP sled', code: '\\x90\\x90\\x90\\x90  ; NOP NOP NOP NOP' },
          { label: 'Calling convention', code: 'rdi, rsi, rdx, rcx, r8, r9  ; args\nrax                          ; return' },
          { label: 'Null-free trick', code: 'xor rax, rax   ; zero without null bytes\npush rax        ; null terminator' },
        ],
      },
    ],
  },
};

// ── Component ─────────────────────────────────────────────────────────────────

interface ReferenceCardsProps {
  language: string;
  /** Current lesson title for context highlighting */
  lessonTitle?: string;
}

export const ReferenceCards: React.FC<ReferenceCardsProps> = ({ language, lessonTitle }) => {
  const [expandedSection, setExpandedSection] = useState<string | null>(null);
  const lang = language.toLowerCase();
  const ref = REFERENCES[lang];

  if (!ref) return null;

  // Context linking: highlight sections that match lesson keywords
  const titleLower = (lessonTitle ?? '').toLowerCase();
  const isRelevant = (sectionTitle: string): boolean => {
    const keywords: Record<string, string[]> = {
      'Basics': ['variable', 'type', 'string', 'number', 'int', 'float', 'print', 'format'],
      'Control Flow': ['if', 'else', 'loop', 'for', 'while', 'switch', 'match', 'condition'],
      'Functions & Classes': ['function', 'class', 'method', 'def', 'lambda', 'decorator', 'closure'],
      'Async': ['async', 'await', 'promise', 'concurrent', 'parallel'],
      'Concurrency': ['goroutine', 'channel', 'concurrent', 'parallel', 'thread', 'mutex'],
      'Ownership': ['ownership', 'borrow', 'lifetime', 'move', 'reference'],
      'Memory': ['memory', 'pointer', 'malloc', 'buffer', 'stack', 'heap', 'allocation'],
      'Security': ['security', 'injection', 'overflow', 'exploit', 'vulnerable', 'shellcode'],
      'Security-Relevant': ['security', 'injection', 'overflow', 'exploit', 'vulnerable'],
      'Types': ['type', 'interface', 'generic', 'union', 'enum'],
      'Patterns': ['pattern', 'match', 'result', 'error', 'optional', 'closure', 'arrow'],
      'Queries': ['select', 'query', 'join', 'table', 'where', 'group'],
      'Pipelines & Security': ['pipe', 'grep', 'command', 'redirect', 'bash'],
      'Error Handling': ['error', 'panic', 'recover', 'exception', 'try', 'catch'],
      'Stdlib Essentials': ['file', 'socket', 'http', 'subprocess', 'io', 'os'],
      'STL': ['vector', 'map', 'sort', 'algorithm', 'container'],
      'Modern C++': ['smart pointer', 'auto', 'lambda', 'optional', 'move'],
      'Utility Types': ['partial', 'record', 'pick', 'omit', 'utility'],
      'Unsafe / Security': ['unsafe', 'raw', 'ffi', 'transmute'],
      'x86-64 Basics': ['register', 'mov', 'stack', 'syscall', 'instruction'],
      'Security / Shellcode': ['shellcode', 'nop', 'exploit', 'null', 'payload'],
    };
    const sectionKeywords = keywords[sectionTitle] ?? [];
    return sectionKeywords.some((kw) => titleLower.includes(kw));
  };

  return (
    <div className="border-t border-surface0 mt-2 pt-2">
      <p className="text-[10px] text-overlay0 uppercase tracking-widest mb-1.5 px-3 font-medium flex items-center gap-1.5">
        <span>{ref.icon}</span> {ref.language} Reference
      </p>
      <div className="space-y-0.5 px-1">
        {ref.sections.map((section) => {
          const relevant = isRelevant(section.title);
          const isExpanded = expandedSection === section.title;
          return (
            <div key={section.title}>
              <button
                onClick={() => setExpandedSection(isExpanded ? null : section.title)}
                className={`w-full text-left px-2 py-1 rounded text-xs transition-colors flex items-center gap-1.5 cursor-pointer
                  ${relevant
                    ? 'text-mauve font-medium bg-mauve/5'
                    : 'text-subtext0 hover:text-text hover:bg-surface0/50'
                  }`}
              >
                <span className="text-[10px]">{isExpanded ? '▾' : '▸'}</span>
                <span>{section.title}</span>
                {relevant && <span className="w-1 h-1 bg-mauve rounded-full ml-auto" />}
              </button>
              {isExpanded && (
                <div className="ml-4 mt-1 mb-2 space-y-1.5">
                  {section.items.map((item) => (
                    <div key={item.label}>
                      <p className="text-[10px] text-overlay0 font-medium">{item.label}</p>
                      <pre className="text-[10px] text-green font-mono bg-crust rounded px-2 py-1 mt-0.5 whitespace-pre-wrap leading-relaxed overflow-x-auto">
                        {item.code}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
