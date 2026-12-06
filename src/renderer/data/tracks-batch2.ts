import type { Track } from './courseData';

// ─── C Track ────────────────────────────────────────────────────────────────

export const C_TRACK: Track = {
  id: "c",
  language: "C",
  icon: "\u2699\ufe0f",
  color: "#A8B9CC",
  description: "C for systems programming, exploit development, and low-level security.",
  vibeContext: "Understanding C is essential for binary exploitation, reverse engineering, and vulnerability research in Vibe.",
  modules: [
    // ── Module 1: C Fundamentals ──────────────────────────────────────────
    {
      id: "c-m1",
      title: "C Fundamentals",
      description: "Variables, types, I/O, control flow, and functions — the foundation of every C program.",
      lessons: [
        {
          id: "c-m1-l1",
          title: "Variables & Types",
          theory: "C is a statically typed language — every variable must have a declared type before use. The fundamental types are `int` (typically 4 bytes), `char` (1 byte), `float` (4 bytes), and `double` (8 bytes). Understanding exact sizes matters in security work because buffer overflows depend on knowing how much memory a variable occupies. The `sizeof` operator tells you the exact byte count for any type on your platform. Type mismatches and implicit conversions are a common source of vulnerabilities in real-world C code.",
          codeExample: `#include <stdio.h>

int main(void) {
    int count = 42;
    char letter = 'A';
    float pi = 3.14f;
    double precise = 3.141592653589793;

    printf("int: %d (%zu bytes)\\n", count, sizeof(int));
    printf("char: %c (%zu bytes)\\n", letter, sizeof(char));
    printf("float: %.2f (%zu bytes)\\n", pi, sizeof(float));
    printf("double: %.15f (%zu bytes)\\n", precise, sizeof(double));
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What is the typical size of an `int` on a 64-bit system?",
            options: ["2 bytes", "4 bytes", "8 bytes", "It depends on the compiler, but usually 4 bytes"],
            correct: 3,
            explanation: "While the C standard only guarantees int is at least 16 bits, on virtually all modern 64-bit compilers int is 4 bytes (32 bits). The standard does not mandate a specific size, so 'it depends but usually 4' is the most accurate answer.",
          },
          challenge: {
            description: "Read an integer and a float from stdin (on the same line, space-separated). Print the integer, then the float rounded to 2 decimal places, each on its own line.",
            starterCode: `#include <stdio.h>

int main(void) {
    int n;
    float f;
    // TODO: read n and f from stdin
    // TODO: print n on one line, then f rounded to 2 decimal places on the next
    return 0;
}`,
            language: "c",
            hints: [
              "Use scanf(\"%d %f\", &n, &f) to read both values",
              "Use printf(\"%d\\n\", n) for the integer",
              "Use printf(\"%.2f\\n\", f) for the float",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic input", input: "10 3.14159", expectedOutput: "10\n3.14" },
              { name: "Negative values", input: "-5 -2.718", expectedOutput: "-5\n-2.72" },
              { name: "Zero values", input: "0 0.0", expectedOutput: "0\n0.00" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "c-m1-l2",
          title: "printf, scanf & I/O",
          theory: "C uses format strings for I/O — `printf` for output and `scanf` for input. Format specifiers like `%d`, `%s`, `%x` tell the function how to interpret each argument. This matters enormously in security: format string vulnerabilities occur when user-controlled input is passed directly as a format string to `printf`, allowing attackers to read or write arbitrary memory. Always use a literal format string with explicit specifiers. The `\\n` character flushes the line buffer, ensuring output appears immediately.",
          codeExample: `#include <stdio.h>

int main(void) {
    char name[64];
    int age;

    printf("Enter name and age: ");
    scanf("%63s %d", name, &age);

    printf("Name: %s\\n", name);
    printf("Age: %d\\n", age);
    printf("Hex age: 0x%x\\n", age);
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "Why is `printf(user_input)` dangerous when `user_input` comes from an untrusted source?",
            options: [
              "It will crash because user_input is not null-terminated",
              "An attacker can embed format specifiers like %x to leak stack data or %n to write memory",
              "printf only accepts string literals, so it will not compile",
              "It causes a buffer overflow in the output buffer",
            ],
            correct: 1,
            explanation: "Format string vulnerabilities let an attacker use specifiers like %x (read stack), %s (read memory as string), or %n (write to memory) when they control the format string argument. Always use printf(\"%s\", user_input) instead.",
          },
          challenge: {
            description: "Read a string and an integer from stdin (on separate lines). Print them in the format: `Name: <string>, Value: <int> (hex: 0x<hex>)` — all on one line.",
            starterCode: `#include <stdio.h>

int main(void) {
    char name[128];
    int value;
    // TODO: read name (first line) and value (second line) from stdin
    // TODO: print in format: Name: <name>, Value: <value> (hex: 0x<hex>)
    return 0;
}`,
            language: "c",
            hints: [
              "Use fgets(name, sizeof(name), stdin) to read the string, then strip the newline",
              "Use scanf(\"%d\", &value) for the integer",
              "Use printf(\"Name: %s, Value: %d (hex: 0x%x)\\n\", name, value, value)",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic case", input: "Alice\n255", expectedOutput: "Name: Alice, Value: 255 (hex: 0xff)" },
              { name: "Numeric name", input: "Agent007\n16", expectedOutput: "Name: Agent007, Value: 16 (hex: 0x10)" },
              { name: "Zero value", input: "Test\n0", expectedOutput: "Name: Test, Value: 0 (hex: 0x0)" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "c-m1-l3",
          title: "Control Flow",
          theory: "Control flow in C uses `if/else`, `switch`, `for`, `while`, and `do-while`. The `for` loop is the most common: `for (init; condition; update)`. Unlike higher-level languages, C does not protect you from off-by-one errors — fencepost bugs are one of the most exploited vulnerability classes. The `switch` statement uses fall-through by default, meaning execution continues to the next case unless you explicitly `break`. This behavior is sometimes useful but frequently causes bugs.",
          codeExample: `#include <stdio.h>

int main(void) {
    int n;
    scanf("%d", &n);

    // FizzBuzz with switch-like logic
    for (int i = 1; i <= n; i++) {
        if (i % 15 == 0)
            printf("FizzBuzz\\n");
        else if (i % 3 == 0)
            printf("Fizz\\n");
        else if (i % 5 == 0)
            printf("Buzz\\n");
        else
            printf("%d\\n", i);
    }
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What happens if you omit `break` in a `switch` case in C?",
            options: [
              "The compiler reports an error",
              "Only the matching case executes",
              "Execution falls through to the next case(s) until a break or end of switch",
              "The switch statement returns immediately",
            ],
            correct: 2,
            explanation: "C switch statements use fall-through by default. Without break, execution continues into subsequent cases regardless of their labels. This is a common source of bugs and is sometimes exploited intentionally.",
          },
          challenge: {
            description: "Read an integer N from stdin. Print all numbers from 1 to N, but for multiples of 3 print 'Fizz', multiples of 5 print 'Buzz', and multiples of both print 'FizzBuzz'. Each output on its own line.",
            starterCode: `#include <stdio.h>

int main(void) {
    int n;
    scanf("%d", &n);
    // TODO: implement FizzBuzz from 1 to n
    return 0;
}`,
            language: "c",
            hints: [
              "Check divisibility by 15 first (multiples of both 3 and 5)",
              "Use the modulo operator % to check divisibility",
              "Print each result on its own line with \\n",
            ],
            xpReward: 15,
            testCases: [
              { name: "Small range", input: "5", expectedOutput: "1\n2\nFizz\n4\nBuzz" },
              { name: "FizzBuzz hit", input: "15", expectedOutput: "1\n2\nFizz\n4\nBuzz\nFizz\n7\n8\nFizz\nBuzz\n11\nFizz\n13\n14\nFizzBuzz" },
              { name: "Single element", input: "1", expectedOutput: "1" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "c-m1-l4",
          title: "Functions",
          theory: "Functions in C are declared with a return type, name, and parameter list. Unlike languages with closures, C functions cannot capture surrounding scope — they communicate only through parameters, return values, and global state. Function prototypes (forward declarations) let you call a function before its full definition appears. In security contexts, understanding the call stack is critical: each function call pushes a return address onto the stack, and smashing that address is the basis of classic buffer overflow exploits.",
          codeExample: `#include <stdio.h>

// Prototype
int gcd(int a, int b);

int gcd(int a, int b) {
    while (b != 0) {
        int temp = b;
        b = a % b;
        a = temp;
    }
    return a;
}

int main(void) {
    int a, b;
    scanf("%d %d", &a, &b);
    printf("%d\\n", gcd(a, b));
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What is stored on the stack when a function is called in C?",
            options: [
              "Only the function's local variables",
              "The return address, saved frame pointer, local variables, and sometimes arguments",
              "A copy of the entire program's global state",
              "Only the return value",
            ],
            correct: 1,
            explanation: "A function call pushes the return address and saved frame pointer onto the stack, allocates space for local variables, and may pass arguments via the stack (depending on the calling convention). This stack frame is the target of buffer overflow attacks.",
          },
          challenge: {
            description: "Read two integers from stdin. Write a function `int power(int base, int exp)` that computes base^exp using a loop (not recursion). Print the result. Assume exp >= 0.",
            starterCode: `#include <stdio.h>

// TODO: implement int power(int base, int exp)

int main(void) {
    int base, exp;
    scanf("%d %d", &base, &exp);
    printf("%d\\n", power(base, exp));
    return 0;
}`,
            language: "c",
            hints: [
              "Start with result = 1 and multiply by base in each iteration",
              "Loop exp times",
              "Any number raised to the power 0 is 1",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic power", input: "2 10", expectedOutput: "1024" },
              { name: "Zero exponent", input: "5 0", expectedOutput: "1" },
              { name: "Base one", input: "1 100", expectedOutput: "1" },
            ],
          },
          xpReward: 25,
        },
      ],
    },

    // ── Module 2: Pointers & Memory ───────────────────────────────────────
    {
      id: "c-m2",
      title: "Pointers & Memory",
      description: "Pointers, addresses, arrays, dynamic allocation — the heart of C and the root of most vulnerabilities.",
      lessons: [
        {
          id: "c-m2-l1",
          title: "Pointers & Addresses",
          theory: "A pointer is a variable that holds a memory address. The `&` operator gets the address of a variable, and `*` dereferences a pointer to access the value at that address. Pointers are the single most important concept in C for security work — virtually every memory corruption vulnerability involves pointer misuse. A pointer has a type that determines how many bytes are read/written when dereferenced. Understanding that pointers are just numbers (addresses) that the compiler interprets with type information is key to mastering both C and binary exploitation.",
          codeExample: `#include <stdio.h>

int main(void) {
    int x = 42;
    int *ptr = &x;

    printf("Value of x: %d\\n", x);
    printf("Address of x: %p\\n", (void *)&x);
    printf("ptr holds: %p\\n", (void *)ptr);
    printf("*ptr (dereferenced): %d\\n", *ptr);

    *ptr = 99;  // modify x through the pointer
    printf("x is now: %d\\n", x);
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "If `int x = 10; int *p = &x;`, what does `*p = 20;` do?",
            options: [
              "Changes the address stored in p to 20",
              "Creates a new variable with value 20",
              "Changes the value of x to 20 through the pointer",
              "Causes a segmentation fault",
            ],
            correct: 2,
            explanation: "The dereference operator * accesses the value at the address stored in p. Since p points to x, writing *p = 20 modifies x's value to 20. This is how pointers enable indirect memory access.",
          },
          challenge: {
            description: "Read two integers from stdin. Write a function `void swap(int *a, int *b)` that swaps their values using pointers. Print the two values after swapping, space-separated on one line.",
            starterCode: `#include <stdio.h>

// TODO: implement void swap(int *a, int *b)

int main(void) {
    int a, b;
    scanf("%d %d", &a, &b);
    swap(&a, &b);
    printf("%d %d\\n", a, b);
    return 0;
}`,
            language: "c",
            hints: [
              "Use a temporary variable: int temp = *a;",
              "Then *a = *b; *b = temp;",
              "The function takes pointers so it can modify the caller's variables",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic swap", input: "3 7", expectedOutput: "7 3" },
              { name: "Same values", input: "5 5", expectedOutput: "5 5" },
              { name: "Negative values", input: "-1 100", expectedOutput: "100 -1" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "c-m2-l2",
          title: "Arrays & Pointer Arithmetic",
          theory: "In C, arrays and pointers are deeply connected — an array name decays to a pointer to its first element. Pointer arithmetic moves in units of the pointed-to type's size: if `int *p` points to an array, `p + 1` advances by `sizeof(int)` bytes, not 1 byte. This means `arr[i]` is exactly equivalent to `*(arr + i)`. This relationship is central to understanding buffer overflows: writing past the end of an array overwrites adjacent memory because pointer arithmetic does not check bounds.",
          codeExample: `#include <stdio.h>

int main(void) {
    int arr[] = {10, 20, 30, 40, 50};
    int *p = arr;  // points to arr[0]

    printf("arr[0] = %d\\n", *p);       // 10
    printf("arr[2] = %d\\n", *(p + 2)); // 30
    printf("arr[4] = %d\\n", p[4]);     // 50 (indexing syntax works on pointers)

    // Iterate with pointer
    for (int *q = arr; q < arr + 5; q++) {
        printf("%d ", *q);
    }
    printf("\\n");
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "Given `int arr[5]; int *p = arr;`, what does `p + 3` point to?",
            options: [
              "3 bytes after the start of arr",
              "The 4th element of arr (arr[3])",
              "The 3rd element of arr (arr[2])",
              "An invalid memory location",
            ],
            correct: 1,
            explanation: "Pointer arithmetic advances in units of the pointed-to type. Since p is an int*, p + 3 advances by 3 * sizeof(int) bytes, pointing to arr[3] (the 4th element, since indexing is 0-based).",
          },
          challenge: {
            description: "Read an integer N, then N integers. Using pointer arithmetic (not array indexing), find and print the maximum value.",
            starterCode: `#include <stdio.h>

int main(void) {
    int n;
    scanf("%d", &n);
    int arr[1000];
    for (int i = 0; i < n; i++) {
        scanf("%d", &arr[i]);
    }
    // TODO: find max using pointer arithmetic (use int *p, not arr[i])
    // TODO: print the maximum value
    return 0;
}`,
            language: "c",
            hints: [
              "Start with int *p = arr; and int max = *p;",
              "Iterate with for (int *q = arr; q < arr + n; q++)",
              "Compare *q > max to update the maximum",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic max", input: "5\n3 1 4 1 5", expectedOutput: "5" },
              { name: "Single element", input: "1\n42", expectedOutput: "42" },
              { name: "Negative numbers", input: "4\n-10 -3 -7 -1", expectedOutput: "-1" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "c-m2-l3",
          title: "Dynamic Memory (malloc/free)",
          theory: "Stack memory is limited and scoped to function calls. For variable-size data, C provides heap allocation via `malloc()`, `calloc()`, and `realloc()`, all freed with `free()`. `malloc(n)` returns a `void*` to n bytes of uninitialized memory (or NULL on failure). Every malloc must have a corresponding free — leaking memory is a bug, and using memory after freeing it (use-after-free) is one of the most exploitable vulnerability classes. Double-free bugs corrupt the heap allocator's metadata and can lead to arbitrary code execution.",
          codeExample: `#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int n;
    scanf("%d", &n);

    int *arr = malloc(n * sizeof(int));
    if (arr == NULL) {
        fprintf(stderr, "malloc failed\\n");
        return 1;
    }

    for (int i = 0; i < n; i++) {
        scanf("%d", &arr[i]);
    }

    // Print in reverse
    for (int i = n - 1; i >= 0; i--) {
        printf("%d", arr[i]);
        if (i > 0) printf(" ");
    }
    printf("\\n");

    free(arr);
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What happens if you call `free(ptr)` and then access `*ptr`?",
            options: [
              "It always returns 0",
              "It safely returns the old value since free just marks memory as available",
              "It is undefined behavior — the memory may be reused, corrupted, or cause a crash",
              "The compiler prevents this with a compile-time error",
            ],
            correct: 2,
            explanation: "Accessing freed memory is undefined behavior (use-after-free). The memory might be returned to the OS, reused by another allocation, or still hold the old value — you cannot predict the outcome. This is one of the most exploited vulnerability classes.",
          },
          challenge: {
            description: "Read N, then N integers. Dynamically allocate an array, store the values, then print them in reverse order (space-separated, one line).",
            starterCode: `#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int n;
    scanf("%d", &n);
    // TODO: allocate array with malloc
    // TODO: read n integers into the array
    // TODO: print them in reverse order, space-separated
    // TODO: free the memory
    return 0;
}`,
            language: "c",
            hints: [
              "Use int *arr = malloc(n * sizeof(int)); and check for NULL",
              "Loop from n-1 down to 0 for reverse order",
              "Remember to free(arr) before returning",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic reverse", input: "4\n1 2 3 4", expectedOutput: "4 3 2 1" },
              { name: "Single element", input: "1\n99", expectedOutput: "99" },
              { name: "Two elements", input: "2\n10 20", expectedOutput: "20 10" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "c-m2-l4",
          title: "Strings as Char Arrays",
          theory: "C has no string type — strings are null-terminated arrays of `char`. The null terminator `'\\0'` (value 0) marks the end of the string. Functions like `strlen`, `strcpy`, and `strcmp` from `<string.h>` operate on these arrays. Buffer overflows classically exploit `strcpy` and `gets` because they do not check destination buffer size. Always use bounded alternatives: `strncpy`, `fgets`, or `snprintf`. Understanding that strings are just memory regions with a sentinel byte is fundamental to binary exploitation and reverse engineering.",
          codeExample: `#include <stdio.h>
#include <string.h>

int main(void) {
    char buf[64];
    fgets(buf, sizeof(buf), stdin);

    // Remove trailing newline
    size_t len = strlen(buf);
    if (len > 0 && buf[len - 1] == '\\n') {
        buf[len - 1] = '\\0';
        len--;
    }

    printf("String: %s\\n", buf);
    printf("Length: %zu\\n", len);

    // Reverse in place
    for (size_t i = 0; i < len / 2; i++) {
        char tmp = buf[i];
        buf[i] = buf[len - 1 - i];
        buf[len - 1 - i] = tmp;
    }
    printf("Reversed: %s\\n", buf);
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What does `strlen(\"hello\")` return?",
            options: [
              "6 (5 characters + null terminator)",
              "5 (counts characters, not the null terminator)",
              "4 (excludes the first and last character)",
              "It depends on the platform",
            ],
            correct: 1,
            explanation: "strlen counts characters up to (but not including) the null terminator. \"hello\" has 5 visible characters followed by a '\\0', so strlen returns 5. The actual memory used is 6 bytes.",
          },
          challenge: {
            description: "Read a string from stdin. Count and print the number of vowels (a, e, i, o, u — case insensitive) on one line.",
            starterCode: `#include <stdio.h>
#include <string.h>
#include <ctype.h>

int main(void) {
    char buf[256];
    fgets(buf, sizeof(buf), stdin);
    // TODO: count vowels (case insensitive)
    // TODO: print the count
    return 0;
}`,
            language: "c",
            hints: [
              "Use tolower() from <ctype.h> to normalize each character",
              "Check if the lowered char is 'a', 'e', 'i', 'o', or 'u'",
              "Loop through each character until '\\0'",
            ],
            xpReward: 20,
            testCases: [
              { name: "Mixed case", input: "Hello World", expectedOutput: "3" },
              { name: "All vowels", input: "aeiou", expectedOutput: "5" },
              { name: "No vowels", input: "bcdfg", expectedOutput: "0" },
            ],
          },
          xpReward: 35,
        },
      ],
    },

    // ── Module 3: Data Structures ─────────────────────────────────────────
    {
      id: "c-m3",
      title: "Data Structures",
      description: "Structs, arrays of structs, linked lists, and file I/O — building real programs in C.",
      lessons: [
        {
          id: "c-m3-l1",
          title: "Structs",
          theory: "Structs group related data into a single composite type. Members are laid out sequentially in memory with possible padding for alignment. Understanding struct layout is critical for binary analysis: parsing network packets, file formats, and kernel structures all require knowing exact byte offsets. The `sizeof` a struct may be larger than the sum of its members due to alignment padding. You access members with `.` for direct values and `->` for pointers to structs.",
          codeExample: `#include <stdio.h>

typedef struct {
    char name[32];
    int age;
    float gpa;
} Student;

int main(void) {
    Student s;
    scanf("%s %d %f", s.name, &s.age, &s.gpa);
    printf("%s %d %.1f\\n", s.name, s.age, s.gpa);
    printf("Struct size: %zu bytes\\n", sizeof(Student));
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "Why might `sizeof(struct { char c; int i; })` be 8 instead of 5?",
            options: [
              "The compiler adds padding bytes for memory alignment",
              "char is secretly 4 bytes on modern systems",
              "sizeof always rounds up to the nearest power of 2",
              "The null terminator for the char adds 3 extra bytes",
            ],
            correct: 0,
            explanation: "Compilers insert padding bytes between struct members to ensure each member is aligned to its natural boundary (e.g., int aligned to 4 bytes). After the 1-byte char, 3 padding bytes are added so the int starts at offset 4, making the total 8 bytes.",
          },
          challenge: {
            description: "Define a struct `Point` with `int x` and `int y`. Read two points from stdin (each as `x y` on a separate line). Print the Manhattan distance between them (|x1-x2| + |y1-y2|).",
            starterCode: `#include <stdio.h>
#include <stdlib.h>

// TODO: define struct Point

int main(void) {
    // TODO: read two points from stdin
    // TODO: compute and print Manhattan distance
    return 0;
}`,
            language: "c",
            hints: [
              "typedef struct { int x; int y; } Point;",
              "Manhattan distance = abs(p1.x - p2.x) + abs(p1.y - p2.y)",
              "abs() is in <stdlib.h>",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic distance", input: "1 2\n4 6", expectedOutput: "7" },
              { name: "Same point", input: "0 0\n0 0", expectedOutput: "0" },
              { name: "Negative coords", input: "-3 -4\n3 4", expectedOutput: "14" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "c-m3-l2",
          title: "Arrays of Structs",
          theory: "Combining arrays and structs lets you manage collections of complex records — like a table of network connections, process entries, or user accounts. An array of structs is laid out contiguously in memory, making iteration cache-friendly and pointer arithmetic predictable. You can sort arrays of structs using `qsort()` from `<stdlib.h>`, passing a comparison function. This pattern — contiguous struct arrays sorted and searched with function pointers — is the backbone of many C codebases from the Linux kernel to network tools.",
          codeExample: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    char name[32];
    int score;
} Player;

int cmp_score(const void *a, const void *b) {
    const Player *pa = (const Player *)a;
    const Player *pb = (const Player *)b;
    return pb->score - pa->score; // descending
}

int main(void) {
    int n;
    scanf("%d", &n);
    Player players[100];
    for (int i = 0; i < n; i++) {
        scanf("%s %d", players[i].name, &players[i].score);
    }
    qsort(players, n, sizeof(Player), cmp_score);
    for (int i = 0; i < n; i++) {
        printf("%s %d\\n", players[i].name, players[i].score);
    }
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What is the signature of the comparison function required by `qsort`?",
            options: [
              "int cmp(void *a, void *b)",
              "int cmp(const void *a, const void *b)",
              "bool cmp(const void *a, const void *b)",
              "void cmp(const void *a, const void *b)",
            ],
            correct: 1,
            explanation: "qsort requires a function taking two const void* parameters and returning an int. Negative means a < b, zero means equal, positive means a > b. The const qualifier ensures the comparison function does not modify the elements.",
          },
          challenge: {
            description: "Read N, then N records of (name score) pairs. Sort them by score in descending order. If scores are equal, maintain original order (stable-ish: use index as tiebreaker). Print each record as `name score` on its own line.",
            starterCode: `#include <stdio.h>
#include <stdlib.h>

typedef struct {
    char name[32];
    int score;
    int index;
} Entry;

// TODO: write comparison function for qsort

int main(void) {
    int n;
    scanf("%d", &n);
    Entry entries[100];
    for (int i = 0; i < n; i++) {
        scanf("%s %d", entries[i].name, &entries[i].score);
        entries[i].index = i;
    }
    // TODO: sort and print results
    return 0;
}`,
            language: "c",
            hints: [
              "Compare scores first: pb->score - pa->score for descending",
              "If scores are equal, compare indexes: pa->index - pb->index for stable order",
              "Cast const void* to const Entry* inside the comparison function",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic sort", input: "3\nAlice 90\nBob 85\nCarol 95", expectedOutput: "Carol 95\nAlice 90\nBob 85" },
              { name: "Tie-breaking", input: "3\nAbe 80\nBea 80\nCal 80", expectedOutput: "Abe 80\nBea 80\nCal 80" },
              { name: "Single entry", input: "1\nZed 100", expectedOutput: "Zed 100" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "c-m3-l3",
          title: "Linked Lists",
          theory: "A linked list stores elements in nodes connected by pointers. Unlike arrays, insertion and deletion are O(1) if you have a pointer to the right position, but random access is O(n). Linked lists are fundamental in kernel programming (the Linux kernel uses intrusive linked lists everywhere) and in heap exploitation (free chunks are managed in linked lists by allocators like ptmalloc). Understanding how to traverse, insert, and delete nodes — and what happens when those pointer operations go wrong — is essential for heap exploitation techniques.",
          codeExample: `#include <stdio.h>
#include <stdlib.h>

typedef struct Node {
    int data;
    struct Node *next;
} Node;

Node *prepend(Node *head, int val) {
    Node *n = malloc(sizeof(Node));
    n->data = val;
    n->next = head;
    return n;
}

void print_list(Node *head) {
    for (Node *cur = head; cur; cur = cur->next) {
        printf("%d", cur->data);
        if (cur->next) printf(" ");
    }
    printf("\\n");
}

void free_list(Node *head) {
    while (head) {
        Node *tmp = head;
        head = head->next;
        free(tmp);
    }
}

int main(void) {
    Node *head = NULL;
    int n, val;
    scanf("%d", &n);
    for (int i = 0; i < n; i++) {
        scanf("%d", &val);
        head = prepend(head, val);
    }
    print_list(head);
    free_list(head);
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What is the time complexity of accessing the k-th element in a singly linked list?",
            options: [
              "O(1) — direct index access like arrays",
              "O(k) — must traverse from head to the k-th node",
              "O(log n) — binary search through the list",
              "O(n^2) — requires nested traversal",
            ],
            correct: 1,
            explanation: "Singly linked lists only have forward pointers, so you must start at the head and follow ->next pointers k times to reach the k-th element. This linear traversal is O(k), unlike arrays which offer O(1) random access.",
          },
          challenge: {
            description: "Read N integers. Build a singly linked list by appending each value (maintaining input order). Print the list values space-separated, then print the sum of all values on the next line.",
            starterCode: `#include <stdio.h>
#include <stdlib.h>

typedef struct Node {
    int data;
    struct Node *next;
} Node;

// TODO: implement append function and list operations

int main(void) {
    int n;
    scanf("%d", &n);
    Node *head = NULL;
    // TODO: read n values, append each to the list
    // TODO: print values space-separated
    // TODO: print the sum
    // TODO: free the list
    return 0;
}`,
            language: "c",
            hints: [
              "Track a tail pointer to append in O(1) instead of traversing each time",
              "For the first node, set both head and tail",
              "Traverse once to print values and compute sum simultaneously",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic list", input: "4\n10 20 30 40", expectedOutput: "10 20 30 40\n100" },
              { name: "Single element", input: "1\n7", expectedOutput: "7\n7" },
              { name: "Negative values", input: "3\n-5 10 -3", expectedOutput: "-5 10 -3\n2" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "c-m3-l4",
          title: "File I/O",
          theory: "C uses `FILE*` handles for file operations. `fopen` opens a file, `fclose` closes it, and `fprintf`/`fscanf`/`fgets`/`fread`/`fwrite` perform I/O. The modes `\"r\"`, `\"w\"`, `\"a\"`, and `\"rb\"`/`\"wb\"` control text vs binary access. Always check if `fopen` returns NULL before using the handle. In security tools, file I/O is everywhere: reading configuration files, parsing binary formats, writing exploit payloads. The distinction between text mode (which translates newlines) and binary mode (raw bytes) matters when working with exploit payloads or binary protocols.",
          codeExample: `#include <stdio.h>

int main(void) {
    // For this example, we read from stdin and count lines/words
    char line[1024];
    int lines = 0, words = 0;
    while (fgets(line, sizeof(line), stdin)) {
        lines++;
        int in_word = 0;
        for (int i = 0; line[i]; i++) {
            if (line[i] == ' ' || line[i] == '\\n' || line[i] == '\\t') {
                in_word = 0;
            } else if (!in_word) {
                in_word = 1;
                words++;
            }
        }
    }
    printf("%d %d\\n", lines, words);
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What happens if you forget to call `fclose()` on a file handle?",
            options: [
              "The file is automatically closed when the function returns",
              "Buffered data may not be written, and you leak a file descriptor (limited OS resource)",
              "The program will segfault",
              "Nothing — modern OS handles it automatically with no consequences",
            ],
            correct: 1,
            explanation: "Not calling fclose can leave buffered writes unwritten (data loss) and leaks a file descriptor. While the OS reclaims descriptors when the process exits, long-running programs that repeatedly open without closing will hit the file descriptor limit and fail.",
          },
          challenge: {
            description: "Read lines from stdin until EOF. Print the total number of lines and the total number of characters (excluding newlines), on one line, space-separated.",
            starterCode: `#include <stdio.h>
#include <string.h>

int main(void) {
    char line[4096];
    int total_lines = 0;
    int total_chars = 0;
    // TODO: read lines with fgets until EOF
    // TODO: count lines and characters (exclude newlines)
    // TODO: print "lines chars"
    return 0;
}`,
            language: "c",
            hints: [
              "fgets returns NULL on EOF, use it as a while loop condition",
              "strlen(line) gives length including \\n if present",
              "Subtract 1 from length if the last char is \\n",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic input", input: "hello\nworld\n", expectedOutput: "2 10" },
              { name: "Single line", input: "test", expectedOutput: "1 4" },
              { name: "Empty lines", input: "\n\n\n", expectedOutput: "3 0" },
            ],
          },
          xpReward: 35,
        },
      ],
    },

    // ── Module 4: Advanced C ──────────────────────────────────────────────
    {
      id: "c-m4",
      title: "Advanced C",
      description: "Preprocessor, function pointers, bitwise operations, and memory safety — mastering C for security work.",
      lessons: [
        {
          id: "c-m4-l1",
          title: "Preprocessor & Macros",
          theory: "The C preprocessor runs before compilation, handling `#include`, `#define`, `#ifdef`, and macro expansion. Macros are text substitution — they do not respect scope or type safety. A common pitfall is forgetting parentheses: `#define SQUARE(x) x*x` evaluates `SQUARE(1+2)` as `1+2*1+2 = 5`, not 9. Always wrap macro arguments and the entire expression in parentheses. Macros are extensively used in kernel code, exploit frameworks, and system headers. Conditional compilation (`#ifdef DEBUG`) controls debug/release builds without runtime overhead.",
          codeExample: `#include <stdio.h>

#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define ARRAY_SIZE(arr) (sizeof(arr) / sizeof((arr)[0]))
#define STRINGIFY(x) #x

int main(void) {
    int nums[] = {3, 7, 1, 9, 4};
    int size = ARRAY_SIZE(nums);

    int max = nums[0];
    for (int i = 1; i < size; i++) {
        max = MAX(max, nums[i]);
    }
    printf("Max of %d elements: %d\\n", size, max);
    printf("Macro text: %s\\n", STRINGIFY(MAX(a, b)));
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What does `#define MUL(a,b) a*b` evaluate for `MUL(2+3, 4+5)`?",
            options: [
              "45 (5 * 9)",
              "19 (2 + 3*4 + 5 = 2 + 12 + 5)",
              "23 (2 + 3 * 4 + 5)",
              "It causes a compiler error",
            ],
            correct: 1,
            explanation: "Macros are text substitution. MUL(2+3, 4+5) expands to 2+3*4+5. By operator precedence, 3*4=12, so the result is 2+12+5=19. This is why you must parenthesize macro parameters: #define MUL(a,b) ((a)*(b)).",
          },
          challenge: {
            description: "Read two integers from stdin. Use a macro `#define CLAMP(val, lo, hi)` that clamps val to the range [lo, hi]. Print the result of clamping the first integer to the range [0, 100].",
            starterCode: `#include <stdio.h>

// TODO: define CLAMP macro (with proper parenthesization)

int main(void) {
    int val;
    scanf("%d", &val);
    printf("%d\\n", CLAMP(val, 0, 100));
    return 0;
}`,
            language: "c",
            hints: [
              "CLAMP can be defined as: if val < lo, return lo; if val > hi, return hi; else return val",
              "Use nested ternary: ((val) < (lo) ? (lo) : ((val) > (hi) ? (hi) : (val)))",
              "Parenthesize every parameter reference to avoid precedence bugs",
            ],
            xpReward: 20,
            testCases: [
              { name: "Within range", input: "50", expectedOutput: "50" },
              { name: "Below minimum", input: "-10", expectedOutput: "0" },
              { name: "Above maximum", input: "200", expectedOutput: "100" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "c-m4-l2",
          title: "Function Pointers",
          theory: "A function pointer stores the address of a function, enabling callbacks, dispatch tables, and runtime polymorphism in C. The syntax is `return_type (*name)(param_types)`. Function pointers are how `qsort` accepts custom comparators, how signal handlers are registered, and how vtables work under the hood. In exploitation, overwriting a function pointer (e.g., in a GOT entry or a struct's callback field) can redirect execution to arbitrary code. Understanding function pointer syntax and usage is essential for both writing flexible C code and understanding control-flow hijacking attacks.",
          codeExample: `#include <stdio.h>

int add(int a, int b) { return a + b; }
int sub(int a, int b) { return a - b; }
int mul(int a, int b) { return a * b; }

int apply(int (*op)(int, int), int a, int b) {
    return op(a, b);
}

int main(void) {
    int a, b;
    char op;
    scanf("%d %c %d", &a, &op, &b);

    int (*func)(int, int) = NULL;
    switch (op) {
        case '+': func = add; break;
        case '-': func = sub; break;
        case '*': func = mul; break;
    }

    if (func) {
        printf("%d\\n", apply(func, a, b));
    } else {
        printf("Unknown op\\n");
    }
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "Which declaration correctly defines a pointer to a function taking two ints and returning an int?",
            options: [
              "int *func(int, int);",
              "int (*func)(int, int);",
              "int *(func)(int, int);",
              "(int*) func(int, int);",
            ],
            correct: 1,
            explanation: "The parentheses around (*func) are essential. Without them, `int *func(int, int)` declares a function returning int*, not a pointer to a function. The correct syntax is: return_type (*name)(param_types).",
          },
          challenge: {
            description: "Read an operation character (+, -, *) and two integers. Use a function pointer to select the operation, then print the result. If the operation is unknown, print 'error'.",
            starterCode: `#include <stdio.h>

int add(int a, int b) { return a + b; }
int sub(int a, int b) { return a - b; }
int mul(int a, int b) { return a * b; }

int main(void) {
    char op;
    int a, b;
    scanf("%c %d %d", &op, &a, &b);
    // TODO: use a function pointer to dispatch the operation
    // TODO: print result or "error" for unknown op
    return 0;
}`,
            language: "c",
            hints: [
              "Declare: int (*func)(int, int) = NULL;",
              "Use a switch on op to assign add, sub, or mul to func",
              "Check if func is NULL before calling — print 'error' if it is",
            ],
            xpReward: 25,
            testCases: [
              { name: "Addition", input: "+ 10 20", expectedOutput: "30" },
              { name: "Subtraction", input: "- 50 30", expectedOutput: "20" },
              { name: "Unknown op", input: "/ 10 2", expectedOutput: "error" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "c-m4-l3",
          title: "Bitwise Operations",
          theory: "Bitwise operators (`&`, `|`, `^`, `~`, `<<`, `>>`) manipulate individual bits. They are essential in systems programming for flag manipulation, protocol parsing, cryptography, and hardware register access. AND (`&`) masks bits, OR (`|`) sets bits, XOR (`^`) toggles bits, and shifts move bits left or right. A left shift by n is multiplication by 2^n; a right shift is division by 2^n (for unsigned types). XOR is its own inverse (`a ^ b ^ b == a`), making it useful in simple encryption and swap tricks. Bitmasks are the standard way to pack multiple boolean flags into a single integer.",
          codeExample: `#include <stdio.h>

int main(void) {
    unsigned int flags = 0;

    // Set bits
    flags |= (1 << 0);  // bit 0
    flags |= (1 << 3);  // bit 3
    printf("After setting bits 0,3: %u\\n", flags); // 9

    // Check bit
    if (flags & (1 << 3)) {
        printf("Bit 3 is set\\n");
    }

    // Toggle bit
    flags ^= (1 << 0);
    printf("After toggling bit 0: %u\\n", flags); // 8

    // Clear bit
    flags &= ~(1 << 3);
    printf("After clearing bit 3: %u\\n", flags); // 0

    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "What is the result of `0xAB & 0x0F`?",
            options: [
              "0xA0",
              "0x0B",
              "0xAF",
              "0xAB",
            ],
            correct: 1,
            explanation: "AND with 0x0F masks out the upper nibble and keeps the lower nibble. 0xAB in binary is 10101011. AND with 00001111 gives 00001011 = 0x0B. This is a standard technique for extracting the lower 4 bits.",
          },
          challenge: {
            description: "Read an unsigned integer from stdin. Print the number of set bits (1-bits) in its binary representation (popcount).",
            starterCode: `#include <stdio.h>

int main(void) {
    unsigned int n;
    scanf("%u", &n);
    // TODO: count the number of set bits in n
    // TODO: print the count
    return 0;
}`,
            language: "c",
            hints: [
              "Check the least significant bit with n & 1",
              "Right-shift n by 1 each iteration until n becomes 0",
              "Alternatively, use n & (n-1) which clears the lowest set bit each time",
            ],
            xpReward: 25,
            testCases: [
              { name: "Power of 2", input: "8", expectedOutput: "1" },
              { name: "All lower bits", input: "255", expectedOutput: "8" },
              { name: "Mixed bits", input: "13", expectedOutput: "3" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "c-m4-l4",
          title: "Memory Safety Patterns",
          theory: "Writing safe C requires discipline because the language provides no guardrails. Key patterns: always check malloc return values for NULL; zero out sensitive data with `memset` before freeing (to prevent data leaks); set freed pointers to NULL to catch use-after-free bugs early; use `size_t` for sizes and indexes to prevent signed/unsigned comparison bugs; validate array bounds before access. The maxim is: every pointer dereference is a potential vulnerability, so validate before you dereference. These patterns do not make C memory-safe, but they dramatically reduce the attack surface.",
          codeExample: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

char *safe_strdup(const char *src) {
    if (!src) return NULL;
    size_t len = strlen(src) + 1;
    char *copy = malloc(len);
    if (!copy) return NULL;
    memcpy(copy, src, len);
    return copy;
}

void safe_free(char **ptr) {
    if (ptr && *ptr) {
        memset(*ptr, 0, strlen(*ptr)); // clear sensitive data
        free(*ptr);
        *ptr = NULL;  // prevent use-after-free
    }
}

int main(void) {
    char buf[128];
    fgets(buf, sizeof(buf), stdin);
    buf[strcspn(buf, "\\n")] = '\\0';

    char *copy = safe_strdup(buf);
    if (copy) {
        printf("%s\\n", copy);
        safe_free(&copy);
        // copy is now NULL — safe
        printf("After free, ptr is %s\\n", copy ? "dangling" : "NULL");
    }
    return 0;
}`,
          codeLanguage: "c",
          quiz: {
            question: "Why should you set a pointer to NULL after freeing it?",
            options: [
              "It automatically frees any remaining references to the memory",
              "It prevents use-after-free bugs by making dereferences crash predictably instead of silently corrupting data",
              "It is required by the C standard — free() does not work otherwise",
              "It speeds up the garbage collector",
            ],
            correct: 1,
            explanation: "Setting a freed pointer to NULL means any accidental dereference causes an immediate, predictable crash (segfault) instead of silently reading/writing freed memory. C has no garbage collector — this is a manual defensive pattern. It also makes double-free safe since free(NULL) is a no-op.",
          },
          challenge: {
            description: "Implement a `safe_concat` function that safely concatenates two strings from stdin into a dynamically allocated buffer. It must: check for NULL inputs, check malloc success, and not overflow. Print the result.",
            starterCode: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// TODO: implement char *safe_concat(const char *a, const char *b)
// Must: check NULL inputs, check malloc, use exact size allocation

int main(void) {
    char a[256], b[256];
    fgets(a, sizeof(a), stdin);
    fgets(b, sizeof(b), stdin);
    a[strcspn(a, "\\n")] = '\\0';
    b[strcspn(b, "\\n")] = '\\0';

    char *result = safe_concat(a, b);
    if (result) {
        printf("%s\\n", result);
        free(result);
    }
    return 0;
}`,
            language: "c",
            hints: [
              "Total length is strlen(a) + strlen(b) + 1 for the null terminator",
              "Use memcpy or strcpy + strcat, not sprintf (to avoid format string issues)",
              "Return NULL if either input is NULL or if malloc fails",
            ],
            xpReward: 30,
            testCases: [
              { name: "Basic concat", input: "Hello \nWorld", expectedOutput: "Hello World" },
              { name: "Empty first", input: "\nTest", expectedOutput: "Test" },
              { name: "Both non-empty", input: "foo\nbar", expectedOutput: "foobar" },
            ],
          },
          xpReward: 50,
        },
      ],
    },
  ],
};

// ─── C++ Track ──────────────────────────────────────────────────────────────

export const CPP_TRACK: Track = {
  id: "cpp",
  language: "C++",
  icon: "\u2795",
  color: "#00599C",
  description: "C++ for high-performance tools, reverse engineering frameworks, and modern systems programming.",
  vibeContext: "C++ powers disassemblers, debuggers, and security tool frameworks. Modern C++ features make memory-safe tool development practical.",
  modules: [
    // ── Module 1: C++ Basics ──────────────────────────────────────────────
    {
      id: "cpp-m1",
      title: "C++ Basics",
      description: "Variables, I/O, strings, vectors, functions, and modern iteration — the C++ foundation.",
      lessons: [
        {
          id: "cpp-m1-l1",
          title: "Variables & I/O (cin/cout)",
          theory: "C++ uses `iostream` for type-safe I/O. `cin >>` reads input and automatically converts to the target type, while `cout <<` outputs values. Unlike C's `printf`/`scanf`, there are no format specifiers to get wrong — the compiler determines the type. The `<<` and `>>` operators can be chained for multiple values. `std::endl` flushes the buffer and adds a newline; `'\\n'` just adds a newline (faster in loops). C++ retains all of C's types and adds `bool`, `auto`, and better type inference.",
          codeExample: `#include <iostream>
using namespace std;

int main() {
    int x;
    double y;
    string name;

    cin >> name >> x >> y;
    cout << "Name: " << name << '\\n';
    cout << "Int: " << x << ", Double: " << y << '\\n';
    cout << "Sum: " << x + y << '\\n';

    auto result = x * y;  // auto deduces type
    cout << "Product: " << result << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What is the advantage of `cout << x` over `printf(\"%d\", x)` in C++?",
            options: [
              "cout is always faster than printf",
              "cout is type-safe — the compiler selects the correct output format automatically",
              "printf cannot output integers in C++",
              "cout supports multithreading while printf does not",
            ],
            correct: 1,
            explanation: "cout uses operator overloading to determine the output format at compile time. You cannot accidentally use %s for an int (which would crash with printf). Type safety eliminates an entire class of format string bugs.",
          },
          challenge: {
            description: "Read a name (string) and two integers from stdin (all on one line). Print the name, then the sum and product of the two integers, each on its own line.",
            starterCode: `#include <iostream>
using namespace std;

int main() {
    string name;
    int a, b;
    // TODO: read name, a, b from stdin
    // TODO: print name, then sum, then product (each on its own line)
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use cin >> name >> a >> b;",
              "Use cout << name << '\\n';",
              "Sum is a + b, product is a * b",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic input", input: "Alice 3 7", expectedOutput: "Alice\n10\n21" },
              { name: "Zero values", input: "Bob 0 5", expectedOutput: "Bob\n5\n0" },
              { name: "Negative values", input: "Zed -4 6", expectedOutput: "Zed\n2\n-24" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "cpp-m1-l2",
          title: "Strings & Vectors",
          theory: "`std::string` and `std::vector` are the workhorses of modern C++. Unlike C's char arrays and raw arrays, they manage their own memory — growing and shrinking as needed. `string` supports concatenation with `+`, comparison with `==`, substring with `.substr()`, and searching with `.find()`. `vector<T>` is a dynamic array: `.push_back()` adds elements, `.size()` returns the count, and `[]` gives random access. Both handle memory allocation internally, eliminating the buffer overflow risk of C arrays. Always prefer these over raw arrays unless you have a specific performance reason.",
          codeExample: `#include <iostream>
#include <vector>
#include <string>
using namespace std;

int main() {
    // Strings
    string s;
    getline(cin, s);
    cout << "Length: " << s.size() << '\\n';
    cout << "Upper: ";
    for (char c : s) cout << (char)toupper(c);
    cout << '\\n';

    // Vectors
    int n;
    cin >> n;
    vector<int> v(n);
    for (int i = 0; i < n; i++) cin >> v[i];

    int sum = 0;
    for (int x : v) sum += x;
    cout << "Sum: " << sum << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What happens when you call `push_back()` on a vector that has reached its capacity?",
            options: [
              "It throws an exception",
              "It silently discards the element",
              "It allocates a larger buffer, copies elements, and frees the old buffer",
              "It overwrites the last element",
            ],
            correct: 2,
            explanation: "When a vector exceeds its capacity, it allocates a new, larger buffer (typically 2x the current capacity), copies all elements to the new buffer, and deallocates the old one. This is why push_back is amortized O(1) — most calls are O(1), but occasional reallocations are O(n).",
          },
          challenge: {
            description: "Read N integers into a vector. Print the elements in reverse order, space-separated on one line.",
            starterCode: `#include <iostream>
#include <vector>
using namespace std;

int main() {
    int n;
    cin >> n;
    vector<int> v(n);
    // TODO: read n integers into v
    // TODO: print in reverse order, space-separated
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use a loop: for (int i = 0; i < n; i++) cin >> v[i];",
              "Print in reverse: loop from n-1 down to 0",
              "Print a space between elements but not after the last one",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic reverse", input: "4\n1 2 3 4", expectedOutput: "4 3 2 1" },
              { name: "Single element", input: "1\n42", expectedOutput: "42" },
              { name: "Two elements", input: "2\n10 20", expectedOutput: "20 10" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "cpp-m1-l3",
          title: "Functions & References",
          theory: "C++ functions can pass arguments by value, by pointer, or by reference. A reference (`int &ref`) is an alias — it behaves like the original variable but avoids copying. For large objects, pass by `const reference` (`const string &s`) to avoid both copying and accidental modification. Unlike pointers, references cannot be null and cannot be reseated to point to a different object. Function overloading lets you define multiple functions with the same name but different parameter types — the compiler selects the correct one at compile time.",
          codeExample: `#include <iostream>
#include <vector>
using namespace std;

// Pass by reference — modifies the original
void doubleAll(vector<int> &v) {
    for (int &x : v) x *= 2;
}

// Pass by const reference — read-only, no copy
int sum(const vector<int> &v) {
    int total = 0;
    for (int x : v) total += x;
    return total;
}

// Overloaded functions
int maxVal(int a, int b) { return a > b ? a : b; }
double maxVal(double a, double b) { return a > b ? a : b; }

int main() {
    vector<int> v = {1, 2, 3, 4, 5};
    cout << "Sum: " << sum(v) << '\\n';
    doubleAll(v);
    cout << "After double, sum: " << sum(v) << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What is the main advantage of `const T&` over `T` as a function parameter for large types?",
            options: [
              "It makes the function run in constant time",
              "It avoids copying the object while preventing the function from modifying it",
              "It allows the function to return the object",
              "It enables the function to accept null values",
            ],
            correct: 1,
            explanation: "const T& passes by reference (no copy) while the const qualifier prevents the function from modifying the original. For a large string or vector, this avoids an expensive deep copy. It is the standard way to pass read-only large objects in C++.",
          },
          challenge: {
            description: "Write a function `void removeNegatives(vector<int> &v)` that removes all negative numbers from the vector in-place. Read N integers, call the function, then print the remaining elements space-separated.",
            starterCode: `#include <iostream>
#include <vector>
using namespace std;

// TODO: implement void removeNegatives(vector<int> &v)

int main() {
    int n;
    cin >> n;
    vector<int> v(n);
    for (int i = 0; i < n; i++) cin >> v[i];
    removeNegatives(v);
    for (int i = 0; i < (int)v.size(); i++) {
        if (i > 0) cout << ' ';
        cout << v[i];
    }
    cout << '\\n';
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use erase-remove idiom or iterate and build a new vector",
              "Simple approach: create a temp vector, copy non-negatives, swap with v",
              "Or use std::remove_if with v.erase()",
            ],
            xpReward: 20,
            testCases: [
              { name: "Mixed values", input: "5\n3 -1 4 -5 2", expectedOutput: "3 4 2" },
              { name: "All negative", input: "3\n-1 -2 -3", expectedOutput: "" },
              { name: "No negatives", input: "3\n1 2 3", expectedOutput: "1 2 3" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "cpp-m1-l4",
          title: "Range-Based For Loops",
          theory: "The range-based for loop (`for (auto x : container)`) iterates over any container that supports `begin()`/`end()`. Using `auto &x` gives a reference (modifiable), `const auto &x` gives a read-only reference (efficient for large elements), and `auto x` gives a copy. This syntax eliminates off-by-one errors and index management bugs that plague traditional C-style loops. It works with vectors, strings, arrays, maps, sets, and any custom type that implements the iterator protocol.",
          codeExample: `#include <iostream>
#include <vector>
#include <string>
using namespace std;

int main() {
    vector<int> nums = {10, 20, 30, 40, 50};

    // Read-only iteration
    for (const auto &n : nums) {
        cout << n << ' ';
    }
    cout << '\\n';

    // Modify in place
    for (auto &n : nums) {
        n += 5;
    }

    // Iterate over string characters
    string s = "Hello";
    for (char c : s) {
        cout << c << '-';
    }
    cout << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What is the difference between `for (auto x : v)` and `for (auto &x : v)`?",
            options: [
              "No difference — auto always uses references",
              "The first copies each element; the second uses a reference to the original element",
              "The first is faster because it uses move semantics",
              "The second causes undefined behavior if the vector is modified during iteration",
            ],
            correct: 1,
            explanation: "for (auto x : v) copies each element into x — modifying x does not affect the vector. for (auto &x : v) makes x a reference to the actual element in the vector — modifications to x modify the vector directly.",
          },
          challenge: {
            description: "Read N integers. Using a range-based for loop, count how many are even and how many are odd. Print two numbers on one line: even_count odd_count.",
            starterCode: `#include <iostream>
#include <vector>
using namespace std;

int main() {
    int n;
    cin >> n;
    vector<int> v(n);
    for (int i = 0; i < n; i++) cin >> v[i];
    // TODO: count even and odd using range-based for loop
    // TODO: print even_count odd_count
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use for (const auto &x : v) to iterate",
              "x % 2 == 0 means even",
              "Track two counters: even and odd",
            ],
            xpReward: 15,
            testCases: [
              { name: "Mixed values", input: "5\n1 2 3 4 5", expectedOutput: "2 3" },
              { name: "All even", input: "3\n2 4 6", expectedOutput: "3 0" },
              { name: "Single odd", input: "1\n7", expectedOutput: "0 1" },
            ],
          },
          xpReward: 25,
        },
      ],
    },

    // ── Module 2: OOP ─────────────────────────────────────────────────────
    {
      id: "cpp-m2",
      title: "Object-Oriented Programming",
      description: "Classes, inheritance, polymorphism, and operator overloading — C++ OOP for tool architecture.",
      lessons: [
        {
          id: "cpp-m2-l1",
          title: "Classes & Constructors",
          theory: "A class bundles data (member variables) and behavior (member functions) into a single type. Constructors initialize objects — the compiler calls them automatically when an object is created. C++ supports default constructors (no args), parameterized constructors, and initializer lists (preferred for efficiency: `MyClass(int x) : value(x) {}`). Access specifiers `public`, `private`, and `protected` control encapsulation. The destructor (`~ClassName()`) runs when an object goes out of scope, enabling automatic resource cleanup — this is the foundation of RAII.",
          codeExample: `#include <iostream>
#include <string>
using namespace std;

class Rectangle {
private:
    double width, height;

public:
    Rectangle(double w, double h) : width(w), height(h) {}

    double area() const { return width * height; }
    double perimeter() const { return 2 * (width + height); }

    void print() const {
        cout << width << "x" << height
             << " area=" << area()
             << " perimeter=" << perimeter() << '\\n';
    }
};

int main() {
    double w, h;
    cin >> w >> h;
    Rectangle r(w, h);
    r.print();
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "Why are initializer lists (`MyClass(int x) : val(x) {}`) preferred over assignment in the constructor body?",
            options: [
              "They are just syntactic sugar with no real difference",
              "They directly construct members, avoiding default construction followed by assignment (more efficient, required for const/reference members)",
              "They allow constructors to be called without arguments",
              "They prevent memory leaks automatically",
            ],
            correct: 1,
            explanation: "Initializer lists construct members in place. Without them, members are first default-constructed, then assigned — two operations instead of one. For const members and references, initializer lists are mandatory because they cannot be assigned after construction.",
          },
          challenge: {
            description: "Create a `Counter` class with a private `int count` starting at 0. Methods: `void increment()`, `void decrement()` (minimum 0), `int get() const`. Read N operations from stdin: '+' to increment, '-' to decrement. Print the final count.",
            starterCode: `#include <iostream>
using namespace std;

// TODO: implement Counter class

int main() {
    Counter c;
    int n;
    cin >> n;
    for (int i = 0; i < n; i++) {
        char op;
        cin >> op;
        if (op == '+') c.increment();
        else if (op == '-') c.decrement();
    }
    cout << c.get() << '\\n';
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use a constructor initializer list: Counter() : count(0) {}",
              "decrement should check: if (count > 0) count--;",
              "Mark get() as const since it does not modify state",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic ops", input: "5\n+ + + - +", expectedOutput: "3" },
              { name: "Floor at zero", input: "3\n- - -", expectedOutput: "0" },
              { name: "Mixed", input: "4\n+ - + +", expectedOutput: "2" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "cpp-m2-l2",
          title: "Inheritance & Polymorphism",
          theory: "Inheritance lets a derived class extend a base class, inheriting its members and methods. A `virtual` function in the base class can be overridden in derived classes, enabling runtime polymorphism — the correct function is called based on the actual object type, not the pointer type. This is how plugin architectures, command patterns, and extensible tool frameworks work. The virtual function table (vtable) is a hidden array of function pointers that the compiler generates — understanding vtables is crucial for C++ reverse engineering and exploitation.",
          codeExample: `#include <iostream>
#include <string>
using namespace std;

class Shape {
public:
    virtual double area() const = 0;  // pure virtual
    virtual string name() const = 0;
    virtual ~Shape() = default;
};

class Circle : public Shape {
    double radius;
public:
    Circle(double r) : radius(r) {}
    double area() const override { return 3.14159265 * radius * radius; }
    string name() const override { return "Circle"; }
};

class Square : public Shape {
    double side;
public:
    Square(double s) : side(s) {}
    double area() const override { return side * side; }
    string name() const override { return "Square"; }
};

int main() {
    char type;
    double val;
    cin >> type >> val;
    Shape *s = nullptr;
    if (type == 'c') s = new Circle(val);
    else s = new Square(val);
    cout << s->name() << " " << s->area() << '\\n';
    delete s;
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What does `= 0` mean in `virtual double area() const = 0;`?",
            options: [
              "It sets the default return value to 0",
              "It makes the function a pure virtual function — the class becomes abstract and cannot be instantiated",
              "It initializes the vtable pointer to null",
              "It means the function always returns 0",
            ],
            correct: 1,
            explanation: "= 0 makes a virtual function 'pure virtual', meaning derived classes MUST override it. A class with any pure virtual function is abstract and cannot be instantiated directly — you can only create objects of concrete derived classes that implement all pure virtual functions.",
          },
          challenge: {
            description: "Create a base class `Animal` with a pure virtual `string speak() const`. Derive `Dog` (returns 'Woof') and `Cat` (returns 'Meow'). Read a character ('d' or 'c') and a name. Print '<name> says <sound>'.",
            starterCode: `#include <iostream>
#include <string>
using namespace std;

// TODO: implement Animal base class and Dog/Cat derived classes

int main() {
    char type;
    string name;
    cin >> type >> name;
    // TODO: create the appropriate animal and print "<name> says <sound>"
    return 0;
}`,
            language: "cpp",
            hints: [
              "Animal needs: virtual string speak() const = 0; and virtual ~Animal() = default;",
              "Dog/Cat override speak() with their respective sounds",
              "Use a base class pointer: Animal *a = new Dog(name); or new Cat(name);",
            ],
            xpReward: 20,
            testCases: [
              { name: "Dog", input: "d Rex", expectedOutput: "Rex says Woof" },
              { name: "Cat", input: "c Luna", expectedOutput: "Luna says Meow" },
              { name: "Another dog", input: "d Buddy", expectedOutput: "Buddy says Woof" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "cpp-m2-l3",
          title: "Operator Overloading",
          theory: "C++ lets you redefine operators (`+`, `-`, `==`, `<<`, etc.) for custom types. This makes user-defined types feel like built-in types — for example, a `Vector2D` class can support `v1 + v2` naturally. Overload `operator<<` as a friend function to enable `cout << myObj`. The comparison operators (`==`, `<`) are especially important because STL containers like `std::set` and `std::map` require them. Operator overloading should be intuitive — overloading `+` to mean subtraction is legal but violates the principle of least surprise.",
          codeExample: `#include <iostream>
using namespace std;

class Vec2 {
public:
    double x, y;
    Vec2(double x = 0, double y = 0) : x(x), y(y) {}

    Vec2 operator+(const Vec2 &o) const { return Vec2(x + o.x, y + o.y); }
    Vec2 operator-(const Vec2 &o) const { return Vec2(x - o.x, y - o.y); }
    bool operator==(const Vec2 &o) const { return x == o.x && y == o.y; }

    friend ostream &operator<<(ostream &os, const Vec2 &v) {
        return os << "(" << v.x << ", " << v.y << ")";
    }
};

int main() {
    double x1, y1, x2, y2;
    cin >> x1 >> y1 >> x2 >> y2;
    Vec2 a(x1, y1), b(x2, y2);
    cout << a + b << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "Why should `operator<<` for output streams typically be a friend function rather than a member function?",
            options: [
              "Member functions cannot return references",
              "The left operand is ostream (not our class), so it cannot be a member of our class",
              "Friend functions are always faster than member functions",
              "The C++ standard forbids operator<< as a member function",
            ],
            correct: 1,
            explanation: "In cout << myObj, the left operand is an ostream object. Since we cannot add member functions to ostream, operator<< must be a non-member function. Making it a friend gives it access to private members of our class while keeping it a free function.",
          },
          challenge: {
            description: "Create a `Fraction` class with `int num` and `int den`. Overload `operator+` to add two fractions (simplify by dividing by GCD). Read two fractions as `num den` pairs. Print the sum as `num/den`.",
            starterCode: `#include <iostream>
using namespace std;

// TODO: implement Fraction class with operator+

int main() {
    int n1, d1, n2, d2;
    cin >> n1 >> d1 >> n2 >> d2;
    Fraction a(n1, d1), b(n2, d2);
    Fraction c = a + b;
    cout << c.num << "/" << c.den << '\\n';
    return 0;
}`,
            language: "cpp",
            hints: [
              "a/b + c/d = (a*d + c*b) / (b*d)",
              "Simplify by dividing both numerator and denominator by their GCD",
              "Use Euclidean algorithm for GCD: while(b) { int t=b; b=a%b; a=t; }",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic addition", input: "1 2 1 3", expectedOutput: "5/6" },
              { name: "Same denominator", input: "1 4 1 4", expectedOutput: "1/2" },
              { name: "Simplifiable result", input: "2 3 4 3", expectedOutput: "2/1" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "cpp-m2-l4",
          title: "Abstract Classes & Virtual Functions",
          theory: "Abstract classes define interfaces that derived classes must implement. A class with at least one pure virtual function (`= 0`) cannot be instantiated directly. This pattern is the foundation of plugin systems and extensible architectures: define an interface as an abstract class, then implement concrete versions. Virtual destructors are essential in inheritance hierarchies — without `virtual ~Base()`, deleting a derived object through a base pointer causes undefined behavior (the derived destructor is skipped, leaking resources). The `override` keyword catches typos where you think you are overriding but are not.",
          codeExample: `#include <iostream>
#include <vector>
#include <memory>
using namespace std;

class Logger {
public:
    virtual void log(const string &msg) const = 0;
    virtual ~Logger() = default;
};

class ConsoleLogger : public Logger {
public:
    void log(const string &msg) const override {
        cout << "[CONSOLE] " << msg << '\\n';
    }
};

class FileLogger : public Logger {
    string filename;
public:
    FileLogger(const string &f) : filename(f) {}
    void log(const string &msg) const override {
        cout << "[FILE:" << filename << "] " << msg << '\\n';
    }
};

int main() {
    vector<unique_ptr<Logger>> loggers;
    loggers.push_back(make_unique<ConsoleLogger>());
    loggers.push_back(make_unique<FileLogger>("app.log"));

    for (const auto &l : loggers) {
        l->log("System started");
    }
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What happens if a base class destructor is not virtual and you `delete` a derived object through a base pointer?",
            options: [
              "The derived destructor runs first, then the base destructor — normal behavior",
              "Only the base destructor runs — the derived destructor is skipped, causing resource leaks (undefined behavior)",
              "The compiler prevents this with an error",
              "Both destructors run but in reverse order",
            ],
            correct: 1,
            explanation: "Without a virtual destructor, deleting through a base pointer calls only the base destructor. The derived class's destructor (and any resources it manages) are skipped. This is technically undefined behavior and can cause memory leaks, file handle leaks, or worse.",
          },
          challenge: {
            description: "Create an abstract `Converter` class with a pure virtual `double convert(double val) const`. Derive `CelsiusToFahrenheit` (val * 9/5 + 32) and `KgToLbs` (val * 2.20462). Read a type character ('c' or 'k') and a value. Print the converted value with 2 decimal places.",
            starterCode: `#include <iostream>
#include <iomanip>
using namespace std;

// TODO: implement Converter base and derived classes

int main() {
    char type;
    double val;
    cin >> type >> val;
    // TODO: create appropriate converter and print result with 2 decimal places
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use fixed << setprecision(2) for 2 decimal places",
              "Celsius to Fahrenheit: val * 9.0 / 5.0 + 32.0",
              "Kg to Lbs: val * 2.20462",
            ],
            xpReward: 20,
            testCases: [
              { name: "Celsius to Fahrenheit", input: "c 100", expectedOutput: "212.00" },
              { name: "Kg to Lbs", input: "k 1", expectedOutput: "2.20" },
              { name: "Zero Celsius", input: "c 0", expectedOutput: "32.00" },
            ],
          },
          xpReward: 35,
        },
      ],
    },

    // ── Module 3: Modern C++ ──────────────────────────────────────────────
    {
      id: "cpp-m3",
      title: "Modern C++",
      description: "Smart pointers, move semantics, templates, and STL containers — writing safe, efficient C++.",
      lessons: [
        {
          id: "cpp-m3-l1",
          title: "Smart Pointers",
          theory: "`unique_ptr` and `shared_ptr` eliminate manual memory management. A `unique_ptr` owns its object exclusively — it cannot be copied, only moved. When it goes out of scope, it automatically deletes the object. `shared_ptr` uses reference counting — multiple shared_ptrs can point to the same object, which is deleted when the last shared_ptr is destroyed. `make_unique<T>(args)` and `make_shared<T>(args)` are the preferred construction methods. Smart pointers make memory leaks and use-after-free bugs structurally impossible when used consistently. Modern C++ codebases should have zero raw `new`/`delete` calls.",
          codeExample: `#include <iostream>
#include <memory>
using namespace std;

class Resource {
    string name;
public:
    Resource(const string &n) : name(n) {
        cout << "Created: " << name << '\\n';
    }
    ~Resource() { cout << "Destroyed: " << name << '\\n'; }
    void use() const { cout << "Using: " << name << '\\n'; }
};

int main() {
    // unique_ptr — exclusive ownership
    auto r1 = make_unique<Resource>("Exclusive");
    r1->use();

    // shared_ptr — shared ownership
    auto r2 = make_shared<Resource>("Shared");
    {
        auto r3 = r2;  // reference count = 2
        r3->use();
    } // r3 destroyed, ref count = 1, object alive
    r2->use();  // still valid
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What happens when you try to copy a `unique_ptr`?",
            options: [
              "It creates a shallow copy — both pointers point to the same object",
              "It creates a deep copy of the managed object",
              "It does not compile — unique_ptr's copy constructor is deleted; use std::move instead",
              "It transfers ownership silently",
            ],
            correct: 2,
            explanation: "unique_ptr enforces exclusive ownership by deleting its copy constructor and copy assignment operator. To transfer ownership, you must explicitly use std::move(), which makes the transfer visible in code and leaves the source in a null state.",
          },
          challenge: {
            description: "Read N names from stdin. Store each in a unique_ptr<string>. Print them in reverse order, one per line. (This exercises unique_ptr with vector — you must use std::move to put unique_ptrs into the vector.)",
            starterCode: `#include <iostream>
#include <memory>
#include <vector>
#include <string>
using namespace std;

int main() {
    int n;
    cin >> n;
    vector<unique_ptr<string>> names;
    // TODO: read n names, store each in a unique_ptr, move into vector
    // TODO: print in reverse order
    return 0;
}`,
            language: "cpp",
            hints: [
              "Create: auto p = make_unique<string>(name); then names.push_back(std::move(p));",
              "Iterate reverse: for (int i = n-1; i >= 0; i--)",
              "Access via *names[i] to dereference the unique_ptr",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic reverse", input: "3\nAlice\nBob\nCarol", expectedOutput: "Carol\nBob\nAlice" },
              { name: "Single name", input: "1\nZed", expectedOutput: "Zed" },
              { name: "Two names", input: "2\nFoo\nBar", expectedOutput: "Bar\nFoo" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "cpp-m3-l2",
          title: "Move Semantics",
          theory: "Move semantics allow transferring resources from one object to another without copying. An rvalue reference (`T&&`) binds to temporary objects or explicitly moved objects. The move constructor and move assignment operator \"steal\" the internals (pointers, handles) from the source, leaving it in a valid but empty state. This is crucial for performance: moving a vector of 10 million elements transfers one pointer instead of copying 10 million values. `std::move()` does not actually move anything — it casts an lvalue to an rvalue reference, enabling the compiler to select move operations.",
          codeExample: `#include <iostream>
#include <vector>
#include <string>
using namespace std;

int main() {
    string s1 = "Hello, World!";
    cout << "Before move: s1 = \\"" << s1 << "\\"\\n";

    string s2 = std::move(s1);
    cout << "After move: s2 = \\"" << s2 << "\\"\\n";
    cout << "After move: s1 = \\"" << s1 << "\\" (moved-from)\\n";

    // Moving vectors
    vector<int> v1 = {1, 2, 3, 4, 5};
    vector<int> v2 = std::move(v1);
    cout << "v2 size: " << v2.size() << ", v1 size: " << v1.size() << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What does `std::move(x)` actually do?",
            options: [
              "It moves the contents of x to a new location in memory",
              "It destroys x and returns a copy",
              "It casts x to an rvalue reference, allowing move constructors/operators to be selected",
              "It swaps x with a default-constructed object",
            ],
            correct: 2,
            explanation: "std::move is just a cast — it converts its argument to an rvalue reference (T&&). This allows the compiler to select move constructors and move assignment operators instead of copy versions. No data is actually moved until the move constructor/operator runs.",
          },
          challenge: {
            description: "Read N strings from stdin. Collect them into a vector<string> using std::move (simulate building a list efficiently). Print the total character count across all strings, then print each string on its own line.",
            starterCode: `#include <iostream>
#include <vector>
#include <string>
using namespace std;

int main() {
    int n;
    cin >> n;
    cin.ignore();
    vector<string> words;
    // TODO: read n strings with getline, move each into the vector
    // TODO: print total character count
    // TODO: print each string on its own line
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use getline(cin, temp) to read, then words.push_back(std::move(temp))",
              "Count characters: sum up each string's .size()",
              "After moving temp into the vector, temp is empty — that is fine",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic strings", input: "3\nhello\nworld\nfoo", expectedOutput: "13\nhello\nworld\nfoo" },
              { name: "Single string", input: "1\ntest", expectedOutput: "4\ntest" },
              { name: "Empty string", input: "2\n\nabc", expectedOutput: "3\n\nabc" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "cpp-m3-l3",
          title: "Templates",
          theory: "Templates let you write type-generic code that the compiler instantiates for each type used. Function templates (`template<typename T> T max(T a, T b)`) and class templates (`template<typename T> class Stack`) avoid duplicating logic for different types. The compiler generates concrete code for each type combination — there is no runtime cost. Templates are the foundation of the STL: `vector<int>`, `map<string, int>`, and `sort` are all templates. Template specialization lets you provide custom implementations for specific types.",
          codeExample: `#include <iostream>
#include <string>
using namespace std;

template<typename T>
T myMax(T a, T b) {
    return (a > b) ? a : b;
}

template<typename T>
class Pair {
    T first, second;
public:
    Pair(T a, T b) : first(a), second(b) {}
    T getFirst() const { return first; }
    T getSecond() const { return second; }
    T getMax() const { return myMax(first, second); }
};

int main() {
    cout << myMax(10, 20) << '\\n';
    cout << myMax(3.14, 2.72) << '\\n';
    cout << myMax(string("abc"), string("xyz")) << '\\n';

    Pair<int> p(42, 17);
    cout << "Max of pair: " << p.getMax() << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "When does the compiler generate code for a template function?",
            options: [
              "At link time, once for all types",
              "At compile time, when the template is first defined",
              "At compile time, for each unique set of template arguments used in the code",
              "At runtime, using type erasure",
            ],
            correct: 2,
            explanation: "Templates are instantiated at compile time. The compiler generates a separate version of the function/class for each unique set of template arguments used. myMax<int> and myMax<double> produce two different compiled functions. This is why template definitions must be in headers.",
          },
          challenge: {
            description: "Write a template function `template<typename T> T arraySum(const T arr[], int n)` that sums n elements. Read N integers, compute the sum. Then read N doubles, compute the sum. Print both sums, each on its own line (doubles with 2 decimal places).",
            starterCode: `#include <iostream>
#include <iomanip>
using namespace std;

// TODO: implement template<typename T> T arraySum(const T arr[], int n)

int main() {
    int n;
    cin >> n;
    int ints[1000];
    for (int i = 0; i < n; i++) cin >> ints[i];
    double dbls[1000];
    for (int i = 0; i < n; i++) cin >> dbls[i];

    cout << arraySum(ints, n) << '\\n';
    cout << fixed << setprecision(2) << arraySum(dbls, n) << '\\n';
    return 0;
}`,
            language: "cpp",
            hints: [
              "Initialize sum as T sum = T(); (zero-initializes for numeric types)",
              "Loop and add each element: sum += arr[i]",
              "The template will be instantiated for both int and double automatically",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic sums", input: "3\n1 2 3\n1.5 2.5 3.5", expectedOutput: "6\n7.50" },
              { name: "Single element", input: "1\n42\n3.14", expectedOutput: "42\n3.14" },
              { name: "Negative values", input: "2\n-5 10\n-1.5 2.5", expectedOutput: "5\n1.00" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "cpp-m3-l4",
          title: "STL Containers (map, set, deque)",
          theory: "The STL provides powerful, well-tested containers beyond vector. `std::map<K,V>` stores sorted key-value pairs in a red-black tree (O(log n) lookup). `std::set<T>` stores unique sorted values. `std::deque<T>` (double-ended queue) supports O(1) insertion/removal at both ends. `unordered_map` and `unordered_set` use hash tables for O(1) average lookup. Choosing the right container is a key engineering decision: maps for lookups, sets for uniqueness, deques for queue/stack patterns. The STL iterator pattern lets algorithms work with any container.",
          codeExample: `#include <iostream>
#include <map>
#include <set>
#include <string>
using namespace std;

int main() {
    // Word frequency counter
    map<string, int> freq;
    string word;
    int n;
    cin >> n;
    for (int i = 0; i < n; i++) {
        cin >> word;
        freq[word]++;
    }

    // Unique words (already sorted by set)
    set<string> unique;
    for (const auto &[w, c] : freq) {
        unique.insert(w);
    }

    cout << "Unique words: " << unique.size() << '\\n';
    for (const auto &[w, c] : freq) {
        cout << w << ": " << c << '\\n';
    }
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What is the time complexity of lookup in `std::map` vs `std::unordered_map`?",
            options: [
              "Both are O(1)",
              "map is O(log n), unordered_map is O(1) average",
              "map is O(1), unordered_map is O(log n)",
              "Both are O(log n)",
            ],
            correct: 1,
            explanation: "std::map uses a balanced binary search tree (red-black tree), giving O(log n) operations but maintaining sorted order. std::unordered_map uses a hash table, giving O(1) average-case lookup but no ordering guarantees. Choose based on whether you need sorted iteration.",
          },
          challenge: {
            description: "Read N words from stdin. Print each unique word and its frequency, sorted alphabetically, in the format 'word count' (one per line). Then print the total number of unique words on the last line.",
            starterCode: `#include <iostream>
#include <map>
#include <string>
using namespace std;

int main() {
    int n;
    cin >> n;
    // TODO: count word frequencies using map
    // TODO: print each word and count, sorted alphabetically
    // TODO: print total unique word count
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use map<string, int> — it automatically sorts keys alphabetically",
              "freq[word]++ creates the entry if it does not exist (default int is 0)",
              "Iterate with: for (const auto &[word, count] : freq)",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic frequency", input: "5\napple banana apple cherry banana", expectedOutput: "apple 2\nbanana 2\ncherry 1\n3" },
              { name: "All unique", input: "3\nfoo bar baz", expectedOutput: "bar 1\nbaz 1\nfoo 1\n3" },
              { name: "All same", input: "4\ntest test test test", expectedOutput: "test 4\n1" },
            ],
          },
          xpReward: 35,
        },
      ],
    },

    // ── Module 4: Advanced Patterns ───────────────────────────────────────
    {
      id: "cpp-m4",
      title: "Advanced Patterns",
      description: "RAII, exception handling, lambdas, and type traits — professional C++ for security tooling.",
      lessons: [
        {
          id: "cpp-m4-l1",
          title: "RAII (Resource Acquisition Is Initialization)",
          theory: "RAII ties resource lifetime to object lifetime: acquire in the constructor, release in the destructor. When the object goes out of scope, cleanup happens automatically — even if an exception is thrown. This pattern eliminates resource leaks by design. Smart pointers are RAII for memory; `std::lock_guard` is RAII for mutexes; `std::fstream` is RAII for file handles. The key insight is that C++ guarantees destructors run when objects leave scope, so if every resource is owned by an RAII wrapper, leaks are structurally impossible. This is C++'s answer to garbage collection — deterministic, zero-overhead cleanup.",
          codeExample: `#include <iostream>
#include <fstream>
#include <string>
using namespace std;

class Timer {
    string label;
public:
    Timer(const string &l) : label(l) {
        cout << "[" << label << "] started\\n";
    }
    ~Timer() {
        cout << "[" << label << "] stopped\\n";
    }
};

void process() {
    Timer t("process");
    cout << "Working...\\n";
    // Timer destructor runs here, even if an exception were thrown
}

int main() {
    process();

    // fstream is RAII — closes automatically
    {
        // Simulating RAII with scope
        Timer t("block");
        cout << "Inside block\\n";
    } // t destroyed here
    cout << "After block\\n";
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What makes RAII superior to manual cleanup (e.g., `finally` blocks or `goto cleanup`)?",
            options: [
              "RAII is faster at runtime",
              "RAII guarantees cleanup at compile time — you cannot forget to release because the destructor runs automatically at scope exit",
              "RAII works with all programming languages",
              "RAII prevents all types of bugs, not just resource leaks",
            ],
            correct: 1,
            explanation: "RAII makes resource cleanup automatic and mandatory. With manual cleanup, a programmer can forget a free() or miss an error path. With RAII, the destructor always runs at scope exit — the compiler enforces it. This eliminates an entire class of bugs by design rather than discipline.",
          },
          challenge: {
            description: "Create an RAII class `Guard` whose constructor prints 'ACQUIRED' and destructor prints 'RELEASED'. Read an integer N. Create a Guard inside a scope block, print numbers 1 to N inside the block, then confirm cleanup happened. Output: ACQUIRED, then numbers 1..N each on a line, then RELEASED.",
            starterCode: `#include <iostream>
using namespace std;

// TODO: implement Guard class (constructor prints ACQUIRED, destructor prints RELEASED)

int main() {
    int n;
    cin >> n;
    {
        // TODO: create Guard, then print 1 to n
    }
    return 0;
}`,
            language: "cpp",
            hints: [
              "Constructor: cout << \"ACQUIRED\" << '\\n';",
              "Destructor: cout << \"RELEASED\" << '\\n';",
              "The Guard object goes out of scope at the closing brace, triggering the destructor",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic RAII", input: "3", expectedOutput: "ACQUIRED\n1\n2\n3\nRELEASED" },
              { name: "Single item", input: "1", expectedOutput: "ACQUIRED\n1\nRELEASED" },
              { name: "Zero items", input: "0", expectedOutput: "ACQUIRED\nRELEASED" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "cpp-m4-l2",
          title: "Exception Handling",
          theory: "C++ uses `try/catch/throw` for structured error handling. When a function encounters an error it cannot handle, it throws an exception that propagates up the call stack until a matching `catch` block is found. If no handler exists, `std::terminate` is called. Exceptions integrate with RAII: stack unwinding destroys all local objects, ensuring cleanup. Use `std::exception` and its derived classes (`std::runtime_error`, `std::invalid_argument`) for typed error handling. Avoid using exceptions for flow control — they are for truly exceptional conditions. In security tools, exceptions prevent the silent error propagation that leads to vulnerabilities.",
          codeExample: `#include <iostream>
#include <stdexcept>
#include <string>
using namespace std;

int safeDivide(int a, int b) {
    if (b == 0) throw runtime_error("division by zero");
    return a / b;
}

int main() {
    int a, b;
    cin >> a >> b;
    try {
        int result = safeDivide(a, b);
        cout << result << '\\n';
    } catch (const runtime_error &e) {
        cout << "Error: " << e.what() << '\\n';
    }
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What happens to local RAII objects when an exception propagates through their scope?",
            options: [
              "They leak — destructors are not called during exception propagation",
              "Their destructors are called during stack unwinding, ensuring proper cleanup",
              "They are moved to a special exception cleanup queue",
              "Only objects in the catch block are destroyed",
            ],
            correct: 1,
            explanation: "During stack unwinding (when an exception propagates), C++ guarantees that destructors of all local objects in exited scopes are called. This is why RAII and exceptions work so well together — cleanup is automatic even on error paths.",
          },
          challenge: {
            description: "Write a function `int parsePositive(const string &s)` that converts a string to a positive integer. Throw `invalid_argument` if the string is not a valid number, and `out_of_range` if the number is negative or zero. Read a string, parse it, and print the result. On error, print the exception message.",
            starterCode: `#include <iostream>
#include <string>
#include <stdexcept>
using namespace std;

// TODO: implement int parsePositive(const string &s)

int main() {
    string input;
    cin >> input;
    try {
        cout << parsePositive(input) << '\\n';
    } catch (const exception &e) {
        cout << e.what() << '\\n';
    }
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use stoi(s) to convert — it throws invalid_argument for non-numeric strings",
              "After converting, check if the result is <= 0 and throw out_of_range",
              "stoi itself throws out_of_range for values exceeding int range",
            ],
            xpReward: 25,
            testCases: [
              { name: "Valid positive", input: "42", expectedOutput: "42" },
              { name: "Negative number", input: "-5", expectedOutput: "not positive" },
              { name: "Not a number", input: "abc", expectedOutput: "stoi" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "cpp-m4-l3",
          title: "Lambda Expressions",
          theory: "Lambdas are anonymous functions defined inline: `[capture](params) -> ret { body }`. The capture clause specifies which variables from the surrounding scope are available: `[=]` captures all by value, `[&]` captures all by reference, `[x, &y]` captures x by value and y by reference. Lambdas are essential for STL algorithms: `std::sort(v.begin(), v.end(), [](int a, int b) { return a > b; })` sorts in descending order. They replace verbose functor classes with concise, readable code. Under the hood, the compiler generates a class with an `operator()` — lambdas are syntactic sugar for callable objects.",
          codeExample: `#include <iostream>
#include <vector>
#include <algorithm>
using namespace std;

int main() {
    vector<int> v = {5, 2, 8, 1, 9, 3};

    // Sort descending with lambda
    sort(v.begin(), v.end(), [](int a, int b) { return a > b; });

    // Filter with lambda
    int threshold = 4;
    auto print_above = [threshold](int x) {
        if (x > threshold) cout << x << ' ';
    };

    for (int x : v) print_above(x);
    cout << '\\n';

    // Lambda with capture-by-reference
    int count = 0;
    for_each(v.begin(), v.end(), [&count](int x) {
        if (x % 2 == 0) count++;
    });
    cout << "Even count: " << count << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What is the difference between `[=]` and `[&]` in a lambda capture?",
            options: [
              "[=] captures all by reference, [&] captures all by value",
              "[=] captures all by value (copies), [&] captures all by reference (aliases)",
              "[=] captures nothing, [&] captures everything",
              "They are identical in behavior",
            ],
            correct: 1,
            explanation: "[=] captures all referenced outer variables by value — the lambda gets copies. [&] captures all by reference — the lambda can read and modify the original variables. Use [=] for safety (no dangling references) and [&] when you need to mutate outer state.",
          },
          challenge: {
            description: "Read N integers. Using `std::sort` with a lambda, sort them by absolute value (ascending). Print the sorted values space-separated.",
            starterCode: `#include <iostream>
#include <vector>
#include <algorithm>
#include <cstdlib>
using namespace std;

int main() {
    int n;
    cin >> n;
    vector<int> v(n);
    for (int i = 0; i < n; i++) cin >> v[i];
    // TODO: sort by absolute value using a lambda comparator
    // TODO: print sorted values space-separated
    return 0;
}`,
            language: "cpp",
            hints: [
              "Lambda comparator: [](int a, int b) { return abs(a) < abs(b); }",
              "Use std::sort(v.begin(), v.end(), lambda)",
              "abs() from <cstdlib> for absolute value",
            ],
            xpReward: 25,
            testCases: [
              { name: "Mixed signs", input: "5\n-3 1 -7 4 -2", expectedOutput: "1 -2 -3 4 -7" },
              { name: "All positive", input: "3\n9 1 5", expectedOutput: "1 5 9" },
              { name: "All negative", input: "3\n-1 -9 -5", expectedOutput: "-1 -5 -9" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "cpp-m4-l4",
          title: "Type Traits & SFINAE Basics",
          theory: "Type traits (from `<type_traits>`) let you query and transform types at compile time. `std::is_integral<T>::value` is true for integer types, `std::is_floating_point<T>::value` for floats, and `std::is_same<T,U>::value` compares types. SFINAE (Substitution Failure Is Not An Error) is a principle where invalid template instantiations are silently discarded rather than causing errors. Using `std::enable_if`, you can enable or disable function overloads based on type properties. This is how the STL provides different implementations for different type categories — and it is the foundation of concepts in C++20.",
          codeExample: `#include <iostream>
#include <type_traits>
using namespace std;

// Only enable for integral types
template<typename T>
typename enable_if<is_integral<T>::value, T>::type
safeAdd(T a, T b) {
    cout << "(integer add) ";
    return a + b;
}

// Only enable for floating point types
template<typename T>
typename enable_if<is_floating_point<T>::value, T>::type
safeAdd(T a, T b) {
    cout << "(float add) ";
    return a + b;
}

int main() {
    cout << safeAdd(3, 4) << '\\n';       // integer version
    cout << safeAdd(1.5, 2.5) << '\\n';   // float version

    // Type trait queries
    cout << "int is integral: " << is_integral<int>::value << '\\n';
    cout << "double is integral: " << is_integral<double>::value << '\\n';
    cout << "int is arithmetic: " << is_arithmetic<int>::value << '\\n';
    return 0;
}`,
          codeLanguage: "cpp",
          quiz: {
            question: "What does SFINAE stand for, and what does it mean in practice?",
            options: [
              "Standard Function Interface for Named Arguments Extension — it extends function syntax",
              "Substitution Failure Is Not An Error — invalid template substitutions are silently ignored, not compilation errors",
              "Static Final Interface for Numeric Abstract Expressions — it optimizes numeric code",
              "Structured Flow Inversion for Asynchronous Nested Execution — it handles async patterns",
            ],
            correct: 1,
            explanation: "SFINAE means that when the compiler tries to instantiate a template and the substitution of template arguments creates invalid code, it does not produce an error — it simply removes that overload from consideration. This enables conditional template overloads based on type properties.",
          },
          challenge: {
            description: "Write a template function `describe<T>()` that returns a string: 'integer' if T is an integral type, 'floating' if T is floating point, 'other' otherwise. Read an int and a double from stdin, print the description of each type and the value, one per line: '<type>: <value>'.",
            starterCode: `#include <iostream>
#include <string>
#include <type_traits>
using namespace std;

// TODO: implement template<typename T> string describe(T val)

int main() {
    int i;
    double d;
    cin >> i >> d;
    cout << describe(i) << '\\n';
    cout << describe(d) << '\\n';
    return 0;
}`,
            language: "cpp",
            hints: [
              "Use if constexpr (C++17) or std::is_integral<T>::value / std::is_floating_point<T>::value",
              "With if constexpr: if constexpr (is_integral<T>::value) return \"integer: \" + to_string(val);",
              "For the 'other' case, you can return \"other\" — it will not be reached for int/double",
            ],
            xpReward: 30,
            testCases: [
              { name: "Int and double", input: "42 3.14", expectedOutput: "integer: 42\nfloating: 3.140000" },
              { name: "Negative values", input: "-1 -2.5", expectedOutput: "integer: -1\nfloating: -2.500000" },
              { name: "Zero values", input: "0 0.0", expectedOutput: "integer: 0\nfloating: 0.000000" },
            ],
          },
          xpReward: 50,
        },
      ],
    },
  ],
};

// ─── SQL Track ──────────────────────────────────────────────────────────────

export const SQL_TRACK: Track = {
  id: "sql",
  language: "SQL",
  icon: "\ud83d\uddc4\ufe0f",
  color: "#336791",
  description: "SQL for database querying, data analysis, and understanding application data layers.",
  vibeContext: "SQL powers application backends, log analysis, and security auditing. Understanding SQL injection requires fluency in SQL itself.",
  modules: [
    // ── Module 1: Query Basics ────────────────────────────────────────────
    {
      id: "sql-m1",
      title: "Query Basics",
      description: "SELECT, WHERE, ORDER BY, aggregates, GROUP BY, and HAVING — the foundation of SQL querying.",
      lessons: [
        {
          id: "sql-m1-l1",
          title: "SELECT & WHERE",
          theory: "SELECT retrieves data from tables. `SELECT *` returns all columns; listing specific columns is preferred for clarity and performance. The WHERE clause filters rows using conditions: `=`, `!=`, `<`, `>`, `LIKE`, `IN`, `BETWEEN`, `IS NULL`. Conditions combine with `AND`, `OR`, and `NOT`. Understanding SELECT/WHERE is also critical for recognizing SQL injection: when user input is concatenated into a WHERE clause without parameterization, attackers can inject `OR 1=1` to bypass authentication or extract data. Always use parameterized queries in real applications.",
          codeExample: `-- Basic SELECT
SELECT name, age FROM users WHERE age >= 18;

-- Multiple conditions
SELECT * FROM logs
WHERE status = 'error'
  AND timestamp > '2024-01-01'
  AND source IN ('auth', 'api');

-- Pattern matching
SELECT username FROM accounts
WHERE email LIKE '%@example.com'
  AND active = 1;

-- NULL handling
SELECT name FROM employees
WHERE department IS NOT NULL;`,
          codeLanguage: "sql",
          quiz: {
            question: "Why does `WHERE column = NULL` not work in SQL?",
            options: [
              "NULL is not a valid value in SQL",
              "NULL represents unknown, so comparisons with = always return unknown (not true); use IS NULL instead",
              "You must use WHERE column == NULL (double equals)",
              "It works fine — this is a common misconception",
            ],
            correct: 1,
            explanation: "In SQL, NULL represents an unknown value. Any comparison with NULL using = returns NULL (unknown), not TRUE or FALSE. The correct syntax is WHERE column IS NULL or WHERE column IS NOT NULL. This three-valued logic (TRUE, FALSE, NULL) is a key SQL concept.",
          },
          challenge: {
            description: "Write a query to select the `name` and `salary` columns from an `employees` table where the `department` is 'Engineering' and the `salary` is greater than 75000. Order results by salary descending.",
            starterCode: `-- Table: employees (id, name, department, salary, hire_date)
-- TODO: Write your SELECT query here
SELECT`,
            language: "sql",
            hints: [
              "SELECT name, salary FROM employees",
              "WHERE department = 'Engineering' AND salary > 75000",
              "ORDER BY salary DESC",
            ],
            xpReward: 15,
          },
          xpReward: 25,
        },
        {
          id: "sql-m1-l2",
          title: "ORDER BY & LIMIT",
          theory: "ORDER BY sorts query results by one or more columns. `ASC` (ascending, the default) sorts A-Z/0-9; `DESC` sorts Z-A/9-0. You can sort by multiple columns: `ORDER BY department ASC, salary DESC` groups by department alphabetically, then sorts salaries within each group highest-first. LIMIT restricts the number of rows returned — essential for pagination and top-N queries. OFFSET skips rows: `LIMIT 10 OFFSET 20` returns rows 21-30. In security auditing, ORDER BY with LIMIT is how you find the most recent login attempts, highest-privilege accounts, or most active attack sources.",
          codeExample: `-- Top 5 highest-paid employees
SELECT name, salary
FROM employees
ORDER BY salary DESC
LIMIT 5;

-- Pagination: page 3 with 10 rows per page
SELECT * FROM logs
ORDER BY timestamp DESC
LIMIT 10 OFFSET 20;

-- Multi-column sort
SELECT name, department, salary
FROM employees
ORDER BY department ASC, salary DESC;`,
          codeLanguage: "sql",
          quiz: {
            question: "What does `ORDER BY salary DESC LIMIT 1` return?",
            options: [
              "The employee with the lowest salary",
              "The first employee inserted into the table",
              "The employee with the highest salary (single row)",
              "All employees sorted by salary descending",
            ],
            correct: 2,
            explanation: "ORDER BY salary DESC sorts from highest to lowest salary. LIMIT 1 returns only the first row of that sorted result — the employee with the highest salary. This is the standard pattern for finding maximum/minimum rows.",
          },
          challenge: {
            description: "Write a query to find the 3 most recently hired employees from the `employees` table. Select their `name` and `hire_date`, ordered by `hire_date` descending.",
            starterCode: `-- Table: employees (id, name, department, salary, hire_date)
-- TODO: Find the 3 most recently hired employees
SELECT`,
            language: "sql",
            hints: [
              "SELECT name, hire_date FROM employees",
              "ORDER BY hire_date DESC",
              "LIMIT 3",
            ],
            xpReward: 15,
          },
          xpReward: 25,
        },
        {
          id: "sql-m1-l3",
          title: "Aggregate Functions",
          theory: "Aggregate functions compute a single value from a set of rows: `COUNT(*)` counts rows, `SUM(col)` totals values, `AVG(col)` averages, `MAX(col)` and `MIN(col)` find extremes. `COUNT(col)` counts non-NULL values in a column, while `COUNT(*)` counts all rows including NULLs. `COUNT(DISTINCT col)` counts unique values. Aggregates collapse multiple rows into one result unless paired with GROUP BY. In security monitoring, aggregates help identify patterns: `COUNT(*)` of failed logins per IP, `AVG` response time for anomaly detection, `MAX` privilege level per user for access auditing.",
          codeExample: `-- Basic aggregates
SELECT
    COUNT(*) AS total_employees,
    AVG(salary) AS avg_salary,
    MAX(salary) AS max_salary,
    MIN(salary) AS min_salary,
    SUM(salary) AS total_payroll
FROM employees;

-- Count distinct departments
SELECT COUNT(DISTINCT department) AS dept_count
FROM employees;

-- Count non-null emails
SELECT COUNT(email) AS has_email
FROM employees;`,
          codeLanguage: "sql",
          quiz: {
            question: "What is the difference between `COUNT(*)` and `COUNT(column_name)`?",
            options: [
              "No difference — they always return the same number",
              "COUNT(*) counts all rows; COUNT(column_name) counts only rows where that column is not NULL",
              "COUNT(*) is slower because it reads all columns",
              "COUNT(column_name) counts unique values only",
            ],
            correct: 1,
            explanation: "COUNT(*) counts every row regardless of NULL values. COUNT(column_name) counts only rows where that specific column has a non-NULL value. If a column has NULLs, COUNT(column_name) will be less than COUNT(*). COUNT(DISTINCT col) counts unique non-NULL values.",
          },
          challenge: {
            description: "Write a query on the `orders` table that returns: total number of orders, total revenue (sum of `amount`), average order amount (rounded to 2 decimal places), and the maximum single order amount. Alias them as `total_orders`, `total_revenue`, `avg_order`, and `max_order`.",
            starterCode: `-- Table: orders (id, customer_id, amount, order_date, status)
-- TODO: Write aggregate query
SELECT`,
            language: "sql",
            hints: [
              "Use COUNT(*) AS total_orders",
              "Use ROUND(AVG(amount), 2) AS avg_order",
              "SUM(amount) AS total_revenue, MAX(amount) AS max_order",
            ],
            xpReward: 15,
          },
          xpReward: 25,
        },
        {
          id: "sql-m1-l4",
          title: "GROUP BY & HAVING",
          theory: "GROUP BY partitions rows into groups based on column values, then applies aggregate functions to each group separately. `SELECT department, COUNT(*) FROM employees GROUP BY department` counts employees per department. HAVING filters groups after aggregation (WHERE filters rows before). A common mistake: using WHERE with aggregates — `WHERE COUNT(*) > 5` is invalid; use `HAVING COUNT(*) > 5`. The execution order is: FROM -> WHERE -> GROUP BY -> HAVING -> SELECT -> ORDER BY -> LIMIT. Understanding this order is key to writing correct queries and essential for constructing SQL injection payloads that exploit GROUP BY/HAVING clauses.",
          codeExample: `-- Count per department
SELECT department, COUNT(*) AS emp_count
FROM employees
GROUP BY department
ORDER BY emp_count DESC;

-- Departments with average salary > 80000
SELECT department, AVG(salary) AS avg_sal
FROM employees
GROUP BY department
HAVING AVG(salary) > 80000;

-- Combined: filter rows first, then groups
SELECT department, COUNT(*) AS senior_count
FROM employees
WHERE hire_date < '2020-01-01'
GROUP BY department
HAVING COUNT(*) >= 3;`,
          codeLanguage: "sql",
          quiz: {
            question: "What is the correct SQL execution order?",
            options: [
              "SELECT -> FROM -> WHERE -> GROUP BY -> HAVING -> ORDER BY",
              "FROM -> WHERE -> GROUP BY -> HAVING -> SELECT -> ORDER BY",
              "FROM -> SELECT -> WHERE -> GROUP BY -> HAVING -> ORDER BY",
              "SELECT -> FROM -> GROUP BY -> WHERE -> HAVING -> ORDER BY",
            ],
            correct: 1,
            explanation: "SQL's logical execution order is: FROM (identify tables) -> WHERE (filter rows) -> GROUP BY (form groups) -> HAVING (filter groups) -> SELECT (choose columns) -> ORDER BY (sort). This is why you cannot use column aliases from SELECT in WHERE, but you can in ORDER BY.",
          },
          challenge: {
            description: "Write a query on the `orders` table: for each `customer_id`, find the number of orders and total amount spent. Only include customers who have placed more than 2 orders. Order by total amount descending. Alias columns as `customer_id`, `order_count`, `total_spent`.",
            starterCode: `-- Table: orders (id, customer_id, amount, order_date, status)
-- TODO: Group orders by customer, filter those with > 2 orders
SELECT`,
            language: "sql",
            hints: [
              "GROUP BY customer_id",
              "HAVING COUNT(*) > 2",
              "SELECT customer_id, COUNT(*) AS order_count, SUM(amount) AS total_spent",
            ],
            xpReward: 20,
          },
          xpReward: 25,
        },
        {
          id: "sql-m1-l5",
          title: "DISTINCT & Expressions",
          theory: "DISTINCT eliminates duplicate rows from results. `SELECT DISTINCT department FROM employees` returns each department name once. Expressions in SELECT let you compute values: arithmetic (`salary * 1.1`), string concatenation (`first_name || ' ' || last_name` in SQLite/Postgres), conditional logic (`CASE WHEN ... THEN ... ELSE ... END`), and type casting. The CASE expression is SQL's if-else: it lets you categorize, transform, and label data inline. Computed columns are essential for reporting — turning raw data into meaningful categories like risk levels, status labels, or priority tiers.",
          codeExample: `-- Unique departments
SELECT DISTINCT department FROM employees;

-- Computed columns
SELECT
    name,
    salary,
    salary * 12 AS annual_salary,
    CASE
        WHEN salary > 100000 THEN 'Senior'
        WHEN salary > 60000 THEN 'Mid'
        ELSE 'Junior'
    END AS level
FROM employees;

-- String expressions (SQLite)
SELECT first_name || ' ' || last_name AS full_name
FROM employees;`,
          codeLanguage: "sql",
          quiz: {
            question: "What does the CASE expression do in SQL?",
            options: [
              "It changes the case (upper/lower) of text values",
              "It provides conditional logic — returning different values based on conditions, like an if-else",
              "It creates a new table case for testing",
              "It enables case-sensitive comparisons",
            ],
            correct: 1,
            explanation: "CASE WHEN condition THEN value ELSE default END evaluates conditions in order and returns the value for the first true condition. It is SQL's equivalent of if-else chains and is used for categorization, data transformation, and conditional aggregation.",
          },
          challenge: {
            description: "Write a query that selects `name`, `salary`, and a computed column `tax_bracket`: 'high' if salary > 100000, 'medium' if salary > 50000, 'low' otherwise. Alias it as `tax_bracket`. Order by salary descending.",
            starterCode: `-- Table: employees (id, name, department, salary, hire_date)
-- TODO: Select name, salary, and a CASE-based tax_bracket
SELECT`,
            language: "sql",
            hints: [
              "Use CASE WHEN salary > 100000 THEN 'high' ...",
              "WHEN salary > 50000 THEN 'medium'",
              "ELSE 'low' END AS tax_bracket",
            ],
            xpReward: 15,
          },
          xpReward: 25,
        },
      ],
    },

    // ── Module 2: Joins & Subqueries ──────────────────────────────────────
    {
      id: "sql-m2",
      title: "Joins & Subqueries",
      description: "INNER JOIN, LEFT/RIGHT JOIN, subqueries, and set operations — combining data from multiple sources.",
      lessons: [
        {
          id: "sql-m2-l1",
          title: "INNER JOIN",
          theory: "INNER JOIN combines rows from two tables where a condition is met (typically matching keys). Only rows with matches in BOTH tables appear in the result — unmatched rows from either side are excluded. The syntax is `SELECT ... FROM table_a INNER JOIN table_b ON table_a.key = table_b.key`. Understanding joins is essential for navigating relational databases — most real data is spread across normalized tables. In security work, joins help correlate events: joining login logs with user accounts to find compromised credentials, or joining network flows with known threat indicators.",
          codeExample: `-- Join employees with departments
SELECT e.name, e.salary, d.dept_name, d.location
FROM employees e
INNER JOIN departments d ON e.department_id = d.id;

-- Join with condition
SELECT o.id, c.name, o.amount
FROM orders o
INNER JOIN customers c ON o.customer_id = c.id
WHERE o.amount > 100
ORDER BY o.amount DESC;

-- Multi-table join
SELECT e.name, d.dept_name, p.project_name
FROM employees e
INNER JOIN departments d ON e.department_id = d.id
INNER JOIN projects p ON e.id = p.lead_id;`,
          codeLanguage: "sql",
          quiz: {
            question: "What happens to rows that have no match in an INNER JOIN?",
            options: [
              "They appear with NULL values for the missing columns",
              "They are excluded from the result entirely",
              "They appear with default values (0, empty string)",
              "They cause an error",
            ],
            correct: 1,
            explanation: "INNER JOIN only returns rows where the join condition is satisfied in both tables. If an employee has no matching department (or vice versa), that row is excluded from the result. Use LEFT/RIGHT JOIN to include unmatched rows.",
          },
          challenge: {
            description: "Write a query joining `orders` and `customers` tables. Select the customer's `name`, the order `amount`, and `order_date`. Only include orders over $50. Order by order_date descending.",
            starterCode: `-- Tables: orders (id, customer_id, amount, order_date)
--         customers (id, name, email)
-- TODO: Join orders with customers, filter amount > 50
SELECT`,
            language: "sql",
            hints: [
              "FROM orders o INNER JOIN customers c ON o.customer_id = c.id",
              "SELECT c.name, o.amount, o.order_date",
              "WHERE o.amount > 50 ORDER BY o.order_date DESC",
            ],
            xpReward: 20,
          },
          xpReward: 35,
        },
        {
          id: "sql-m2-l2",
          title: "LEFT & RIGHT JOIN",
          theory: "LEFT JOIN returns all rows from the left table, plus matching rows from the right table. When there is no match, the right table's columns are NULL. RIGHT JOIN is the mirror — all rows from the right table are preserved. In practice, LEFT JOIN is far more common. The key use case is finding what is MISSING: `LEFT JOIN ... WHERE right.id IS NULL` finds left-side rows with no match — employees without departments, users without orders, or hosts without recent vulnerability scans. This anti-join pattern is one of the most useful in SQL and is critical for gap analysis in security auditing.",
          codeExample: `-- All employees, including those with no department
SELECT e.name, d.dept_name
FROM employees e
LEFT JOIN departments d ON e.department_id = d.id;

-- Anti-join: find employees with NO orders
SELECT e.name
FROM employees e
LEFT JOIN orders o ON e.id = o.employee_id
WHERE o.id IS NULL;

-- Customers and their order count (including 0-order customers)
SELECT c.name, COUNT(o.id) AS order_count
FROM customers c
LEFT JOIN orders o ON c.id = o.customer_id
GROUP BY c.id, c.name;`,
          codeLanguage: "sql",
          quiz: {
            question: "How do you find all customers who have never placed an order?",
            options: [
              "SELECT * FROM customers WHERE orders = 0",
              "SELECT * FROM customers c LEFT JOIN orders o ON c.id = o.customer_id WHERE o.id IS NULL",
              "SELECT * FROM customers INNER JOIN orders ON customer_id WHERE count = 0",
              "SELECT * FROM customers MINUS orders",
            ],
            correct: 1,
            explanation: "LEFT JOIN preserves all customers. For those with no matching orders, order columns are NULL. The WHERE o.id IS NULL filter keeps only the unmatched customers. This 'anti-join' pattern is the standard way to find missing relationships in SQL.",
          },
          challenge: {
            description: "Write a query that lists ALL customers and their total spending. Customers who have never ordered should show 0 as their total. Select `name` and `total_spent`. Use COALESCE to convert NULL sums to 0. Order by total_spent descending.",
            starterCode: `-- Tables: customers (id, name, email)
--         orders (id, customer_id, amount, order_date)
-- TODO: LEFT JOIN to include all customers, even those with no orders
SELECT`,
            language: "sql",
            hints: [
              "LEFT JOIN orders o ON c.id = o.customer_id",
              "COALESCE(SUM(o.amount), 0) AS total_spent",
              "GROUP BY c.id, c.name",
            ],
            xpReward: 20,
          },
          xpReward: 35,
        },
        {
          id: "sql-m2-l3",
          title: "Subqueries",
          theory: "A subquery is a query nested inside another query. Scalar subqueries return one value and can appear in SELECT or WHERE: `WHERE salary > (SELECT AVG(salary) FROM employees)`. Table subqueries return multiple rows and are used with `IN`, `EXISTS`, `ANY`, or `ALL`. Correlated subqueries reference the outer query and execute once per outer row — they are powerful but can be slow. EXISTS is particularly efficient: `WHERE EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)` checks for existence without returning data. Understanding subqueries is key to complex data analysis and to understanding SQL injection techniques that extract data via nested queries.",
          codeExample: `-- Scalar subquery: employees earning above average
SELECT name, salary
FROM employees
WHERE salary > (SELECT AVG(salary) FROM employees);

-- IN subquery: employees in large departments
SELECT name FROM employees
WHERE department_id IN (
    SELECT id FROM departments WHERE size > 50
);

-- Correlated subquery: employees earning more than their department average
SELECT e.name, e.salary, e.department_id
FROM employees e
WHERE e.salary > (
    SELECT AVG(e2.salary)
    FROM employees e2
    WHERE e2.department_id = e.department_id
);

-- EXISTS: customers who have placed orders
SELECT c.name FROM customers c
WHERE EXISTS (
    SELECT 1 FROM orders o WHERE o.customer_id = c.id
);`,
          codeLanguage: "sql",
          quiz: {
            question: "What is the difference between a regular subquery and a correlated subquery?",
            options: [
              "Regular subqueries are faster; correlated subqueries are more accurate",
              "A correlated subquery references columns from the outer query and re-executes for each outer row; a regular subquery runs once independently",
              "Correlated subqueries can only be used in WHERE clauses",
              "There is no practical difference — they are the same thing",
            ],
            correct: 1,
            explanation: "A regular subquery is independent — it runs once and its result is reused. A correlated subquery references the outer query's current row, so it must re-execute for each outer row. This makes correlated subqueries more flexible but potentially slower for large datasets.",
          },
          challenge: {
            description: "Write a query to find all employees whose salary is above the average salary of their own department. Select `name`, `department`, and `salary`. Order by salary descending. (Use a correlated subquery.)",
            starterCode: `-- Table: employees (id, name, department, salary)
-- TODO: Find employees earning above their department's average
SELECT`,
            language: "sql",
            hints: [
              "WHERE e.salary > (SELECT AVG(e2.salary) FROM employees e2 WHERE e2.department = e.department)",
              "Alias the outer table as e and the inner as e2",
              "ORDER BY e.salary DESC",
            ],
            xpReward: 25,
          },
          xpReward: 35,
        },
        {
          id: "sql-m2-l4",
          title: "UNION & Set Operations",
          theory: "Set operations combine results from multiple queries. `UNION` merges results and removes duplicates; `UNION ALL` keeps duplicates (faster). `INTERSECT` returns rows present in both results. `EXCEPT` (or `MINUS` in Oracle) returns rows in the first result but not the second. All set operations require the same number of columns with compatible types. UNION is common for combining data from similar tables (e.g., logs from different sources) or building composite result sets. In SQL injection, UNION-based attacks append a second query to extract data from different tables — understanding UNION is essential for both attacking and defending.",
          codeExample: `-- Combine active and archived orders
SELECT id, customer_id, amount, 'active' AS source
FROM orders
UNION ALL
SELECT id, customer_id, amount, 'archive' AS source
FROM archived_orders;

-- Customers who are also employees (INTERSECT)
SELECT name FROM customers
INTERSECT
SELECT name FROM employees;

-- Customers who are NOT employees (EXCEPT)
SELECT name FROM customers
EXCEPT
SELECT name FROM employees;`,
          codeLanguage: "sql",
          quiz: {
            question: "What is the key requirement for using UNION between two queries?",
            options: [
              "Both queries must reference the same table",
              "Both queries must return the same number of columns with compatible types",
              "Both queries must have the same WHERE clause",
              "The tables must have a foreign key relationship",
            ],
            correct: 1,
            explanation: "UNION requires both SELECT statements to produce the same number of columns, and corresponding columns must have compatible data types. The column names come from the first query. The tables themselves can be completely unrelated — only the result shapes must match.",
          },
          challenge: {
            description: "Write a query that combines all `name` values from both `employees` and `customers` tables into a single list of unique names. Add a column `source` that says 'employee' or 'customer'. Order alphabetically by name.",
            starterCode: `-- Tables: employees (id, name, department, salary)
--         customers (id, name, email)
-- TODO: UNION employees and customers with a source label
SELECT`,
            language: "sql",
            hints: [
              "SELECT name, 'employee' AS source FROM employees",
              "UNION to remove duplicates (or UNION ALL to keep them)",
              "ORDER BY name ASC at the end (after the UNION)",
            ],
            xpReward: 20,
          },
          xpReward: 35,
        },
      ],
    },

    // ── Module 3: Data Manipulation & Design ──────────────────────────────
    {
      id: "sql-m3",
      title: "Data Manipulation & Design",
      description: "INSERT, UPDATE, DELETE, table creation, constraints, indexes, and transactions — building and managing databases.",
      lessons: [
        {
          id: "sql-m3-l1",
          title: "INSERT, UPDATE, DELETE",
          theory: "Data manipulation language (DML) modifies table contents. `INSERT INTO table (cols) VALUES (vals)` adds rows. `UPDATE table SET col = val WHERE condition` modifies existing rows — always use a WHERE clause or you update every row. `DELETE FROM table WHERE condition` removes rows — again, always use WHERE. These operations are permanent unless wrapped in a transaction. In security contexts, understanding DML is critical for SQL injection defense: an attacker who can inject into an UPDATE or DELETE statement can modify or destroy data. The classic `'; DROP TABLE users; --` injection targets DML/DDL execution.",
          codeExample: `-- Insert a new employee
INSERT INTO employees (name, department, salary, hire_date)
VALUES ('Alice', 'Engineering', 95000, '2024-03-15');

-- Insert multiple rows
INSERT INTO employees (name, department, salary) VALUES
    ('Bob', 'Sales', 65000),
    ('Carol', 'Engineering', 105000);

-- Update salary for Engineering
UPDATE employees
SET salary = salary * 1.10
WHERE department = 'Engineering';

-- Delete inactive accounts
DELETE FROM accounts
WHERE last_login < '2023-01-01'
  AND status = 'inactive';`,
          codeLanguage: "sql",
          quiz: {
            question: "What happens if you execute `DELETE FROM employees;` without a WHERE clause?",
            options: [
              "It deletes the table structure",
              "It deletes ALL rows from the table (the table structure remains)",
              "It does nothing — WHERE is required",
              "It marks all rows as deleted but keeps them recoverable",
            ],
            correct: 1,
            explanation: "DELETE without WHERE removes every row from the table. The table structure, indexes, and constraints remain — only the data is gone. This is different from DROP TABLE (removes the table entirely) and TRUNCATE (faster bulk delete that resets auto-increment). Always double-check your WHERE clause before executing DELETE or UPDATE.",
          },
          challenge: {
            description: "Write three SQL statements: (1) INSERT a new employee 'Diana' in 'Marketing' with salary 72000 and hire_date '2024-06-01'. (2) UPDATE all 'Sales' employees to have a 5% raise. (3) DELETE all employees whose salary is below 40000.",
            starterCode: `-- Table: employees (id INTEGER PRIMARY KEY, name TEXT, department TEXT, salary REAL, hire_date TEXT)
-- TODO: 1. INSERT Diana
-- TODO: 2. UPDATE Sales salaries by 5%
-- TODO: 3. DELETE employees with salary < 40000`,
            language: "sql",
            hints: [
              "INSERT INTO employees (name, department, salary, hire_date) VALUES ('Diana', 'Marketing', 72000, '2024-06-01');",
              "UPDATE employees SET salary = salary * 1.05 WHERE department = 'Sales';",
              "DELETE FROM employees WHERE salary < 40000;",
            ],
            xpReward: 20,
          },
          xpReward: 35,
        },
        {
          id: "sql-m3-l2",
          title: "CREATE TABLE & Constraints",
          theory: "Data definition language (DDL) creates and modifies database structure. `CREATE TABLE` defines a table with columns, types, and constraints. Key constraints: `PRIMARY KEY` (unique identifier, never NULL), `NOT NULL` (value required), `UNIQUE` (no duplicates), `DEFAULT` (fallback value), `CHECK` (validation rule), `FOREIGN KEY` (referential integrity — ensures relationships between tables are valid). Good schema design prevents data corruption at the database level rather than relying on application code. In security, understanding schemas helps identify attack surfaces: which columns accept user input, which foreign keys can be violated, and where injection could bypass constraints.",
          codeExample: `-- Create a table with constraints
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT DEFAULT 'user' CHECK(role IN ('admin', 'user', 'guest')),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Table with foreign key
CREATE TABLE orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    amount REAL NOT NULL CHECK(amount > 0),
    status TEXT DEFAULT 'pending',
    FOREIGN KEY (user_id) REFERENCES users(id)
);`,
          codeLanguage: "sql",
          quiz: {
            question: "What does a FOREIGN KEY constraint enforce?",
            options: [
              "It ensures the column value is unique across the table",
              "It ensures the value exists in the referenced table's column, maintaining referential integrity",
              "It automatically deletes related rows when the parent is deleted",
              "It encrypts the column data for security",
            ],
            correct: 1,
            explanation: "A FOREIGN KEY ensures that every value in the constrained column exists as a PRIMARY KEY (or UNIQUE value) in the referenced table. This prevents orphaned records — you cannot insert an order with a user_id that does not exist in the users table. CASCADE options can optionally auto-delete or auto-update related rows.",
          },
          challenge: {
            description: "Write a CREATE TABLE statement for a `products` table: `id` (integer primary key auto-increment), `name` (text, not null, unique), `price` (real, not null, must be > 0), `category` (text, default 'general'), `in_stock` (integer, default 1, check must be 0 or 1).",
            starterCode: `-- TODO: Create the products table with all specified constraints
CREATE TABLE`,
            language: "sql",
            hints: [
              "id INTEGER PRIMARY KEY AUTOINCREMENT",
              "price REAL NOT NULL CHECK(price > 0)",
              "in_stock INTEGER DEFAULT 1 CHECK(in_stock IN (0, 1))",
            ],
            xpReward: 20,
          },
          xpReward: 35,
        },
        {
          id: "sql-m3-l3",
          title: "Indexes & Performance",
          theory: "An index is a data structure (typically a B-tree) that speeds up lookups on specific columns. `CREATE INDEX idx_name ON table(column)` creates an index. Without an index, queries do a full table scan (O(n)). With an index, lookups are O(log n). However, indexes have costs: they consume disk space and slow down INSERT/UPDATE/DELETE because the index must be updated too. Index the columns you query frequently in WHERE, JOIN, and ORDER BY clauses. Composite indexes (`ON table(col1, col2)`) support queries on (col1) or (col1, col2) but NOT (col2) alone — column order matters. Over-indexing is as bad as under-indexing.",
          codeExample: `-- Single column index
CREATE INDEX idx_employees_department
ON employees(department);

-- Composite index for common query pattern
CREATE INDEX idx_orders_customer_date
ON orders(customer_id, order_date);

-- Unique index (also enforces uniqueness)
CREATE UNIQUE INDEX idx_users_email
ON users(email);

-- Check if an index is being used (SQLite)
EXPLAIN QUERY PLAN
SELECT * FROM employees WHERE department = 'Engineering';`,
          codeLanguage: "sql",
          quiz: {
            question: "Given a composite index `ON orders(customer_id, order_date)`, which query can use this index efficiently?",
            options: [
              "SELECT * FROM orders WHERE order_date = '2024-01-01' (only second column)",
              "SELECT * FROM orders WHERE customer_id = 5 AND order_date > '2024-01-01' (both columns, left-to-right)",
              "SELECT * FROM orders WHERE order_date > '2024-01-01' AND customer_id = 5 (reversed order)",
              "Both B and C — the optimizer can reorder conditions to match the index",
            ],
            correct: 3,
            explanation: "Modern query optimizers reorder WHERE conditions to match available indexes. Both B and C can use the composite index because the optimizer recognizes that customer_id should be checked first. However, a query on only order_date (A) cannot use this index efficiently because it skips the first column.",
          },
          challenge: {
            description: "Write SQL to: (1) Create an index on the `orders` table for the `customer_id` column. (2) Create a composite index on `orders` for `status` and `order_date`. (3) Create a unique index on `users` for the `email` column.",
            starterCode: `-- Tables: orders (id, customer_id, amount, order_date, status)
--         users (id, username, email, password_hash)
-- TODO: Create three indexes`,
            language: "sql",
            hints: [
              "CREATE INDEX idx_orders_customer ON orders(customer_id);",
              "CREATE INDEX idx_orders_status_date ON orders(status, order_date);",
              "CREATE UNIQUE INDEX idx_users_email ON users(email);",
            ],
            xpReward: 20,
          },
          xpReward: 35,
        },
        {
          id: "sql-m3-l4",
          title: "Transactions & ACID",
          theory: "A transaction groups multiple SQL statements into an atomic unit: either ALL succeed or NONE take effect. `BEGIN` starts a transaction, `COMMIT` saves changes, `ROLLBACK` undoes everything since BEGIN. ACID properties: Atomicity (all or nothing), Consistency (constraints always hold), Isolation (concurrent transactions do not interfere), Durability (committed data survives crashes). Transactions prevent partial updates that leave data in an inconsistent state — like transferring money where the debit succeeds but the credit fails. In security, understanding transactions matters for race conditions: TOCTOU (time-of-check-to-time-of-use) bugs exploit the gap between checking permissions and performing actions.",
          codeExample: `-- Bank transfer: atomic operation
BEGIN TRANSACTION;

UPDATE accounts SET balance = balance - 500
WHERE account_id = 1001;

UPDATE accounts SET balance = balance + 500
WHERE account_id = 1002;

-- Only commit if both updates succeeded
COMMIT;

-- If something went wrong:
-- ROLLBACK;

-- Transfer with validation
BEGIN TRANSACTION;

-- Check balance first
SELECT balance FROM accounts WHERE account_id = 1001;
-- If balance >= 500, proceed:
UPDATE accounts SET balance = balance - 500 WHERE account_id = 1001;
UPDATE accounts SET balance = balance + 500 WHERE account_id = 1002;
INSERT INTO transfers (from_id, to_id, amount) VALUES (1001, 1002, 500);

COMMIT;`,
          codeLanguage: "sql",
          quiz: {
            question: "What does Atomicity in ACID mean?",
            options: [
              "Operations execute as fast as possible (atomic speed)",
              "Each operation affects only a single row",
              "A transaction is all-or-nothing — either all statements succeed or none take effect",
              "Operations cannot be divided into smaller operations",
            ],
            correct: 2,
            explanation: "Atomicity means a transaction is indivisible. If any statement in the transaction fails, all changes are rolled back — the database looks as if the transaction never started. This prevents partial updates that leave data in an inconsistent state (e.g., money debited but never credited).",
          },
          challenge: {
            description: "Write a transaction that: (1) Inserts a new order for customer 1 with amount 250. (2) Updates the customer's `total_spent` in the `customers` table by adding 250. (3) Inserts a record into `audit_log` with action 'new_order'. Wrap everything in BEGIN/COMMIT.",
            starterCode: `-- Tables: orders (id, customer_id, amount, order_date)
--         customers (id, name, total_spent)
--         audit_log (id, action, timestamp)
-- TODO: Write a transaction with 3 operations`,
            language: "sql",
            hints: [
              "BEGIN TRANSACTION;",
              "INSERT INTO orders (customer_id, amount, order_date) VALUES (1, 250, date('now'));",
              "UPDATE customers SET total_spent = total_spent + 250 WHERE id = 1;",
            ],
            xpReward: 25,
          },
          xpReward: 35,
        },
      ],
    },
  ],
};
