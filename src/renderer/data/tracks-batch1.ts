import type { Track } from './courseData';

// ─────────────────────────────────────────────────
//  GO TRACK
// ─────────────────────────────────────────────────
export const GO_TRACK: Track = {
  id: "go",
  language: "Go",
  icon: "\ud83d\udc39",
  color: "#00ADD8",
  description: "Go for systems programming, networking, and security tools.",
  vibeContext: "Go powers Vibe's file sync (grip) and web proxy (pry) tools.",
  modules: [
    // ── Module 1: Go Basics ──
    {
      id: "go-m1",
      title: "Go Basics",
      description: "Variables, control flow, functions, and package organization — the foundation for every Go program.",
      lessons: [
        {
          id: "go-m1-l1",
          title: "Variables & Types",
          theory: "Go is statically typed, but the `:=` short declaration operator lets you skip explicit type annotations when the compiler can infer the type. Every variable has a zero value (0 for ints, \"\" for strings, false for bools) which eliminates uninitialized-variable bugs that plague C code. This matters in security tools because you never accidentally send a garbage value over the wire. The `var` keyword is used for package-level declarations or when you need to specify a type explicitly.",
          codeExample: `package main

import "fmt"

func main() {
    // Short declaration — type inferred
    name := "gopher"
    port := 8080
    verbose := true

    // Explicit type
    var timeout int64 = 30

    fmt.Println(name, port, verbose, timeout)
}`,
          codeLanguage: "go",
          quiz: {
            question: "What is the zero value of a string variable in Go?",
            options: [
              "nil",
              "undefined",
              "\"\" (empty string)",
              "0",
            ],
            correct: 2,
            explanation: "In Go, the zero value for strings is the empty string \"\". Unlike languages with null/nil strings, Go strings are always valid values.",
          },
          challenge: {
            description: "Read a single line from stdin containing a name and an age separated by a space (e.g. \"Alice 30\"). Print \"Name: <name>, Age: <age>\" to stdout.",
            starterCode: `package main

import (
    "fmt"
)

func main() {
    var name string
    var age int
    // TODO: read name and age from stdin using fmt.Scan
    // TODO: print in the format "Name: <name>, Age: <age>"
}`,
            language: "go",
            hints: [
              "Use fmt.Scan(&name, &age) to read space-separated values from stdin",
              "Use fmt.Printf for formatted output with the exact format string",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic input", input: "Alice 30", expectedOutput: "Name: Alice, Age: 30" },
              { name: "Single char name", input: "X 1", expectedOutput: "Name: X, Age: 1" },
              { name: "Large age", input: "Bob 999", expectedOutput: "Name: Bob, Age: 999" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "go-m1-l2",
          title: "Control Flow",
          theory: "Go simplifies control flow compared to C-family languages: no parentheses around conditions, and braces are always required. The `for` keyword is the only loop — there is no `while` or `do-while`. A bare `for {}` is an infinite loop, `for condition {}` acts as while, and `for i := 0; i < n; i++ {}` is the classic three-part form. The `switch` statement does not fall through by default, which prevents an entire class of bugs. Range-based iteration with `for i, v := range collection` is idiomatic for slices and maps.",
          codeExample: `package main

import "fmt"

func main() {
    // Classic for loop
    for i := 0; i < 5; i++ {
        fmt.Println(i)
    }

    // While-style loop
    n := 10
    for n > 1 {
        if n%2 == 0 {
            n /= 2
        } else {
            n = n*3 + 1
        }
        fmt.Println(n)
    }

    // Switch with no fallthrough
    day := "monday"
    switch day {
    case "monday", "tuesday", "wednesday", "thursday", "friday":
        fmt.Println("weekday")
    default:
        fmt.Println("weekend")
    }
}`,
          codeLanguage: "go",
          quiz: {
            question: "Which keyword does Go use for ALL loops (classic for, while-style, infinite)?",
            options: [
              "loop",
              "while",
              "for",
              "repeat",
            ],
            correct: 2,
            explanation: "Go uses only the 'for' keyword for all loop constructs. 'for {}' is infinite, 'for cond {}' is while-style, and 'for init; cond; post {}' is the classic form.",
          },
          challenge: {
            description: "Read an integer N from stdin. Print all numbers from 1 to N, but for multiples of 3 print \"Fizz\", for multiples of 5 print \"Buzz\", and for multiples of both print \"FizzBuzz\". Each output on its own line.",
            starterCode: `package main

import "fmt"

func main() {
    var n int
    fmt.Scan(&n)
    // TODO: loop from 1 to n
    // TODO: print FizzBuzz / Fizz / Buzz / number
}`,
            language: "go",
            hints: [
              "Check divisible-by-15 first (both 3 and 5), then by 3, then by 5, else print the number",
              "Use fmt.Println for each line of output",
            ],
            xpReward: 15,
            testCases: [
              { name: "Up to 5", input: "5", expectedOutput: "1\n2\nFizz\n4\nBuzz" },
              { name: "Up to 15", input: "15", expectedOutput: "1\n2\nFizz\n4\nBuzz\nFizz\n7\n8\nFizz\nBuzz\n11\nFizz\n13\n14\nFizzBuzz" },
              { name: "Single element", input: "1", expectedOutput: "1" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "go-m1-l3",
          title: "Functions & Multiple Returns",
          theory: "Go functions can return multiple values, which is the foundation of Go's error handling pattern. Instead of throwing exceptions, Go functions return (result, error) pairs. The caller checks if err != nil before using the result. This makes error paths explicit and impossible to accidentally ignore (the compiler warns about unused variables). Named return values let you document what each return position means and enable 'naked returns', though naked returns should be used sparingly for readability.",
          codeExample: `package main

import (
    "fmt"
    "strconv"
)

// Multiple return values
func divide(a, b float64) (float64, error) {
    if b == 0 {
        return 0, fmt.Errorf("division by zero")
    }
    return a / b, nil
}

func main() {
    // Parse a string to int — returns (int, error)
    val, err := strconv.Atoi("42")
    if err != nil {
        fmt.Println("parse error:", err)
        return
    }
    fmt.Println(val) // 42

    result, err := divide(10, 3)
    if err != nil {
        fmt.Println("error:", err)
        return
    }
    fmt.Printf("%.2f\\n", result) // 3.33
}`,
          codeLanguage: "go",
          quiz: {
            question: "What is the idiomatic Go way to handle a function that might fail?",
            options: [
              "Use try/catch blocks",
              "Return (result, error) and check if err != nil",
              "Use panic() and recover()",
              "Return a special sentinel value like -1",
            ],
            correct: 1,
            explanation: "Go's idiomatic error handling uses multiple return values: the result and an error. The caller checks 'if err != nil' before using the result.",
          },
          challenge: {
            description: "Read two integers from stdin (space-separated). Write a function `safeDivide(a, b int) (int, error)` that returns the integer division result or an error if b is 0. Print the result, or print \"error: division by zero\" if b is 0.",
            starterCode: `package main

import "fmt"

// TODO: implement safeDivide(a, b int) (int, error)

func main() {
    var a, b int
    fmt.Scan(&a, &b)
    // TODO: call safeDivide and handle the error
}`,
            language: "go",
            hints: [
              "Return fmt.Errorf(\"division by zero\") when b == 0",
              "Check if err != nil after calling safeDivide, then print accordingly",
              "Use integer division (a / b) — no need for float conversion",
            ],
            xpReward: 15,
            testCases: [
              { name: "Normal division", input: "10 3", expectedOutput: "3" },
              { name: "Division by zero", input: "5 0", expectedOutput: "error: division by zero" },
              { name: "Exact division", input: "100 25", expectedOutput: "4" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "go-m1-l4",
          title: "Packages & Imports",
          theory: "Go organizes code into packages. Every .go file starts with a `package` declaration, and `main` is special — it is the entry point. The import system uses paths like \"fmt\", \"os\", \"strings\". Unused imports are a compile error, which keeps codebases clean. The standard library is comprehensive: `os` for file/process operations, `strings` for text manipulation, `bufio` for buffered I/O, and `strconv` for type conversions. Capitalized names are exported (public), lowercase are unexported (package-private) — no keywords needed.",
          codeExample: `package main

import (
    "bufio"
    "fmt"
    "os"
    "strings"
)

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    line := scanner.Text()

    // strings package for manipulation
    upper := strings.ToUpper(line)
    words := strings.Fields(line)

    fmt.Println(upper)
    fmt.Println("Word count:", len(words))
}`,
          codeLanguage: "go",
          quiz: {
            question: "How does Go determine if a function or variable is exported (public)?",
            options: [
              "Using the 'public' keyword",
              "Using the 'export' keyword",
              "The first letter is uppercase",
              "Adding it to an exports list",
            ],
            correct: 2,
            explanation: "In Go, any identifier starting with an uppercase letter is automatically exported. Lowercase identifiers are package-private. No keywords are needed.",
          },
          challenge: {
            description: "Read a line of text from stdin. Print the line converted to uppercase, then on the next line print the number of words in the line. Use the `strings` package.",
            starterCode: `package main

import (
    "bufio"
    "fmt"
    "os"
    // TODO: import the strings package
)

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    line := scanner.Text()
    // TODO: print the line in uppercase
    // TODO: print the word count
}`,
            language: "go",
            hints: [
              "Use strings.ToUpper(line) for uppercase",
              "Use strings.Fields(line) to split on whitespace — it handles multiple spaces correctly",
              "len(strings.Fields(line)) gives the word count",
            ],
            xpReward: 15,
            testCases: [
              { name: "Simple sentence", input: "hello world", expectedOutput: "HELLO WORLD\n2" },
              { name: "Single word", input: "go", expectedOutput: "GO\n1" },
              { name: "Multiple spaces", input: "the  quick   fox", expectedOutput: "THE  QUICK   FOX\n3" },
            ],
          },
          xpReward: 25,
        },
      ],
    },
    // ── Module 2: Data Structures ──
    {
      id: "go-m2",
      title: "Data Structures",
      description: "Arrays, slices, maps, structs, and pointers — the building blocks of Go programs.",
      lessons: [
        {
          id: "go-m2-l1",
          title: "Arrays & Slices",
          theory: "Arrays in Go have a fixed size that is part of the type — [3]int and [5]int are different types. This makes arrays rarely used directly. Slices are the workhorse: they are dynamic views over arrays with a length and capacity. `append()` grows a slice, potentially allocating a new underlying array. Slice expressions like `s[1:3]` create a view without copying. Understanding that slices are references (modifying a slice affects the original) is critical for avoiding subtle bugs in concurrent code.",
          codeExample: `package main

import "fmt"

func main() {
    // Slice literal
    ports := []int{22, 80, 443, 8080}

    // Append
    ports = append(ports, 3306)

    // Slice expression
    first3 := ports[:3]
    fmt.Println(first3) // [22 80 443]

    // Range iteration
    for i, p := range ports {
        fmt.Printf("index %d: port %d\\n", i, p)
    }

    fmt.Println("length:", len(ports), "capacity:", cap(ports))
}`,
          codeLanguage: "go",
          quiz: {
            question: "What happens when you append to a slice that has reached its capacity?",
            options: [
              "A compile error occurs",
              "The program panics at runtime",
              "Go allocates a new, larger underlying array and copies elements",
              "The append is silently ignored",
            ],
            correct: 2,
            explanation: "When a slice's length reaches its capacity, append allocates a new underlying array (typically 2x the size), copies existing elements, and returns a slice pointing to the new array.",
          },
          challenge: {
            description: "Read a line of space-separated integers from stdin. Print the slice reversed, with elements space-separated on a single line.",
            starterCode: `package main

import (
    "fmt"
    "bufio"
    "os"
    "strconv"
    "strings"
)

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    fields := strings.Fields(scanner.Text())

    nums := make([]int, len(fields))
    for i, f := range fields {
        nums[i], _ = strconv.Atoi(f)
    }

    // TODO: reverse the nums slice in-place
    // TODO: print elements space-separated
}`,
            language: "go",
            hints: [
              "Use two-pointer swap: for i, j := 0, len(nums)-1; i < j; i, j = i+1, j-1",
              "Build output with fmt.Sprint or strings.Join after converting back to strings",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic reverse", input: "1 2 3 4 5", expectedOutput: "5 4 3 2 1" },
              { name: "Single element", input: "42", expectedOutput: "42" },
              { name: "Two elements", input: "10 20", expectedOutput: "20 10" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "go-m2-l2",
          title: "Maps",
          theory: "Maps are Go's hash table implementation, providing O(1) average-case lookups. They are declared with `map[KeyType]ValueType` and initialized with `make(map[K]V)` or a literal. The comma-ok idiom `val, ok := m[key]` distinguishes between a missing key and a zero value — essential when counting occurrences or building indexes. Maps are not safe for concurrent access; you need sync.Mutex or sync.Map for shared state. Iterating over maps with `range` yields keys in random order, which is intentional to prevent code from depending on insertion order.",
          codeExample: `package main

import "fmt"

func main() {
    // Map literal
    ports := map[string]int{
        "ssh":   22,
        "http":  80,
        "https": 443,
    }

    // Lookup with comma-ok
    port, ok := ports["ssh"]
    if ok {
        fmt.Println("SSH port:", port)
    }

    // Add and delete
    ports["mysql"] = 3306
    delete(ports, "http")

    // Iterate
    for name, p := range ports {
        fmt.Printf("%s -> %d\\n", name, p)
    }
}`,
          codeLanguage: "go",
          quiz: {
            question: "What does the second return value in `val, ok := myMap[key]` indicate?",
            options: [
              "The index position of the key",
              "Whether the key exists in the map",
              "The number of elements in the map",
              "Whether the value is the zero value",
            ],
            correct: 1,
            explanation: "The comma-ok idiom returns true for the second value if the key exists in the map, and false if it does not. This distinguishes a missing key from a key that maps to the zero value.",
          },
          challenge: {
            description: "Read a line of space-separated words from stdin. Count the frequency of each word and print each word with its count in the format \"word: count\", one per line, sorted alphabetically by word.",
            starterCode: `package main

import (
    "bufio"
    "fmt"
    "os"
    "sort"
    "strings"
)

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    words := strings.Fields(scanner.Text())

    // TODO: build a frequency map
    // TODO: collect keys and sort them
    // TODO: print each word and its count
}`,
            language: "go",
            hints: [
              "Use freq[word]++ to build counts — Go initializes missing int values to 0",
              "Collect keys into a []string slice, sort with sort.Strings(), then iterate",
              "Use fmt.Printf(\"%s: %d\\n\", word, count) for output",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic counting", input: "go go rust go rust python", expectedOutput: "go: 3\npython: 1\nrust: 2" },
              { name: "Single word", input: "hello", expectedOutput: "hello: 1" },
              { name: "All unique", input: "c b a", expectedOutput: "a: 1\nb: 1\nc: 1" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "go-m2-l3",
          title: "Structs",
          theory: "Structs are Go's primary way to define composite types. Unlike classes in OOP languages, structs are plain value types — assigning a struct copies all its fields. Methods are attached to structs via receiver functions, keeping data and behavior together without inheritance. Struct literals can use named fields in any order (`Point{Y: 3, X: 1}`) or positional fields (`Point{1, 3}`). Named fields are preferred because they survive field reordering. Embedded structs provide composition (not inheritance), which is Go's answer to code reuse.",
          codeExample: `package main

import "fmt"

type Host struct {
    IP   string
    Port int
    Open bool
}

// Method with value receiver
func (h Host) Address() string {
    return fmt.Sprintf("%s:%d", h.IP, h.Port)
}

// Method with pointer receiver (can modify)
func (h *Host) Close() {
    h.Open = false
}

func main() {
    h := Host{IP: "192.168.1.1", Port: 80, Open: true}
    fmt.Println(h.Address()) // 192.168.1.1:80

    h.Close()
    fmt.Println(h.Open) // false
}`,
          codeLanguage: "go",
          quiz: {
            question: "When should you use a pointer receiver (*T) instead of a value receiver (T) on a method?",
            options: [
              "When the method only reads fields",
              "When the method needs to modify the struct's fields",
              "When the struct has exported fields",
              "Pointer receivers are always preferred in Go",
            ],
            correct: 1,
            explanation: "Pointer receivers are needed when the method modifies the struct's fields, because value receivers work on a copy. Pointer receivers also avoid copying large structs.",
          },
          challenge: {
            description: "Read a line with name, age, and city separated by spaces (e.g. \"Alice 30 Paris\"). Define a Person struct with Name (string), Age (int), City (string). Add a method Greet() that returns \"Hi, I'm <Name> (<Age>) from <City>\". Print the greeting.",
            starterCode: `package main

import "fmt"

// TODO: define Person struct

// TODO: add Greet() method that returns a string

func main() {
    var name, city string
    var age int
    fmt.Scan(&name, &age, &city)
    // TODO: create Person and print Greet()
}`,
            language: "go",
            hints: [
              "Define struct with fields: Name string, Age int, City string",
              "Use fmt.Sprintf in the Greet method to format the string",
              "Value receiver is fine here since Greet doesn't modify the struct",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic greeting", input: "Alice 30 Paris", expectedOutput: "Hi, I'm Alice (30) from Paris" },
              { name: "Single char values", input: "X 1 Y", expectedOutput: "Hi, I'm X (1) from Y" },
              { name: "Large age", input: "Bob 100 Tokyo", expectedOutput: "Hi, I'm Bob (100) from Tokyo" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "go-m2-l4",
          title: "Pointers",
          theory: "Pointers hold the memory address of a value. The `&` operator takes the address of a variable, and `*` dereferences a pointer to access the value. Go has no pointer arithmetic (unlike C), which eliminates buffer overflow vulnerabilities from pointer manipulation. Pointers are essential for two reasons: avoiding expensive copies of large structs, and allowing functions to modify caller variables. When you pass a struct to a function by value, it gets copied; passing a pointer lets the function modify the original. Nil pointers cause panics if dereferenced, so always check for nil.",
          codeExample: `package main

import "fmt"

func increment(val *int) {
    *val += 1
}

func main() {
    x := 10
    fmt.Println("before:", x) // 10

    increment(&x)
    fmt.Println("after:", x) // 11

    // Pointer to struct
    type Config struct {
        Port    int
        Verbose bool
    }
    cfg := &Config{Port: 8080, Verbose: true}
    // Go auto-dereferences: cfg.Port is same as (*cfg).Port
    fmt.Println(cfg.Port)
}`,
          codeLanguage: "go",
          quiz: {
            question: "What does the & operator do in Go?",
            options: [
              "Performs a bitwise AND",
              "Takes the memory address of a variable",
              "Creates a new variable",
              "Checks if a pointer is nil",
            ],
            correct: 1,
            explanation: "The & operator returns a pointer to the variable's memory address. *T dereferences the pointer to access the value at that address.",
          },
          challenge: {
            description: "Read two integers from stdin. Write a function `swap(a, b *int)` that swaps their values using pointers. Print the two values after swapping, space-separated.",
            starterCode: `package main

import "fmt"

// TODO: implement swap(a, b *int)

func main() {
    var a, b int
    fmt.Scan(&a, &b)
    // TODO: call swap and print the swapped values
}`,
            language: "go",
            hints: [
              "Inside swap: use a temporary variable or Go's parallel assignment *a, *b = *b, *a",
              "Pass addresses with swap(&a, &b)",
              "Print with fmt.Println(a, b) after the swap",
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic swap", input: "1 2", expectedOutput: "2 1" },
              { name: "Same values", input: "5 5", expectedOutput: "5 5" },
              { name: "Negative values", input: "-10 20", expectedOutput: "20 -10" },
            ],
          },
          xpReward: 35,
        },
      ],
    },
    // ── Module 3: Concurrency ──
    {
      id: "go-m3",
      title: "Concurrency",
      description: "Goroutines, channels, select, and synchronization — Go's defining feature for building concurrent tools.",
      lessons: [
        {
          id: "go-m3-l1",
          title: "Goroutines",
          theory: "Goroutines are lightweight threads managed by the Go runtime, not the OS. Starting one is as simple as prefixing a function call with `go`. They are extremely cheap — you can launch thousands without significant overhead, unlike OS threads. The Go scheduler multiplexes goroutines onto a small number of OS threads. The catch: the main goroutine does not wait for others to finish. If main() returns, all goroutines are killed. This is why synchronization primitives (channels, WaitGroups) are essential. Goroutines are the backbone of concurrent network tools like port scanners and proxy servers.",
          codeExample: `package main

import (
    "fmt"
    "sync"
)

func worker(id int, wg *sync.WaitGroup) {
    defer wg.Done()
    fmt.Printf("worker %d done\\n", id)
}

func main() {
    var wg sync.WaitGroup

    for i := 1; i <= 3; i++ {
        wg.Add(1)
        go worker(i, &wg)
    }

    wg.Wait() // Block until all workers finish
    fmt.Println("all done")
}`,
          codeLanguage: "go",
          quiz: {
            question: "What happens if main() returns while goroutines are still running?",
            options: [
              "The program waits for all goroutines to complete",
              "Running goroutines are immediately killed",
              "A deadlock error occurs",
              "The goroutines continue running in the background",
            ],
            correct: 1,
            explanation: "When main() returns, the entire program exits and all goroutines are killed immediately. You must use WaitGroups, channels, or other synchronization to wait for goroutines.",
          },
          challenge: {
            description: "Read an integer N from stdin. Launch N goroutines where goroutine i prints \"worker <i> done\" (1-indexed). Use a WaitGroup to wait for all goroutines, then print \"all done\". Note: goroutine output order is non-deterministic, so each worker line is checked independently.",
            starterCode: `package main

import (
    "fmt"
    "sync"
)

func main() {
    var n int
    fmt.Scan(&n)
    // TODO: create WaitGroup, launch n goroutines, wait, print "all done"
}`,
            language: "go",
            hints: [
              "Call wg.Add(1) before each go statement, and defer wg.Done() inside the goroutine",
              "Pass i as a parameter to the goroutine closure to avoid closure-over-loop-variable bugs",
              "Call wg.Wait() before the final Println",
            ],
            xpReward: 25,
            testCases: [
              { name: "Single worker", input: "1", expectedOutput: "worker 1 done\nall done", regex: true },
              { name: "Three workers", input: "3", expectedOutput: "all done", regex: true },
              { name: "Zero workers", input: "0", expectedOutput: "all done" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "go-m3-l2",
          title: "Channels",
          theory: "Channels are typed conduits for communication between goroutines. They enforce synchronization: sending on a channel blocks until another goroutine receives, and vice versa (for unbuffered channels). Buffered channels (`make(chan int, 10)`) allow sends to proceed until the buffer is full. The key principle is 'Don't communicate by sharing memory; share memory by communicating.' Closing a channel with `close(ch)` signals that no more values will be sent. Receivers can detect this with `val, ok := <-ch` or by ranging over the channel.",
          codeExample: `package main

import "fmt"

func produce(ch chan<- int, count int) {
    for i := 0; i < count; i++ {
        ch <- i * i
    }
    close(ch)
}

func main() {
    ch := make(chan int)

    go produce(ch, 5)

    // Range reads until channel is closed
    for val := range ch {
        fmt.Println(val)
    }
}`,
          codeLanguage: "go",
          quiz: {
            question: "What happens when you send on an unbuffered channel with no receiver ready?",
            options: [
              "The value is dropped silently",
              "The send returns an error",
              "The sending goroutine blocks until a receiver is ready",
              "A panic occurs",
            ],
            correct: 2,
            explanation: "Unbuffered channels synchronize sender and receiver: a send blocks until another goroutine receives from the channel, and a receive blocks until another goroutine sends.",
          },
          challenge: {
            description: "Read an integer N from stdin. Create a goroutine that sends the squares of 1 through N on a channel, then closes it. In main, receive all values and print each on its own line.",
            starterCode: `package main

import "fmt"

func main() {
    var n int
    fmt.Scan(&n)
    // TODO: create a channel
    // TODO: launch goroutine that sends squares 1*1, 2*2, ..., n*n then closes channel
    // TODO: range over channel and print each value
}`,
            language: "go",
            hints: [
              "Use make(chan int) for an unbuffered channel",
              "In the goroutine, loop from 1 to n, send i*i, then close(ch)",
              "Use for val := range ch to receive until closed",
            ],
            xpReward: 25,
            testCases: [
              { name: "Squares of 1-4", input: "4", expectedOutput: "1\n4\n9\n16" },
              { name: "Single square", input: "1", expectedOutput: "1" },
              { name: "Squares of 1-6", input: "6", expectedOutput: "1\n4\n9\n16\n25\n36" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "go-m3-l3",
          title: "Select Statement",
          theory: "The `select` statement lets a goroutine wait on multiple channel operations simultaneously. It blocks until one of its cases can proceed, then executes that case. If multiple are ready, one is chosen at random. A `default` case makes select non-blocking. This is the foundation for timeouts (`time.After`), cancellation (`context.Done()`), and fan-in patterns where you merge results from multiple sources. In security tools, select is used for things like racing DNS lookups, handling timeouts on network probes, and multiplexing connections in a proxy.",
          codeExample: `package main

import (
    "fmt"
    "time"
)

func main() {
    ch1 := make(chan string)
    ch2 := make(chan string)

    go func() {
        time.Sleep(100 * time.Millisecond)
        ch1 <- "result from ch1"
    }()
    go func() {
        time.Sleep(200 * time.Millisecond)
        ch2 <- "result from ch2"
    }()

    // Wait for the first result
    select {
    case msg := <-ch1:
        fmt.Println(msg)
    case msg := <-ch2:
        fmt.Println(msg)
    case <-time.After(1 * time.Second):
        fmt.Println("timeout")
    }
}`,
          codeLanguage: "go",
          quiz: {
            question: "What happens if multiple select cases are ready at the same time?",
            options: [
              "The first case listed is always chosen",
              "All ready cases execute in order",
              "One is chosen at random",
              "A compile error occurs — cases must be mutually exclusive",
            ],
            correct: 2,
            explanation: "When multiple cases in a select are ready simultaneously, Go chooses one at random. This prevents starvation and ensures fairness between channels.",
          },
          challenge: {
            description: "Read two integers A and B from stdin. Launch two goroutines: one sends A*A on ch1, the other sends B*B on ch2. Use select to receive from whichever channel sends first, then receive from the other. Print both results in the order received, one per line. (Since both launch instantly, order may vary — for deterministic testing, the goroutines run near-simultaneously so we just check both values appear.)",
            starterCode: `package main

import "fmt"

func main() {
    var a, b int
    fmt.Scan(&a, &b)

    ch1 := make(chan int, 1)
    ch2 := make(chan int, 1)

    // TODO: launch goroutine sending a*a on ch1
    // TODO: launch goroutine sending b*b on ch2
    // TODO: use select to receive first result, then receive second
    // TODO: print both results
}`,
            language: "go",
            hints: [
              "Use buffered channels (size 1) so goroutines don't block",
              "After the first select, do a second receive on the remaining channel",
              "You can track which channel fired first and receive from the other",
            ],
            xpReward: 25,
            testCases: [
              { name: "Simple squares", input: "3 4", expectedOutput: "9\n16", regex: true },
              { name: "Same values", input: "5 5", expectedOutput: "25\n25" },
              { name: "Zero and non-zero", input: "0 7", expectedOutput: "0\n49", regex: true },
            ],
          },
          xpReward: 50,
        },
        {
          id: "go-m3-l4",
          title: "Sync Patterns: WaitGroup & Mutex",
          theory: "While channels are Go's preferred concurrency primitive, the `sync` package provides lower-level tools. `sync.WaitGroup` tracks a count of goroutines and blocks on `Wait()` until all call `Done()`. `sync.Mutex` provides mutual exclusion for protecting shared state — `Lock()` and `Unlock()` (always use `defer mu.Unlock()` to prevent deadlocks). `sync.Once` ensures a function runs exactly once, useful for lazy initialization. The rule of thumb: use channels for passing data between goroutines, and mutexes for protecting shared state that multiple goroutines read/write.",
          codeExample: `package main

import (
    "fmt"
    "sync"
)

func main() {
    var mu sync.Mutex
    var wg sync.WaitGroup
    counter := 0

    for i := 0; i < 1000; i++ {
        wg.Add(1)
        go func() {
            defer wg.Done()
            mu.Lock()
            counter++
            mu.Unlock()
        }()
    }

    wg.Wait()
    fmt.Println(counter) // Always 1000
}`,
          codeLanguage: "go",
          quiz: {
            question: "Why should you use `defer mu.Unlock()` immediately after `mu.Lock()`?",
            options: [
              "It makes the lock faster",
              "It ensures the mutex is unlocked even if the function panics or returns early",
              "It is required by the Go compiler",
              "It makes the lock reentrant",
            ],
            correct: 1,
            explanation: "defer ensures Unlock runs when the function returns, regardless of how — normal return, early return, or panic. This prevents deadlocks from forgotten unlocks.",
          },
          challenge: {
            description: "Read an integer N from stdin. Launch N goroutines that each increment a shared counter 100 times. Use a Mutex to protect the counter. After all goroutines finish, print the final counter value.",
            starterCode: `package main

import (
    "fmt"
    "sync"
)

func main() {
    var n int
    fmt.Scan(&n)
    // TODO: declare counter, mutex, and waitgroup
    // TODO: launch n goroutines, each incrementing counter 100 times with mutex protection
    // TODO: wait and print final counter
}`,
            language: "go",
            hints: [
              "counter should be a plain int, protected by sync.Mutex",
              "Each goroutine loops 100 times, locking and unlocking for each increment",
              "The expected result is always n * 100",
            ],
            xpReward: 25,
            testCases: [
              { name: "10 goroutines", input: "10", expectedOutput: "1000" },
              { name: "1 goroutine", input: "1", expectedOutput: "100" },
              { name: "50 goroutines", input: "50", expectedOutput: "5000" },
            ],
          },
          xpReward: 50,
        },
      ],
    },
    // ── Module 4: Interfaces & Error Handling ──
    {
      id: "go-m4",
      title: "Interfaces & Error Handling",
      description: "Interfaces, type assertions, error patterns, and custom errors — writing robust, composable Go code.",
      lessons: [
        {
          id: "go-m4-l1",
          title: "Interfaces",
          theory: "Go interfaces are implicit — a type satisfies an interface by implementing its methods, with no `implements` keyword. This enables decoupling without upfront design: you can define an interface in the consumer package and any type matching the signature works. The most important interface is `interface{}` (or `any` in Go 1.18+), which accepts any type. The `io.Reader` and `io.Writer` interfaces are the backbone of Go's I/O — anything that can read/write bytes implements them, from files to network connections to buffers. Small interfaces (1-2 methods) are a Go best practice.",
          codeExample: `package main

import "fmt"

type Shape interface {
    Area() float64
}

type Circle struct {
    Radius float64
}

func (c Circle) Area() float64 {
    return 3.14159 * c.Radius * c.Radius
}

type Rectangle struct {
    Width, Height float64
}

func (r Rectangle) Area() float64 {
    return r.Width * r.Height
}

func printArea(s Shape) {
    fmt.Printf("Area: %.2f\\n", s.Area())
}

func main() {
    printArea(Circle{Radius: 5})
    printArea(Rectangle{Width: 3, Height: 4})
}`,
          codeLanguage: "go",
          quiz: {
            question: "How does a Go type implement an interface?",
            options: [
              "By using the 'implements' keyword",
              "By extending the interface type",
              "By implementing all the interface's methods — no declaration needed",
              "By registering with the interface at init time",
            ],
            correct: 2,
            explanation: "Go interfaces are satisfied implicitly. If a type has all the methods an interface requires (with matching signatures), it implements that interface automatically.",
          },
          challenge: {
            description: "Read a shape type and dimensions from stdin. Line 1: \"circle\" or \"rect\". Line 2: radius (for circle) or \"width height\" (for rect). Define a Shape interface with an Area() float64 method. Implement it for Circle and Rectangle. Print the area formatted to 2 decimal places.",
            starterCode: `package main

import "fmt"

// TODO: define Shape interface with Area() float64

// TODO: define Circle struct and Area method

// TODO: define Rectangle struct and Area method

func main() {
    var shapeType string
    fmt.Scan(&shapeType)

    // TODO: read dimensions based on shape type
    // TODO: create the shape and print area to 2 decimal places
}`,
            language: "go",
            hints: [
              "Use 3.14159265358979 for pi (or math.Pi with an import)",
              "Use fmt.Printf(\"%.2f\\n\", shape.Area()) for formatted output",
              "Read radius as float64 with fmt.Scan(&radius)",
            ],
            xpReward: 25,
            testCases: [
              { name: "Circle", input: "circle\n5", expectedOutput: "78.54" },
              { name: "Rectangle", input: "rect\n3 4", expectedOutput: "12.00" },
              { name: "Unit circle", input: "circle\n1", expectedOutput: "3.14" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "go-m4-l2",
          title: "Type Assertions & Type Switches",
          theory: "When you have an interface value, type assertions let you extract the concrete type: `val := iface.(ConcreteType)` panics if wrong, while `val, ok := iface.(ConcreteType)` returns false safely. Type switches are more elegant for handling multiple possible types: `switch v := iface.(type) { case int: ... case string: ... }`. These are essential when working with `any`/`interface{}` values from JSON parsing, plugin systems, or heterogeneous collections. Always prefer type switches over chains of type assertions for clarity and safety.",
          codeExample: `package main

import "fmt"

func describe(i interface{}) string {
    switch v := i.(type) {
    case int:
        return fmt.Sprintf("integer: %d", v)
    case string:
        return fmt.Sprintf("string: %q (len %d)", v, len(v))
    case bool:
        return fmt.Sprintf("boolean: %t", v)
    default:
        return fmt.Sprintf("unknown: %T", v)
    }
}

func main() {
    fmt.Println(describe(42))
    fmt.Println(describe("hello"))
    fmt.Println(describe(true))
}`,
          codeLanguage: "go",
          quiz: {
            question: "What happens with `val := iface.(int)` if iface holds a string?",
            options: [
              "val is set to 0 (zero value of int)",
              "A compile error occurs",
              "The program panics at runtime",
              "val is set to nil",
            ],
            correct: 2,
            explanation: "A single-value type assertion panics if the interface does not hold the asserted type. Use the comma-ok form `val, ok := iface.(int)` for safe assertions.",
          },
          challenge: {
            description: "Read a line from stdin. If it can be parsed as an integer, print \"int: <value>\". If it can be parsed as a float (contains a dot), print \"float: <value>\" (2 decimal places). Otherwise print \"string: <value>\". Use strconv for parsing.",
            starterCode: `package main

import (
    "bufio"
    "fmt"
    "os"
    "strconv"
    "strings"
)

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    input := strings.TrimSpace(scanner.Text())
    // TODO: try parsing as int first, then float, then treat as string
}`,
            language: "go",
            hints: [
              "Use strconv.Atoi(input) first — if err == nil, it's an integer",
              "If Atoi fails, try strconv.ParseFloat(input, 64) — if err == nil and contains '.', it's a float",
              "Use fmt.Sprintf(\"%.2f\", val) for float formatting",
            ],
            xpReward: 25,
            testCases: [
              { name: "Integer input", input: "42", expectedOutput: "int: 42" },
              { name: "Float input", input: "3.14", expectedOutput: "float: 3.14" },
              { name: "String input", input: "hello", expectedOutput: "string: hello" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "go-m4-l3",
          title: "Error Handling Patterns",
          theory: "Go's error handling philosophy is explicit: check errors where they occur, handle or propagate them immediately. The `errors.New()` and `fmt.Errorf()` functions create error values. `fmt.Errorf` with `%w` wraps errors, preserving the chain for later inspection with `errors.Is()` and `errors.As()`. The pattern of wrapping errors with context — `fmt.Errorf(\"opening config: %w\", err)` — produces readable error chains like \"opening config: open /etc/app.conf: permission denied\". Never silently ignore errors with `_` unless you have a documented reason.",
          codeExample: `package main

import (
    "errors"
    "fmt"
    "strconv"
)

func parsePort(s string) (int, error) {
    port, err := strconv.Atoi(s)
    if err != nil {
        return 0, fmt.Errorf("parsePort %q: %w", s, err)
    }
    if port < 1 || port > 65535 {
        return 0, fmt.Errorf("parsePort: %d out of range [1-65535]", port)
    }
    return port, nil
}

func main() {
    port, err := parsePort("99999")
    if err != nil {
        fmt.Println("error:", err)

        // Check if it wraps a specific error type
        var numErr *strconv.NumError
        if errors.As(err, &numErr) {
            fmt.Println("bad number:", numErr.Num)
        }
        return
    }
    fmt.Println("port:", port)
}`,
          codeLanguage: "go",
          quiz: {
            question: "What does `fmt.Errorf(\"reading file: %w\", err)` do differently from `fmt.Errorf(\"reading file: %v\", err)`?",
            options: [
              "They produce identical results",
              "%w wraps the original error, allowing errors.Is() and errors.As() to unwrap it",
              "%w converts the error to a string permanently",
              "%w causes a panic if err is nil",
            ],
            correct: 1,
            explanation: "The %w verb wraps the error, creating a chain. errors.Is() and errors.As() can traverse this chain to find specific errors. %v just formats it as a string with no wrapping.",
          },
          challenge: {
            description: "Read a string from stdin. Write a function `parseAge(s string) (int, error)` that converts it to an int and validates it is between 0 and 150. If parsing fails, return a wrapped error. If out of range, return \"age out of range: <value>\". Print the age, or print the error prefixed with \"error: \".",
            starterCode: `package main

import (
    "bufio"
    "fmt"
    "os"
    "strconv"
    "strings"
)

// TODO: implement parseAge(s string) (int, error)

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    input := strings.TrimSpace(scanner.Text())
    // TODO: call parseAge and handle result/error
}`,
            language: "go",
            hints: [
              "Use strconv.Atoi to parse, wrap its error with fmt.Errorf(\"parseAge: %w\", err)",
              "Check if age < 0 || age > 150 for the range validation",
              "Print \"error: \" followed by err.Error(), or just the age value",
            ],
            xpReward: 25,
            testCases: [
              { name: "Valid age", input: "25", expectedOutput: "25" },
              { name: "Out of range", input: "200", expectedOutput: "error: age out of range: 200" },
              { name: "Not a number", input: "abc", expectedOutput: "error: parseAge:", regex: true },
            ],
          },
          xpReward: 50,
        },
        {
          id: "go-m4-l4",
          title: "Custom Errors",
          theory: "Go's `error` interface has a single method: `Error() string`. Any type implementing this is an error. Custom error types carry structured data — HTTP status codes, field names, validation details — that callers can extract with `errors.As()`. This is far more powerful than string matching. Sentinel errors (package-level `var ErrNotFound = errors.New(\"not found\")`) work with `errors.Is()` for exact matching. The combination of custom types, sentinels, and wrapping gives Go a complete error hierarchy without exceptions. Define custom errors when callers need to make decisions based on the error kind.",
          codeExample: `package main

import (
    "errors"
    "fmt"
)

// Sentinel error
var ErrNotFound = errors.New("not found")

// Custom error type
type ValidationError struct {
    Field   string
    Message string
}

func (e *ValidationError) Error() string {
    return fmt.Sprintf("validation error: %s — %s", e.Field, e.Message)
}

func validate(name string) error {
    if name == "" {
        return &ValidationError{Field: "name", Message: "cannot be empty"}
    }
    return nil
}

func main() {
    err := validate("")
    var ve *ValidationError
    if errors.As(err, &ve) {
        fmt.Printf("field: %s, msg: %s\\n", ve.Field, ve.Message)
    }
}`,
          codeLanguage: "go",
          quiz: {
            question: "What is the minimal requirement for a type to satisfy Go's error interface?",
            options: [
              "It must embed the errors.Error struct",
              "It must have an Error() string method",
              "It must implement both Error() and Unwrap()",
              "It must be a struct type",
            ],
            correct: 1,
            explanation: "The error interface requires only one method: Error() string. Any type — struct, int, or otherwise — that implements this method satisfies the interface.",
          },
          challenge: {
            description: "Read two lines from stdin: a field name and a value. If the value is empty (blank line), create a ValidationError with that field name and message \"required\". If the value is longer than 50 characters, create a ValidationError with message \"too long\". Otherwise print \"ok: <field>=<value>\". For errors, print the Error() output.",
            starterCode: `package main

import (
    "bufio"
    "fmt"
    "os"
)

// TODO: define ValidationError with Field and Message string fields
// TODO: implement Error() string method

func validate(field, value string) error {
    // TODO: check empty and length > 50
    return nil
}

func main() {
    scanner := bufio.NewScanner(os.Stdin)
    scanner.Scan()
    field := scanner.Text()
    scanner.Scan()
    value := scanner.Text()
    // TODO: call validate and print result
}`,
            language: "go",
            hints: [
              "Error() should return \"validation error: <Field> — <Message>\"",
              "Return &ValidationError{Field: field, Message: \"required\"} for empty values",
              "Check len(value) > 50 for the too-long case",
            ],
            xpReward: 30,
            testCases: [
              { name: "Valid input", input: "name\nAlice", expectedOutput: "ok: name=Alice" },
              { name: "Empty value", input: "email\n", expectedOutput: "validation error: email \u2014 required" },
              { name: "Too long", input: "bio\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", expectedOutput: "validation error: bio \u2014 too long" },
            ],
          },
          xpReward: 50,
        },
      ],
    },
  ],
};

// ─────────────────────────────────────────────────
//  TYPESCRIPT TRACK
// ─────────────────────────────────────────────────
export const TYPESCRIPT_TRACK: Track = {
  id: "typescript",
  language: "TypeScript",
  icon: "\ud83d\udcd8",
  color: "#3178C6",
  description: "TypeScript's type system for safer, more expressive JavaScript.",
  vibeContext: "TypeScript powers Vibe's entire renderer, Zustand stores, and IPC layer.",
  modules: [
    // ── Module 1: Type System Basics ──
    {
      id: "ts-m1",
      title: "Type System Basics",
      description: "Type annotations, interfaces, unions, and narrowing — the foundation of TypeScript safety.",
      lessons: [
        {
          id: "ts-m1-l1",
          title: "Type Annotations",
          theory: "TypeScript adds static types to JavaScript. Type annotations appear after a colon: `let port: number = 8080`. The compiler catches type mismatches at build time, long before they reach production. Primitive types are `string`, `number`, `boolean`, `null`, `undefined`. Arrays use `number[]` or `Array<number>`. TypeScript infers types when possible — `let x = 5` is automatically `number` — so annotations are mainly for function signatures, complex objects, and places where inference is ambiguous. This inference-first approach keeps code concise while maintaining safety.",
          codeExample: `// Primitive annotations
let host: string = "localhost";
let port: number = 8080;
let verbose: boolean = true;

// Array types
let ports: number[] = [22, 80, 443];
let names: Array<string> = ["ssh", "http", "https"];

// Function with typed parameters and return
function add(a: number, b: number): number {
    return a + b;
}

// Type inference — no annotation needed
let result = add(1, 2); // inferred as number`,
          codeLanguage: "typescript",
          quiz: {
            question: "What type does TypeScript infer for `let x = [1, 'hello', true]`?",
            options: [
              "any[]",
              "(number | string | boolean)[]",
              "unknown[]",
              "tuple [number, string, boolean]",
            ],
            correct: 1,
            explanation: "TypeScript infers the widest compatible type for array literals. Since the array contains number, string, and boolean values, the inferred type is (number | string | boolean)[].",
          },
          challenge: {
            description: "Read a line from stdin with a name and age (space-separated). Parse them and print a JSON string: {\"name\": \"<name>\", \"age\": <age>}. Write a typed function `formatPerson(name: string, age: number): string` that returns the JSON string.",
            starterCode: `import * as readline from 'readline';

// TODO: define formatPerson(name: string, age: number): string
// It should return JSON like: {"name": "Alice", "age": 30}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const parts = line.split(' ');
    const name = parts[0];
    const age = parseInt(parts[1], 10);
    // TODO: call formatPerson and print the result
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Use JSON.stringify({ name, age }) to produce valid JSON",
              "Make sure age is parsed as a number with parseInt",
              "console.log the result of formatPerson",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic person", input: "Alice 30", expectedOutput: '{"name":"Alice","age":30}' },
              { name: "Single char name", input: "X 1", expectedOutput: '{"name":"X","age":1}' },
              { name: "Large age", input: "Bob 999", expectedOutput: '{"name":"Bob","age":999}' },
            ],
          },
          xpReward: 25,
        },
        {
          id: "ts-m1-l2",
          title: "Interfaces",
          theory: "Interfaces define the shape of an object — what properties it must have and their types. Unlike classes, interfaces exist only at compile time and generate zero JavaScript. They are structurally typed: any object with matching properties satisfies the interface, even without explicit `implements`. Optional properties use `?`, and `readonly` prevents mutation after creation. Interfaces can extend other interfaces with `extends`, building up complex types from simple ones. In Vibe, every Zustand store, IPC message, and component prop is defined with an interface.",
          codeExample: `interface Host {
    readonly ip: string;
    port: number;
    protocol?: string; // optional
}

// Structural typing — no 'implements' needed
const server: Host = {
    ip: "192.168.1.1",
    port: 443,
    protocol: "https",
};

// Extending interfaces
interface ScanResult extends Host {
    open: boolean;
    banner?: string;
}

function report(result: ScanResult): string {
    const status = result.open ? "OPEN" : "CLOSED";
    return \`\${result.ip}:\${result.port} [\${status}]\`;
}`,
          codeLanguage: "typescript",
          quiz: {
            question: "What happens at runtime when TypeScript code uses an interface?",
            options: [
              "The interface is checked at runtime via reflection",
              "Nothing — interfaces are erased during compilation and produce no JavaScript",
              "The interface becomes a JavaScript class",
              "A runtime validator is generated automatically",
            ],
            correct: 1,
            explanation: "TypeScript interfaces are purely a compile-time construct. They are completely erased during compilation and produce no JavaScript output whatsoever.",
          },
          challenge: {
            description: "Read JSON from stdin representing a host: {\"ip\": \"...\", \"port\": N}. Define an interface Host with ip (string) and port (number). Parse the input, create a typed object, and print \"<ip>:<port>\".",
            starterCode: `import * as readline from 'readline';

// TODO: define Host interface with ip: string and port: number

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    // TODO: parse JSON, type as Host, print ip:port
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Use JSON.parse(line) and cast with 'as Host'",
              "Access host.ip and host.port for the output",
              "Use template literal: `${host.ip}:${host.port}`",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic host", input: '{"ip":"192.168.1.1","port":80}', expectedOutput: "192.168.1.1:80" },
              { name: "Localhost", input: '{"ip":"127.0.0.1","port":3000}', expectedOutput: "127.0.0.1:3000" },
              { name: "High port", input: '{"ip":"10.0.0.1","port":65535}', expectedOutput: "10.0.0.1:65535" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "ts-m1-l3",
          title: "Union & Literal Types",
          theory: "Union types (`A | B`) say a value can be one of several types. Literal types narrow a type to exact values: `type Direction = 'north' | 'south' | 'east' | 'west'`. Together, they model real-world domains precisely. A `status: 'active' | 'inactive' | 'pending'` is more expressive and safer than `status: string` because the compiler rejects `status = 'typo'`. Unions of different shapes are called discriminated unions when they share a common property (like `type` or `kind`) that distinguishes them. TypeScript narrows the type automatically in switch/if branches based on the discriminant.",
          codeExample: `// Literal union type
type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function log(level: LogLevel, msg: string): string {
    return \`[\${level.toUpperCase()}] \${msg}\`;
}

// Union type
type ID = string | number;

function formatId(id: ID): string {
    if (typeof id === 'string') {
        return id.toUpperCase(); // TS knows id is string here
    }
    return \`#\${id}\`;  // TS knows id is number here
}

console.log(log('info', 'server started'));
console.log(formatId('abc'));
console.log(formatId(42));`,
          codeLanguage: "typescript",
          quiz: {
            question: "What is the type of `x` after the check `if (typeof x === 'string')` when `x: string | number`?",
            options: [
              "string | number (unchanged)",
              "string",
              "any",
              "unknown",
            ],
            correct: 1,
            explanation: "TypeScript's control flow analysis narrows the type inside the if-branch. After typeof x === 'string', the compiler knows x is a string in that block.",
          },
          challenge: {
            description: "Read a line from stdin. If it is a valid integer, print \"number: <value>\". If it is \"true\" or \"false\", print \"boolean: <value>\". Otherwise print \"string: <value>\". Use a union type `type Input = number | boolean | string` in your solution.",
            starterCode: `import * as readline from 'readline';

type Input = number | boolean | string;

// TODO: implement parseInput(raw: string): Input

// TODO: implement formatInput(val: Input): string

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const trimmed = line.trim();
    // TODO: parse, format, and print
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Check for boolean strings first ('true'/'false'), then try parseInt, else treat as string",
              "Use typeof in formatInput to determine the branch",
              "parseInt returns NaN for non-numbers — check with isNaN()",
            ],
            xpReward: 15,
            testCases: [
              { name: "Number input", input: "42", expectedOutput: "number: 42" },
              { name: "Boolean input", input: "true", expectedOutput: "boolean: true" },
              { name: "String input", input: "hello", expectedOutput: "string: hello" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "ts-m1-l4",
          title: "Type Narrowing",
          theory: "Type narrowing is how TypeScript tracks the type of a variable through control flow. After a `typeof` check, `instanceof` check, `in` operator, or truthiness check, TypeScript narrows the type to the more specific possibility. This works in if/else chains, switch statements, and ternary expressions. The `never` type appears when all possibilities are exhausted — useful for exhaustiveness checking in switch statements. If you add a new variant to a union and forget a case, TypeScript will flag the `never` branch as an error. This pattern turns type errors into compile-time guarantees.",
          codeExample: `interface Circle { kind: 'circle'; radius: number; }
interface Rectangle { kind: 'rect'; width: number; height: number; }
type Shape = Circle | Rectangle;

function area(shape: Shape): number {
    switch (shape.kind) {
        case 'circle':
            // TS knows shape is Circle here
            return Math.PI * shape.radius ** 2;
        case 'rect':
            // TS knows shape is Rectangle here
            return shape.width * shape.height;
        default:
            // Exhaustiveness check — if we miss a case, this errors
            const _exhaustive: never = shape;
            return _exhaustive;
    }
}

console.log(area({ kind: 'circle', radius: 5 }));
console.log(area({ kind: 'rect', width: 3, height: 4 }));`,
          codeLanguage: "typescript",
          quiz: {
            question: "What role does the `never` type play in a switch statement's default case?",
            options: [
              "It catches null values",
              "It provides exhaustiveness checking — if any union member is unhandled, assigning to never errors",
              "It causes a runtime exception",
              "It is required for all switch statements in TypeScript",
            ],
            correct: 1,
            explanation: "Assigning to `never` in the default case ensures every union variant is handled. If you add a new variant and forget a case, the assignment fails at compile time.",
          },
          challenge: {
            description: "Read a JSON line from stdin describing a shape: either {\"kind\":\"circle\",\"radius\":N} or {\"kind\":\"rect\",\"width\":N,\"height\":N}. Compute and print the area to 2 decimal places. Define discriminated union types for both shapes.",
            starterCode: `import * as readline from 'readline';

// TODO: define Circle and Rectangle interfaces with 'kind' discriminant
// TODO: define Shape = Circle | Rectangle

// TODO: implement area(shape: Shape): number using a switch on shape.kind

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    // TODO: parse JSON, compute area, print to 2 decimal places
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Use JSON.parse(line) as Shape to get the typed object",
              "Switch on shape.kind for narrowing",
              "Use .toFixed(2) for 2 decimal places",
            ],
            xpReward: 15,
            testCases: [
              { name: "Circle", input: '{"kind":"circle","radius":5}', expectedOutput: "78.54" },
              { name: "Rectangle", input: '{"kind":"rect","width":3,"height":4}', expectedOutput: "12.00" },
              { name: "Unit circle", input: '{"kind":"circle","radius":1}', expectedOutput: "3.14" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "ts-m1-l5",
          title: "Enums & Const Assertions",
          theory: "TypeScript offers two ways to define fixed sets of values. Numeric enums (`enum Direction { Up, Down }`) and string enums (`enum Status { Active = 'ACTIVE' }`) create both a type and a runtime object. However, `as const` assertions are often preferred: `const LEVELS = ['debug', 'info', 'error'] as const` creates a readonly tuple with literal types, and `typeof LEVELS[number]` extracts the union. The `as const` approach avoids the runtime overhead and unusual JavaScript output of enums while providing the same type safety. Use string enums for values that need reverse mapping, and const assertions for everything else.",
          codeExample: `// String enum
enum Status {
    Active = 'ACTIVE',
    Inactive = 'INACTIVE',
    Pending = 'PENDING',
}

// as const alternative — no runtime object
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type LogLevel = typeof LOG_LEVELS[number];
// type LogLevel = 'debug' | 'info' | 'warn' | 'error'

function isValidLevel(s: string): s is LogLevel {
    return (LOG_LEVELS as readonly string[]).includes(s);
}

function getStatus(s: Status): string {
    return \`Status is: \${s}\`;
}

console.log(getStatus(Status.Active));
console.log(isValidLevel('info'));   // true
console.log(isValidLevel('trace')); // false`,
          codeLanguage: "typescript",
          quiz: {
            question: "What does `as const` do when applied to an array literal?",
            options: [
              "Makes the array immutable at runtime",
              "Converts it to a Set",
              "Narrows element types to their literal values and makes the array readonly",
              "Creates a TypeScript enum from the values",
            ],
            correct: 2,
            explanation: "`as const` creates a readonly tuple with literal types. ['a', 'b'] becomes readonly ['a', 'b'] with individual literal types instead of just string[].",
          },
          challenge: {
            description: "Read a log level string from stdin ('debug', 'info', 'warn', or 'error'). Define the levels using `as const` and derive a LogLevel union type. If the input is a valid level, print \"valid: <LEVEL>\" (uppercase). If not, print \"invalid: <input>\".",
            starterCode: `import * as readline from 'readline';

// TODO: define LOG_LEVELS as const
// TODO: derive LogLevel type

// TODO: implement isValidLevel type guard

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const input = line.trim();
    // TODO: check validity and print result
    rl.close();
});`,
            language: "typescript",
            hints: [
              "const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const",
              "type LogLevel = typeof LOG_LEVELS[number]",
              "Cast LOG_LEVELS to readonly string[] for .includes() to accept a plain string argument",
            ],
            xpReward: 15,
            testCases: [
              { name: "Valid level", input: "info", expectedOutput: "valid: INFO" },
              { name: "Invalid level", input: "trace", expectedOutput: "invalid: trace" },
              { name: "Error level", input: "error", expectedOutput: "valid: ERROR" },
            ],
          },
          xpReward: 25,
        },
      ],
    },
    // ── Module 2: Advanced Types ──
    {
      id: "ts-m2",
      title: "Advanced Types",
      description: "Generics, utility types, conditional types, and mapped types — the power tools of TypeScript.",
      lessons: [
        {
          id: "ts-m2-l1",
          title: "Generics",
          theory: "Generics let you write functions and types that work with any type while preserving type information. `function identity<T>(x: T): T` accepts any type and the return type matches the input. Without generics, you would use `any` and lose all type safety. Generic constraints (`<T extends HasLength>`) restrict which types are accepted. Multiple type parameters (`<K, V>`) model relationships between types. In Vibe, generics power Zustand store definitions, IPC message typing, and tool result wrappers — any place where the same structure works with different content types.",
          codeExample: `// Generic function
function first<T>(arr: T[]): T | undefined {
    return arr[0];
}

const num = first([1, 2, 3]);    // number | undefined
const str = first(['a', 'b']);    // string | undefined

// Generic with constraint
interface HasId { id: string; }

function findById<T extends HasId>(items: T[], id: string): T | undefined {
    return items.find(item => item.id === id);
}

// Generic type
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function parseNumber(s: string): Result<number> {
    const n = Number(s);
    if (isNaN(n)) return { ok: false, error: \`not a number: \${s}\` };
    return { ok: true, value: n };
}`,
          codeLanguage: "typescript",
          quiz: {
            question: "What does `<T extends string>` mean in a generic function signature?",
            options: [
              "T must be exactly the type string",
              "T must be a string or any subtype of string (including literal string types)",
              "T is automatically converted to a string",
              "T can be any type, but is used as a string inside the function",
            ],
            correct: 1,
            explanation: "The constraint `extends string` means T must be assignable to string. This includes the string type itself and literal string types like 'hello' or 'world'.",
          },
          challenge: {
            description: "Read a JSON line from stdin containing an array of objects with 'id' and 'value' fields. Implement a generic function `findById<T extends { id: string }>(items: T[], id: string): T | undefined`. The second line of input is the id to search for. Print the value field if found, or \"not found\".",
            starterCode: `import * as readline from 'readline';

// TODO: implement findById generic function

const rl = readline.createInterface({ input: process.stdin });
const lines: string[] = [];
rl.on('line', (line: string) => {
    lines.push(line.trim());
    if (lines.length === 2) {
        // TODO: parse the array from lines[0], search for id in lines[1]
        // TODO: print the value field or "not found"
        rl.close();
    }
});`,
            language: "typescript",
            hints: [
              "JSON.parse(lines[0]) gives you the array of objects",
              "Define the item type as { id: string; value: string }",
              "Use optional chaining: result?.value ?? 'not found'",
            ],
            xpReward: 20,
            testCases: [
              { name: "Found", input: '[{"id":"a","value":"alpha"},{"id":"b","value":"beta"}]\nb', expectedOutput: "beta" },
              { name: "Not found", input: '[{"id":"x","value":"ex"}]\nz', expectedOutput: "not found" },
              { name: "First element", input: '[{"id":"1","value":"one"},{"id":"2","value":"two"}]\n1', expectedOutput: "one" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m2-l2",
          title: "Utility Types",
          theory: "TypeScript ships with built-in utility types that transform existing types. `Partial<T>` makes all properties optional — perfect for update functions. `Required<T>` makes all properties required. `Pick<T, K>` selects a subset of properties. `Omit<T, K>` removes properties. `Record<K, V>` creates an object type with keys K and values V. `Readonly<T>` prevents mutation. These compose: `Partial<Pick<User, 'name' | 'email'>>` creates a type where name and email are both optional. Utility types avoid repeating interface definitions for every variation.",
          codeExample: `interface User {
    id: string;
    name: string;
    email: string;
    role: 'admin' | 'user';
    createdAt: Date;
}

// Partial — all fields optional (for updates)
type UserUpdate = Partial<Pick<User, 'name' | 'email' | 'role'>>;

// Omit — exclude fields (for creation)
type NewUser = Omit<User, 'id' | 'createdAt'>;

// Record — typed dictionary
type RoleCount = Record<User['role'], number>;
const counts: RoleCount = { admin: 3, user: 42 };

// Readonly — immutable
type FrozenUser = Readonly<User>;

function updateUser(id: string, changes: UserUpdate): void {
    // changes.name might be undefined — all fields are optional
    console.log(\`updating \${id}\`, changes);
}`,
          codeLanguage: "typescript",
          quiz: {
            question: "What does `Pick<User, 'name' | 'email'>` produce?",
            options: [
              "A User with name and email removed",
              "A new type with only name and email from User",
              "A User where name and email are optional",
              "A User where name and email are readonly",
            ],
            correct: 1,
            explanation: "Pick<T, K> creates a new type by selecting only the specified properties from T. Pick<User, 'name' | 'email'> has only those two properties with their original types.",
          },
          challenge: {
            description: "Read a JSON line from stdin representing a full user: {\"id\":\"...\",\"name\":\"...\",\"email\":\"...\",\"role\":\"...\"}. Define a User interface. Use Omit to create a type without 'id'. Print the result of removing the id field from the parsed object as JSON.",
            starterCode: `import * as readline from 'readline';

// TODO: define User interface with id, name, email, role
// TODO: define PublicUser = Omit<User, 'id'>

// TODO: implement function stripId(user: User): PublicUser

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    // TODO: parse, strip id, print as JSON
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Use destructuring: const { id, ...rest } = user; return rest",
              "JSON.stringify produces compact JSON by default",
              "The output should not contain the id field",
            ],
            xpReward: 20,
            testCases: [
              { name: "Strip id", input: '{"id":"1","name":"Alice","email":"a@b.com","role":"admin"}', expectedOutput: '{"name":"Alice","email":"a@b.com","role":"admin"}' },
              { name: "Different user", input: '{"id":"99","name":"Bob","email":"b@c.com","role":"user"}', expectedOutput: '{"name":"Bob","email":"b@c.com","role":"user"}' },
              { name: "Empty strings", input: '{"id":"x","name":"","email":"","role":"user"}', expectedOutput: '{"name":"","email":"","role":"user"}' },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m2-l3",
          title: "Conditional Types",
          theory: "Conditional types follow the pattern `T extends U ? X : Y` — if T is assignable to U, the type is X, otherwise Y. Combined with `infer`, they can extract types from complex structures: `type ReturnType<T> = T extends (...args: any[]) => infer R ? R : never` extracts a function's return type. Conditional types distribute over unions: `IsString<'a' | 1>` evaluates `IsString<'a'> | IsString<1>`. This distribution enables powerful type-level filtering and transformation. They are the if/else of the type system, enabling types that adapt based on their inputs.",
          codeExample: `// Basic conditional type
type IsString<T> = T extends string ? 'yes' : 'no';
type A = IsString<'hello'>; // 'yes'
type B = IsString<42>;      // 'no'

// Extract return type using infer
type GetReturn<T> = T extends (...args: any[]) => infer R ? R : never;
type R1 = GetReturn<() => string>;           // string
type R2 = GetReturn<(x: number) => boolean>; // boolean

// Practical: extract element type from arrays
type ElementOf<T> = T extends (infer E)[] ? E : T;
type E1 = ElementOf<string[]>;  // string
type E2 = ElementOf<number>;    // number (not an array, returns T)

// Filter union members
type OnlyStrings<T> = T extends string ? T : never;
type S = OnlyStrings<'a' | 1 | 'b' | true>; // 'a' | 'b'`,
          codeLanguage: "typescript",
          quiz: {
            question: "What does `infer R` do inside a conditional type like `T extends (...args: any[]) => infer R ? R : never`?",
            options: [
              "It declares a new variable R at runtime",
              "It extracts and captures the matched portion of the type for use in the true branch",
              "It creates a generic parameter R",
              "It asserts that R is the return type",
            ],
            correct: 1,
            explanation: "`infer R` introduces a type variable that TypeScript fills in by pattern-matching. In the true branch, R holds whatever type was matched — here, the return type of the function.",
          },
          challenge: {
            description: "This is a type-level challenge. Read a line from stdin describing a type ('string[]', 'number[]', 'boolean', etc.). Print what ElementOf<T> would resolve to. For arrays, print the element type. For non-arrays, print the type itself. Handle: 'string[]' -> 'string', 'number[]' -> 'number', 'boolean' -> 'boolean'.",
            starterCode: `import * as readline from 'readline';

// TODO: implement function elementOf(typeStr: string): string
// If typeStr ends with '[]', return the element type
// Otherwise return the type itself

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    // TODO: call elementOf and print result
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Check if the string ends with '[]' using .endsWith('[]')",
              "If it does, slice off the last 2 characters to get the element type",
              "Otherwise return the string unchanged",
            ],
            xpReward: 20,
            testCases: [
              { name: "String array", input: "string[]", expectedOutput: "string" },
              { name: "Number array", input: "number[]", expectedOutput: "number" },
              { name: "Non-array", input: "boolean", expectedOutput: "boolean" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m2-l4",
          title: "Mapped Types",
          theory: "Mapped types iterate over the keys of a type and transform each property. The syntax `{ [K in keyof T]: NewType }` creates a new type by mapping each key K of T. You can add or remove modifiers: `+readonly` / `-readonly` and `+?` / `-?`. Key remapping with `as` filters or renames keys: `{ [K in keyof T as Uppercase<K & string>]: T[K] }` uppercases all keys. TypeScript's built-in utility types (Partial, Required, Readonly, Pick) are all implemented as mapped types internally. Understanding mapped types lets you create project-specific utilities that enforce conventions at the type level.",
          codeExample: `// Basic mapped type — make everything nullable
type Nullable<T> = { [K in keyof T]: T[K] | null };

interface Config {
    host: string;
    port: number;
    debug: boolean;
}

type NullableConfig = Nullable<Config>;
// { host: string | null; port: number | null; debug: boolean | null }

// Key remapping with 'as'
type Getters<T> = {
    [K in keyof T as \`get\${Capitalize<K & string>}\`]: () => T[K];
};

type ConfigGetters = Getters<Config>;
// { getHost: () => string; getPort: () => number; getDebug: () => boolean }

// Filter keys by value type
type StringKeys<T> = {
    [K in keyof T as T[K] extends string ? K : never]: T[K];
};
type OnlyStrings = StringKeys<Config>; // { host: string }`,
          codeLanguage: "typescript",
          quiz: {
            question: "What does `[K in keyof T as T[K] extends string ? K : never]: T[K]` do?",
            options: [
              "Makes all properties optional",
              "Removes string properties from T",
              "Keeps only the properties of T whose values are strings",
              "Converts all property values to strings",
            ],
            correct: 2,
            explanation: "The `as` clause with a conditional type filters keys. When T[K] extends string, the key is kept (K). When it doesn't, the key maps to `never`, which removes it from the result.",
          },
          challenge: {
            description: "Read a JSON object from stdin. Create getter-style output: for each key, print \"get<Key>() -> <value>\" where Key is capitalized. Print one getter per line, sorted alphabetically by getter name.",
            starterCode: `import * as readline from 'readline';

function capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const obj = JSON.parse(line.trim());
    // TODO: for each key, print "get<CapitalizedKey>() -> <value>"
    // TODO: sort alphabetically by getter name
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Use Object.keys(obj).sort() to get sorted keys",
              "For each key, capitalize it and format: `get${capitalize(key)}() -> ${obj[key]}`",
              "Values can be printed directly via string interpolation",
            ],
            xpReward: 20,
            testCases: [
              { name: "Two keys", input: '{"port":8080,"host":"localhost"}', expectedOutput: "getHost() -> localhost\ngetPort() -> 8080" },
              { name: "Single key", input: '{"name":"vibe"}', expectedOutput: "getName() -> vibe" },
              { name: "Three keys", input: '{"c":3,"a":1,"b":2}', expectedOutput: "getA() -> 1\ngetB() -> 2\ngetC() -> 3" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m2-l5",
          title: "Template Literal Types",
          theory: "Template literal types apply string interpolation at the type level. `type Endpoint = \`/api/\${string}\`` restricts strings to those starting with '/api/'. Combined with union types, they generate all combinations: `type Color = 'red' | 'blue'; type Size = 'sm' | 'lg'; type Variant = \`\${Color}-\${Size}\`` produces 'red-sm' | 'red-lg' | 'blue-sm' | 'blue-lg'. Intrinsic string manipulation types like `Uppercase<T>`, `Lowercase<T>`, `Capitalize<T>`, and `Uncapitalize<T>` transform literal types. This is how libraries like Prisma and tRPC generate typed APIs from schemas.",
          codeExample: `// Template literal type
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
type ApiPath = '/users' | '/posts';
type Route = \`\${HttpMethod} \${ApiPath}\`;
// 'GET /users' | 'GET /posts' | 'POST /users' | ... (8 total)

// String manipulation types
type EventName = 'click' | 'focus' | 'blur';
type Handler = \`on\${Capitalize<EventName>}\`;
// 'onClick' | 'onFocus' | 'onBlur'

// Practical: CSS-like property type
type CssUnit = 'px' | 'rem' | 'em' | '%';
type CssValue = \`\${number}\${CssUnit}\`;

function setWidth(val: CssValue): string {
    return \`width: \${val}\`;
}

console.log(setWidth('100px'));
console.log(setWidth('2.5rem'));`,
          codeLanguage: "typescript",
          quiz: {
            question: "How many members does `\\`${'a'|'b'}-${'x'|'y'|'z'}\\`` produce?",
            options: [
              "5 (sum of members)",
              "6 (product of members: 2 * 3)",
              "2 (first union only)",
              "3 (second union only)",
            ],
            correct: 1,
            explanation: "Template literal types with unions produce the cartesian product. 2 options times 3 options gives 6 combinations: 'a-x', 'a-y', 'a-z', 'b-x', 'b-y', 'b-z'.",
          },
          challenge: {
            description: "Read two lines from stdin: a comma-separated list of prefixes and a comma-separated list of suffixes. Generate all combinations in \"prefix-suffix\" format. Print them sorted, one per line.",
            starterCode: `import * as readline from 'readline';

const rl = readline.createInterface({ input: process.stdin });
const lines: string[] = [];
rl.on('line', (line: string) => {
    lines.push(line.trim());
    if (lines.length === 2) {
        const prefixes = lines[0].split(',');
        const suffixes = lines[1].split(',');
        // TODO: generate all prefix-suffix combinations
        // TODO: sort and print one per line
        rl.close();
    }
});`,
            language: "typescript",
            hints: [
              "Use nested loops or flatMap: prefixes.flatMap(p => suffixes.map(s => `${p}-${s}`))",
              "Sort the result array with .sort()",
              "Print each combination with console.log",
            ],
            xpReward: 20,
            testCases: [
              { name: "2x2 combinations", input: "red,blue\nsm,lg", expectedOutput: "blue-lg\nblue-sm\nred-lg\nred-sm" },
              { name: "1x3 combinations", input: "on\nclick,focus,blur", expectedOutput: "on-blur\non-click\non-focus" },
              { name: "Single combo", input: "a\nb", expectedOutput: "a-b" },
            ],
          },
          xpReward: 35,
        },
      ],
    },
    // ── Module 3: Patterns & Practice ──
    {
      id: "ts-m3",
      title: "Patterns & Practice",
      description: "Type guards, discriminated unions, declaration merging, and module patterns for real-world TypeScript.",
      lessons: [
        {
          id: "ts-m3-l1",
          title: "Type Guards",
          theory: "Type guards are functions that narrow a type at runtime while informing the compiler. A user-defined type guard has the return type `x is SomeType`. Inside the guard, you perform runtime checks (property existence, typeof, instanceof), and when the guard returns true, TypeScript narrows the type in the calling scope. This bridges the gap between runtime values and compile-time types. Without type guards, you would need unsafe casts. Common patterns include checking for discriminant properties (`'kind' in obj`), validating API responses, and parsing unknown input from JSON or user input.",
          codeExample: `interface Fish { swim: () => void; name: string; }
interface Bird { fly: () => void; name: string; }

// User-defined type guard
function isFish(pet: Fish | Bird): pet is Fish {
    return 'swim' in pet;
}

// Using the guard
function move(pet: Fish | Bird): string {
    if (isFish(pet)) {
        // TypeScript knows pet is Fish here
        return \`\${pet.name} swims\`;
    }
    // TypeScript knows pet is Bird here
    return \`\${pet.name} flies\`;
}

// Guard for unknown data (e.g., API response)
function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string');
}`,
          codeLanguage: "typescript",
          quiz: {
            question: "What makes `function isX(val: unknown): val is X` different from `function isX(val: unknown): boolean`?",
            options: [
              "They behave identically at runtime and compile time",
              "The 'val is X' version narrows the type in the calling code when it returns true",
              "The 'val is X' version throws an error if the value is not X",
              "The 'val is X' version only works with class instances",
            ],
            correct: 1,
            explanation: "A type predicate (val is X) tells the compiler to narrow the type. After `if (isX(val))`, TypeScript treats val as X inside that block. A boolean return does not provide this narrowing.",
          },
          challenge: {
            description: "Read a JSON line from stdin. It can be either {\"type\":\"text\",\"content\":\"...\"} or {\"type\":\"image\",\"url\":\"...\",\"width\":N}. Write type guards and print either \"Text: <content>\" or \"Image: <url> (<width>px)\".",
            starterCode: `import * as readline from 'readline';

interface TextMsg { type: 'text'; content: string; }
interface ImageMsg { type: 'image'; url: string; width: number; }
type Message = TextMsg | ImageMsg;

// TODO: implement isTextMsg type guard
// TODO: implement isImageMsg type guard

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const msg: unknown = JSON.parse(line.trim());
    // TODO: use type guards to determine type and print
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Check if typeof msg === 'object' && msg !== null && 'type' in msg first",
              "Then check (msg as any).type === 'text' for the text guard",
              "Print format: \"Text: content\" or \"Image: url (Npx)\"",
            ],
            xpReward: 20,
            testCases: [
              { name: "Text message", input: '{"type":"text","content":"hello world"}', expectedOutput: "Text: hello world" },
              { name: "Image message", input: '{"type":"image","url":"pic.png","width":800}', expectedOutput: "Image: pic.png (800px)" },
              { name: "Another text", input: '{"type":"text","content":"test"}', expectedOutput: "Text: test" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m3-l2",
          title: "Discriminated Unions",
          theory: "Discriminated unions combine literal types with union types and type narrowing into a powerful pattern. Each member of the union has a common property (the discriminant, usually called `kind` or `type`) with a unique literal type value. TypeScript narrows the type when you switch or check on the discriminant. This pattern models state machines, API responses, AST nodes, Redux actions, and any scenario where an object can be one of several shapes. The exhaustiveness guarantee (using `never` in the default case) ensures that adding a new variant forces you to handle it everywhere.",
          codeExample: `// State machine for network request
type RequestState =
    | { status: 'idle' }
    | { status: 'loading'; startedAt: number }
    | { status: 'success'; data: string; completedAt: number }
    | { status: 'error'; error: string; retryCount: number };

function render(state: RequestState): string {
    switch (state.status) {
        case 'idle':
            return 'Ready to fetch';
        case 'loading':
            return \`Loading since \${state.startedAt}...\`;
        case 'success':
            return \`Data: \${state.data}\`;
        case 'error':
            return \`Error: \${state.error} (retries: \${state.retryCount})\`;
    }
}`,
          codeLanguage: "typescript",
          quiz: {
            question: "What is the discriminant in `{ status: 'loading'; startedAt: number } | { status: 'error'; error: string }`?",
            options: [
              "The entire object shape",
              "The 'status' property, because it has unique literal values in each variant",
              "The 'startedAt' and 'error' properties",
              "There is no discriminant — this is a regular union",
            ],
            correct: 1,
            explanation: "The 'status' property is the discriminant because it exists in all variants with a unique literal type value in each. TypeScript uses this to narrow the union.",
          },
          challenge: {
            description: "Read a JSON line representing an API result: either {\"status\":\"ok\",\"data\":\"...\"} or {\"status\":\"error\",\"code\":N,\"message\":\"...\"}. Define a discriminated union. Print \"Data: <data>\" for success, or \"Error <code>: <message>\" for errors.",
            starterCode: `import * as readline from 'readline';

// TODO: define Success and Failure types with 'status' discriminant
// TODO: define ApiResult = Success | Failure

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    // TODO: parse, narrow on status, and print
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Success: { status: 'ok'; data: string } and Failure: { status: 'error'; code: number; message: string }",
              "Use a switch or if/else on result.status",
              "TypeScript narrows automatically after the status check",
            ],
            xpReward: 20,
            testCases: [
              { name: "Success", input: '{"status":"ok","data":"payload here"}', expectedOutput: "Data: payload here" },
              { name: "Error", input: '{"status":"error","code":404,"message":"not found"}', expectedOutput: "Error 404: not found" },
              { name: "Server error", input: '{"status":"error","code":500,"message":"internal"}', expectedOutput: "Error 500: internal" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m3-l3",
          title: "Declaration Merging",
          theory: "TypeScript allows multiple declarations of the same name to merge together. Interfaces merge automatically: declaring `interface Window { customProp: string }` adds customProp to the existing Window interface. This is how TypeScript extends built-in types and third-party libraries without modifying their source. Namespaces merge with classes and functions to add static properties. Module augmentation (`declare module 'express' { ... }`) extends imported types. This pattern is essential in large codebases where multiple files contribute to a single type definition, like Vibe's IPC channel types spread across main and renderer.",
          codeExample: `// Interface merging — same name, properties combine
interface Config {
    host: string;
    port: number;
}

interface Config {
    debug: boolean;
    logLevel: string;
}

// Merged result: Config has all 4 properties
const config: Config = {
    host: 'localhost',
    port: 8080,
    debug: true,
    logLevel: 'info',
};

// Module augmentation (conceptual)
// declare module 'express' {
//     interface Request {
//         userId?: string;
//     }
// }

// Namespace merging with function
function greet(name: string): string {
    return \`Hello, \${name}\`;
}
namespace greet {
    export const defaultName = 'World';
}

console.log(greet(greet.defaultName));`,
          codeLanguage: "typescript",
          quiz: {
            question: "What happens when you declare the same interface name twice in TypeScript?",
            options: [
              "A compile error — duplicate identifier",
              "The second declaration overwrites the first",
              "The declarations merge — all properties from both are combined",
              "Only the first declaration is used",
            ],
            correct: 2,
            explanation: "TypeScript merges interface declarations with the same name. All properties from all declarations combine into a single interface. This is a deliberate feature for extensibility.",
          },
          challenge: {
            description: "Read two JSON lines from stdin. Each represents partial config: e.g., {\"host\":\"localhost\"} and {\"port\":8080,\"debug\":true}. Merge them into a single object and print the merged result as JSON with keys sorted alphabetically.",
            starterCode: `import * as readline from 'readline';

const rl = readline.createInterface({ input: process.stdin });
const lines: string[] = [];
rl.on('line', (line: string) => {
    lines.push(line.trim());
    if (lines.length === 2) {
        // TODO: parse both JSON objects
        // TODO: merge them using spread operator
        // TODO: print with sorted keys
        rl.close();
    }
});`,
            language: "typescript",
            hints: [
              "Use { ...obj1, ...obj2 } to merge objects",
              "Use Object.keys(merged).sort() to get sorted keys",
              "Build a new object with sorted keys: Object.fromEntries(sortedKeys.map(k => [k, merged[k]]))",
            ],
            xpReward: 20,
            testCases: [
              { name: "Merge configs", input: '{"host":"localhost"}\n{"port":8080,"debug":true}', expectedOutput: '{"debug":true,"host":"localhost","port":8080}' },
              { name: "Overlapping keys", input: '{"a":1,"b":2}\n{"b":3,"c":4}', expectedOutput: '{"a":1,"b":3,"c":4}' },
              { name: "Single property each", input: '{"x":10}\n{"y":20}', expectedOutput: '{"x":10,"y":20}' },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m3-l4",
          title: "Module Patterns",
          theory: "TypeScript supports ES modules (`import`/`export`) and CommonJS (`require`/`module.exports`). Named exports (`export function foo()`) allow multiple exports per file and enable tree-shaking. Default exports (`export default class Foo`) are convenient but harder to refactor. Re-exports (`export { foo } from './bar'`) create barrel files that simplify imports. The `type` keyword in imports (`import type { Foo }`) ensures the import is erased at compile time, avoiding circular dependency issues. In Vibe, each store, component, and utility module uses named exports for clarity and IDE discoverability.",
          codeExample: `// Named exports (preferred)
export interface ToolResult {
    success: boolean;
    output: string;
}

export function formatResult(result: ToolResult): string {
    const prefix = result.success ? '[OK]' : '[FAIL]';
    return \`\${prefix} \${result.output}\`;
}

// Type-only export — erased at compile time
export type { ToolResult as Result };

// Re-export pattern (barrel file: index.ts)
// export { formatResult } from './formatter';
// export type { ToolResult } from './types';

// Default export (less common in Vibe)
// export default class Agent { ... }`,
          codeLanguage: "typescript",
          quiz: {
            question: "What is the benefit of `import type { Foo }` over `import { Foo }`?",
            options: [
              "It makes Foo immutable",
              "It is faster at runtime",
              "It ensures the import is erased during compilation, avoiding runtime side effects and circular deps",
              "It allows importing private types",
            ],
            correct: 2,
            explanation: "`import type` is completely removed during compilation. It prevents the module from being loaded at runtime just for types, which avoids circular dependency issues and reduces bundle size.",
          },
          challenge: {
            description: "Read a JSON line containing an array of {\"name\":\"...\",\"exported\":boolean} items. Print only the exported items' names, one per line, sorted alphabetically. This simulates filtering a module's public API.",
            starterCode: `import * as readline from 'readline';

interface ModuleItem {
    name: string;
    exported: boolean;
}

// TODO: implement function getPublicApi(items: ModuleItem[]): string[]

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const items: ModuleItem[] = JSON.parse(line.trim());
    // TODO: get public API and print each name
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Use .filter(item => item.exported) to get only exported items",
              "Use .map(item => item.name) to extract names",
              "Sort with .sort() and print each on its own line",
            ],
            xpReward: 20,
            testCases: [
              { name: "Mixed exports", input: '[{"name":"foo","exported":true},{"name":"bar","exported":false},{"name":"baz","exported":true}]', expectedOutput: "baz\nfoo" },
              { name: "All exported", input: '[{"name":"b","exported":true},{"name":"a","exported":true}]', expectedOutput: "a\nb" },
              { name: "None exported", input: '[{"name":"x","exported":false}]', expectedOutput: "" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "ts-m3-l5",
          title: "Branded Types & Nominal Typing",
          theory: "TypeScript is structurally typed — two types with the same shape are interchangeable. This means `type UserId = string` and `type PostId = string` are the same type, so you can accidentally pass a PostId where a UserId is expected. Branded types fix this by adding a phantom property: `type UserId = string & { __brand: 'UserId' }`. The brand exists only at the type level (no runtime cost) but prevents mixing types. A creation function `function userId(id: string): UserId { return id as UserId; }` is the controlled entry point. This pattern is used in financial code (preventing mixing of currencies), ID types, and validated data (NonEmptyString, PositiveNumber).",
          codeExample: `// Branded types — prevent mixing structurally identical types
type UserId = string & { readonly __brand: 'UserId' };
type PostId = string & { readonly __brand: 'PostId' };

function userId(id: string): UserId {
    return id as UserId;
}

function postId(id: string): PostId {
    return id as PostId;
}

function getUser(id: UserId): string {
    return \`User: \${id}\`;
}

const uid = userId("user-123");
const pid = postId("post-456");

console.log(getUser(uid));   // OK
// console.log(getUser(pid)); // ERROR: PostId not assignable to UserId

// Branded number: PositiveNumber
type Positive = number & { readonly __brand: 'Positive' };
function positive(n: number): Positive | null {
    return n > 0 ? (n as Positive) : null;
}`,
          codeLanguage: "typescript",
          quiz: {
            question: "Why does `type UserId = string` NOT prevent passing a PostId (also string) to a function expecting UserId?",
            options: [
              "TypeScript type aliases are lazy-evaluated",
              "TypeScript uses structural typing — both resolve to string, so they are interchangeable",
              "Type aliases cannot be used in function parameters",
              "String types are special and always interchangeable",
            ],
            correct: 1,
            explanation: "TypeScript's structural type system considers two types equivalent if they have the same structure. Both UserId and PostId are just 'string', so the compiler treats them identically.",
          },
          challenge: {
            description: "Read a line from stdin with a type prefix and value, like \"user abc123\" or \"post xyz789\". Validate that the prefix is either \"user\" or \"post\". Print \"UserId: <value>\" or \"PostId: <value>\". If the prefix is neither, print \"invalid type: <prefix>\".",
            starterCode: `import * as readline from 'readline';

// These branded types exist at the type level only
type UserId = string & { readonly __brand: 'UserId' };
type PostId = string & { readonly __brand: 'PostId' };

function createUserId(s: string): UserId { return s as UserId; }
function createPostId(s: string): PostId { return s as PostId; }

// TODO: implement function formatId that takes a prefix and value, returns a string

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
    const [prefix, value] = line.trim().split(' ');
    // TODO: use prefix to create the right branded type and print
    rl.close();
});`,
            language: "typescript",
            hints: [
              "Switch on prefix: 'user' creates UserId, 'post' creates PostId",
              "The branded types are purely for type safety — at runtime they are just strings",
              "Default case prints the invalid type message",
            ],
            xpReward: 20,
            testCases: [
              { name: "User ID", input: "user abc123", expectedOutput: "UserId: abc123" },
              { name: "Post ID", input: "post xyz789", expectedOutput: "PostId: xyz789" },
              { name: "Invalid prefix", input: "comment hello", expectedOutput: "invalid type: comment" },
            ],
          },
          xpReward: 35,
        },
      ],
    },
  ],
};

// ─────────────────────────────────────────────────
//  RUST TRACK
// ─────────────────────────────────────────────────
export const RUST_TRACK: Track = {
  id: "rust",
  language: "Rust",
  icon: "\ud83e\udd80",
  color: "#DEA584",
  description: "Rust for memory-safe systems programming, security tools, and high-performance code.",
  vibeContext: "Rust's ownership model prevents the memory bugs that security tools exploit — understanding it makes you both a better builder and breaker.",
  modules: [
    // ── Module 1: Ownership & Basics ──
    {
      id: "rust-m1",
      title: "Ownership & Basics",
      description: "Variables, ownership, borrowing, and string types — Rust's unique approach to memory safety.",
      lessons: [
        {
          id: "rust-m1-l1",
          title: "Variables & Mutability",
          theory: "Rust variables are immutable by default — you must explicitly opt into mutability with `mut`. This is the opposite of most languages and prevents accidental state changes. Immutability enables the compiler to make stronger guarantees about data races and thread safety. Constants (`const`) are always immutable and must have a type annotation. Shadowing lets you reuse a variable name with a new type or value using `let` again, which is different from mutation — it creates a new binding. Rust's type inference is powerful: `let x = 5` infers `i32`, but you can specify `let x: u64 = 5` when needed.",
          codeExample: `use std::io;

fn main() {
    // Immutable by default
    let name = "Rust";
    // name = "Go";  // ERROR: cannot assign twice

    // Mutable variable
    let mut counter = 0;
    counter += 1;
    println!("{}: {}", name, counter);

    // Shadowing — new binding, can change type
    let x = "42";
    let x: i32 = x.parse().unwrap();
    println!("parsed: {}", x);

    // Type annotations
    let port: u16 = 8080;
    let pi: f64 = 3.14159;
    println!("port: {}, pi: {:.2}", port, pi);
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What is the difference between shadowing (`let x = ...` again) and mutability (`let mut x`)?",
            options: [
              "They are the same thing with different syntax",
              "Shadowing creates a new variable binding (can change type), mut allows modifying the same binding",
              "Shadowing only works in inner scopes, mut works anywhere",
              "Mut is faster because it reuses memory",
            ],
            correct: 1,
            explanation: "Shadowing creates an entirely new variable that happens to reuse the name — it can even have a different type. `mut` allows in-place modification of the same variable and type.",
          },
          challenge: {
            description: "Read a line from stdin containing a number. Parse it into an integer, multiply by 2, and print the result. Use shadowing to convert the string to a number.",
            starterCode: `use std::io;

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let input = input.trim();
    // TODO: shadow input by parsing to i64
    // TODO: multiply by 2 and print
}`,
            language: "rust",
            hints: [
              "Use let input: i64 = input.parse().unwrap() to shadow with a new type",
              "Then let result = input * 2",
              "Use println!(\"{}\", result) to print",
            ],
            xpReward: 15,
            testCases: [
              { name: "Basic doubling", input: "21", expectedOutput: "42" },
              { name: "Zero", input: "0", expectedOutput: "0" },
              { name: "Negative", input: "-5", expectedOutput: "-10" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "rust-m1-l2",
          title: "Ownership & Borrowing",
          theory: "Ownership is Rust's core innovation: every value has exactly one owner, and when the owner goes out of scope, the value is dropped (freed). Assignment moves ownership — after `let b = a`, using `a` is a compile error. This eliminates use-after-free, double-free, and dangling pointer bugs at compile time, with zero runtime cost. Borrowing (`&x`) lets you reference a value without taking ownership. Immutable borrows (`&T`) allow many simultaneous readers. Mutable borrows (`&mut T`) allow exactly one writer and no readers. These rules are enforced at compile time by the borrow checker.",
          codeExample: `fn main() {
    // Ownership moves on assignment
    let s1 = String::from("hello");
    let s2 = s1;
    // println!("{}", s1); // ERROR: s1 was moved

    // Borrowing — immutable reference
    let s3 = String::from("world");
    let len = calculate_length(&s3);
    println!("{} has length {}", s3, len); // s3 still valid

    // Mutable borrow
    let mut s4 = String::from("hello");
    change(&mut s4);
    println!("{}", s4); // "hello, world"
}

fn calculate_length(s: &String) -> usize {
    s.len()
}

fn change(s: &mut String) {
    s.push_str(", world");
}`,
          codeLanguage: "rust",
          quiz: {
            question: "After `let b = a;` where `a` is a String, what happens if you try to use `a`?",
            options: [
              "It works fine — strings are copied",
              "Compile error — ownership moved to b, a is no longer valid",
              "Runtime error — dangling pointer",
              "a becomes an empty string",
            ],
            correct: 1,
            explanation: "String does not implement Copy, so assignment moves ownership. After the move, `a` is invalid and the compiler prevents its use, eliminating use-after-free bugs.",
          },
          challenge: {
            description: "Read a line from stdin. Write a function `first_word(s: &str) -> &str` that returns the first word (up to the first space, or the whole string if no space). Print the first word.",
            starterCode: `use std::io;

// TODO: implement first_word(s: &str) -> &str

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let input = input.trim();
    // TODO: call first_word and print the result
}`,
            language: "rust",
            hints: [
              "Use s.find(' ') which returns Option<usize>",
              "If Some(idx), return &s[..idx]. If None, return s (the whole string)",
              "The function borrows s and returns a slice — no ownership transfer needed",
            ],
            xpReward: 15,
            testCases: [
              { name: "Multiple words", input: "hello world", expectedOutput: "hello" },
              { name: "Single word", input: "rust", expectedOutput: "rust" },
              { name: "Three words", input: "one two three", expectedOutput: "one" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "rust-m1-l3",
          title: "References & Lifetimes Intro",
          theory: "Lifetimes ensure that references never outlive the data they point to. Most of the time, the compiler infers lifetimes automatically (lifetime elision). When it cannot, you annotate with `'a`: `fn longest<'a>(x: &'a str, y: &'a str) -> &'a str`. This tells the compiler that the returned reference lives as long as the shorter of the two inputs. Lifetimes are not about how long data lives — they are about proving to the compiler that references are always valid. The `'static` lifetime means the reference lives for the entire program (string literals have this). Understanding lifetimes deeply is rare even among Rust developers, but the basics prevent confusing compiler errors.",
          codeExample: `// Lifetime elision handles most cases automatically
fn first_char(s: &str) -> &str {
    &s[..1]
}

// Explicit lifetimes when compiler needs help
fn longest<'a>(x: &'a str, y: &'a str) -> &'a str {
    if x.len() > y.len() {
        x
    } else {
        y
    }
}

fn main() {
    let s1 = String::from("long string");
    let result;
    {
        let s2 = String::from("hi");
        result = longest(s1.as_str(), s2.as_str());
        println!("longest: {}", result);
    }
    // result cannot be used here if it pointed to s2
    // The lifetime annotation prevents this at compile time
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What does the lifetime annotation `'a` in `fn foo<'a>(x: &'a str) -> &'a str` mean?",
            options: [
              "The function allocates memory that lives for duration 'a",
              "The returned reference is valid for at least as long as the input reference x",
              "The reference lives forever (static lifetime)",
              "The function takes ownership of x for duration 'a",
            ],
            correct: 1,
            explanation: "The lifetime 'a ties the output reference to the input reference. The returned reference is guaranteed to be valid as long as the input x is valid, preventing dangling references.",
          },
          challenge: {
            description: "Read two lines from stdin. Write a function `longer<'a>(a: &'a str, b: &'a str) -> &'a str` that returns whichever string is longer (if equal, return the first). Print the result.",
            starterCode: `use std::io;

// TODO: implement longer<'a>(a: &'a str, b: &'a str) -> &'a str

fn main() {
    let mut line1 = String::new();
    let mut line2 = String::new();
    io::stdin().read_line(&mut line1).unwrap();
    io::stdin().read_line(&mut line2).unwrap();
    let line1 = line1.trim();
    let line2 = line2.trim();
    // TODO: call longer and print the result
}`,
            language: "rust",
            hints: [
              "Compare a.len() >= b.len() to decide which to return",
              "Return a if lengths are equal (first wins)",
              "The lifetime annotation ensures the returned reference is valid",
            ],
            xpReward: 15,
            testCases: [
              { name: "First longer", input: "hello\nhi", expectedOutput: "hello" },
              { name: "Second longer", input: "ab\nabcde", expectedOutput: "abcde" },
              { name: "Equal length", input: "cat\ndog", expectedOutput: "cat" },
            ],
          },
          xpReward: 25,
        },
        {
          id: "rust-m1-l4",
          title: "String Types: String vs &str",
          theory: "Rust has two main string types. `String` is an owned, heap-allocated, growable string. `&str` (string slice) is a borrowed reference to string data — it might point into a String, a string literal, or a substring. String literals like `\"hello\"` are `&'static str` — they are baked into the binary. Converting between them: `&str` to `String` via `.to_string()` or `String::from()`, and `String` to `&str` via `&s` or `s.as_str()`. Functions should usually take `&str` parameters (more flexible — accepts both types) and return `String` when they create new data.",
          codeExample: `fn main() {
    // &str — string literal, static lifetime
    let greeting: &str = "hello";

    // String — owned, heap-allocated
    let mut name = String::from("world");
    name.push_str("!");

    // Concatenation
    let full = format!("{}, {}", greeting, name);
    println!("{}", full);

    // Function taking &str accepts both types
    println!("greeting len: {}", count_chars(greeting));
    println!("name len: {}", count_chars(&name));
}

fn count_chars(s: &str) -> usize {
    s.chars().count()
}`,
          codeLanguage: "rust",
          quiz: {
            question: "Why should functions prefer `&str` parameters over `String`?",
            options: [
              "&str is faster to allocate",
              "&str accepts both String (via auto-deref) and string literals, making the function more flexible",
              "&str has unlimited length while String is capped",
              "There is no difference — they are interchangeable",
            ],
            correct: 1,
            explanation: "Taking &str means the function works with both owned Strings (auto-dereferenced to &str) and string literals (&str). Taking String would force callers to clone their data.",
          },
          challenge: {
            description: "Read a line from stdin. Write a function `reverse_words(s: &str) -> String` that reverses the order of words (not characters). Print the result.",
            starterCode: `use std::io;

// TODO: implement reverse_words(s: &str) -> String

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let input = input.trim();
    // TODO: call reverse_words and print
}`,
            language: "rust",
            hints: [
              "Use s.split_whitespace() to get an iterator of words",
              "Collect into a Vec<&str>, then reverse it, then join with \" \"",
              "Or use .rev() on the iterator: s.split_whitespace().rev().collect::<Vec<_>>().join(\" \")",
            ],
            xpReward: 15,
            testCases: [
              { name: "Three words", input: "hello world rust", expectedOutput: "rust world hello" },
              { name: "Single word", input: "alone", expectedOutput: "alone" },
              { name: "Two words", input: "foo bar", expectedOutput: "bar foo" },
            ],
          },
          xpReward: 25,
        },
      ],
    },
    // ── Module 2: Structs & Enums ──
    {
      id: "rust-m2",
      title: "Structs & Enums",
      description: "Structs, enums, pattern matching, Option, Result — Rust's powerful data modeling tools.",
      lessons: [
        {
          id: "rust-m2-l1",
          title: "Structs & Methods",
          theory: "Structs in Rust are similar to Go — they group named fields into a type. Methods are defined in `impl` blocks, with `&self` for immutable access and `&mut self` for mutable access. Associated functions (no self parameter) act as constructors — `Point::new(1, 2)` is the convention. Unlike OOP languages, there is no inheritance. Rust favors composition and traits for code reuse. Structs can derive common traits with `#[derive(Debug, Clone, PartialEq)]`, getting implementations for free. The `Debug` trait enables `{:?}` formatting, which is invaluable for development.",
          codeExample: `#[derive(Debug)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    // Associated function (constructor)
    fn new(x: f64, y: f64) -> Self {
        Point { x, y }
    }

    // Method — borrows self immutably
    fn distance(&self, other: &Point) -> f64 {
        ((self.x - other.x).powi(2) + (self.y - other.y).powi(2)).sqrt()
    }

    // Method — borrows self mutably
    fn translate(&mut self, dx: f64, dy: f64) {
        self.x += dx;
        self.y += dy;
    }
}

fn main() {
    let mut p1 = Point::new(0.0, 0.0);
    let p2 = Point::new(3.0, 4.0);
    println!("distance: {:.2}", p1.distance(&p2));
    p1.translate(1.0, 1.0);
    println!("{:?}", p1);
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What does `Self` refer to in an `impl Point` block?",
            options: [
              "The current instance of Point",
              "The Point type itself",
              "A reference to the struct fields",
              "The parent trait",
            ],
            correct: 1,
            explanation: "`Self` in an impl block is an alias for the type being implemented. In `impl Point`, `Self` means `Point`. It is commonly used in return types of constructors: `fn new() -> Self`.",
          },
          challenge: {
            description: "Read two lines from stdin, each with two floats (x y). Create a Rectangle struct with width and height computed from the two points (opposite corners). Print the area to 2 decimal places.",
            starterCode: `use std::io;

struct Rectangle {
    width: f64,
    height: f64,
}

impl Rectangle {
    // TODO: implement area(&self) -> f64
}

fn main() {
    let mut line1 = String::new();
    let mut line2 = String::new();
    io::stdin().read_line(&mut line1).unwrap();
    io::stdin().read_line(&mut line2).unwrap();
    // TODO: parse points, create Rectangle, print area
}`,
            language: "rust",
            hints: [
              "Parse each line: split on whitespace, parse to f64",
              "Width = (x2 - x1).abs(), height = (y2 - y1).abs()",
              "Use println!(\"{:.2}\", rect.area()) for 2 decimal places",
            ],
            xpReward: 20,
            testCases: [
              { name: "Simple rectangle", input: "0 0\n3 4", expectedOutput: "12.00" },
              { name: "Negative coords", input: "-1 -1\n1 1", expectedOutput: "4.00" },
              { name: "Same x", input: "5 0\n5 10", expectedOutput: "0.00" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "rust-m2-l2",
          title: "Enums & Pattern Matching",
          theory: "Rust enums are algebraic data types — each variant can hold different data. `enum Shape { Circle(f64), Rect(f64, f64) }` defines two variants with different payloads. `match` is Rust's pattern matching construct and must be exhaustive — every variant must be handled. This is the backbone of Rust's approach to state modeling. Unlike C enums (just integers) or TypeScript discriminated unions (objects with a tag), Rust enums are first-class types with compiler-enforced exhaustiveness. The `if let` syntax handles a single variant concisely when you do not need to match all cases.",
          codeExample: `enum Command {
    Quit,
    Echo(String),
    Move { x: i32, y: i32 },
    Color(u8, u8, u8),
}

fn execute(cmd: Command) {
    match cmd {
        Command::Quit => println!("Quitting"),
        Command::Echo(msg) => println!("{}", msg),
        Command::Move { x, y } => println!("Moving to ({}, {})", x, y),
        Command::Color(r, g, b) => println!("#{:02x}{:02x}{:02x}", r, g, b),
    }
}

fn main() {
    execute(Command::Echo("hello".to_string()));
    execute(Command::Move { x: 10, y: 20 });
    execute(Command::Color(255, 128, 0));
    execute(Command::Quit);
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What happens if a `match` expression does not cover all enum variants?",
            options: [
              "Uncovered variants return a default value",
              "A runtime panic occurs for uncovered variants",
              "A compile error — match must be exhaustive",
              "Uncovered variants are silently ignored",
            ],
            correct: 2,
            explanation: "Rust's match must handle every possible variant. The compiler enforces this, catching missing cases at compile time. Use `_` as a wildcard for a catch-all pattern.",
          },
          challenge: {
            description: "Read a line from stdin: \"circle <radius>\" or \"rect <width> <height>\". Define an enum Shape with Circle(f64) and Rect(f64, f64) variants. Use match to compute and print the area to 2 decimal places.",
            starterCode: `use std::io;

// TODO: define enum Shape with Circle(f64) and Rect(f64, f64)

// TODO: implement fn area(shape: &Shape) -> f64 using match

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let parts: Vec<&str> = input.trim().split_whitespace().collect();
    // TODO: parse input into Shape enum and print area
}`,
            language: "rust",
            hints: [
              "Match on parts[0]: \"circle\" or \"rect\"",
              "Parse parts[1] (and parts[2] for rect) with .parse::<f64>().unwrap()",
              "Use std::f64::consts::PI for circle area",
            ],
            xpReward: 20,
            testCases: [
              { name: "Circle", input: "circle 5", expectedOutput: "78.54" },
              { name: "Rectangle", input: "rect 3 4", expectedOutput: "12.00" },
              { name: "Unit circle", input: "circle 1", expectedOutput: "3.14" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "rust-m2-l3",
          title: "Option & Result",
          theory: "Rust has no null. Instead, `Option<T>` represents a value that might not exist: `Some(value)` or `None`. `Result<T, E>` represents an operation that might fail: `Ok(value)` or `Err(error)`. Both are enums, and you must handle both cases to compile. This eliminates null pointer exceptions entirely. Methods like `.unwrap()` extract the value but panic on None/Err — use only when you are certain the value exists. `.unwrap_or(default)`, `.map()`, `.and_then()` (flatmap), and `?` (early return on error) are the idiomatic ways to handle these types safely.",
          codeExample: `use std::num::ParseIntError;

fn parse_port(s: &str) -> Result<u16, String> {
    let n: u16 = s.parse().map_err(|e: ParseIntError| e.to_string())?;
    if n == 0 {
        return Err("port cannot be 0".to_string());
    }
    Ok(n)
}

fn find_first_even(nums: &[i32]) -> Option<i32> {
    nums.iter().find(|&&x| x % 2 == 0).copied()
}

fn main() {
    // Result handling
    match parse_port("8080") {
        Ok(port) => println!("port: {}", port),
        Err(e) => println!("error: {}", e),
    }

    // Option handling
    let nums = vec![1, 3, 4, 7];
    match find_first_even(&nums) {
        Some(n) => println!("first even: {}", n),
        None => println!("no even numbers"),
    }
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What does the `?` operator do in a function returning `Result<T, E>`?",
            options: [
              "Ignores the error and continues",
              "Panics if the result is an error",
              "Returns early with the error if Err, otherwise unwraps the Ok value",
              "Converts the error to a warning",
            ],
            correct: 2,
            explanation: "The ? operator is syntactic sugar for 'if this is Err, return the error from the current function. If Ok, unwrap the value.' It makes error propagation concise.",
          },
          challenge: {
            description: "Read a line of space-separated integers from stdin. Find the first negative number and print \"found: <number>\". If there are none, print \"all positive\". Use Option and match.",
            starterCode: `use std::io;

fn find_negative(nums: &[i32]) -> Option<i32> {
    // TODO: return the first negative number, or None
    None
}

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let nums: Vec<i32> = input.trim().split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    // TODO: use match on find_negative to print the result
}`,
            language: "rust",
            hints: [
              "Use nums.iter().find(|&&x| x < 0).copied() to find the first negative",
              "Match on Some(n) and None to decide what to print",
              "Or use a for loop with an early return wrapped in Some()",
            ],
            xpReward: 20,
            testCases: [
              { name: "Has negative", input: "1 3 -5 7", expectedOutput: "found: -5" },
              { name: "All positive", input: "1 2 3", expectedOutput: "all positive" },
              { name: "First is negative", input: "-1 2 3", expectedOutput: "found: -1" },
            ],
          },
          xpReward: 35,
        },
        {
          id: "rust-m2-l4",
          title: "Error Handling with ?",
          theory: "The `?` operator chains error handling elegantly. In a function returning `Result<T, E>`, applying `?` to a Result either unwraps the Ok value or returns early with the error. For this to work, errors must be convertible — the `From` trait handles automatic conversion. `Box<dyn std::error::Error>` is the catch-all error type that accepts any error. For production code, libraries like `anyhow` (for applications) and `thiserror` (for libraries) simplify error type definitions. The pattern of writing small functions that return Result and chaining them with `?` is the heart of Rust error handling.",
          codeExample: `use std::io;
use std::num::ParseIntError;

#[derive(Debug)]
enum AppError {
    Io(io::Error),
    Parse(ParseIntError),
    Validation(String),
}

impl From<io::Error> for AppError {
    fn from(e: io::Error) -> Self { AppError::Io(e) }
}
impl From<ParseIntError> for AppError {
    fn from(e: ParseIntError) -> Self { AppError::Parse(e) }
}

fn read_and_double() -> Result<i32, AppError> {
    let mut buf = String::new();
    io::stdin().read_line(&mut buf)?; // io::Error -> AppError
    let n: i32 = buf.trim().parse()?; // ParseIntError -> AppError
    if n < 0 {
        return Err(AppError::Validation("must be non-negative".into()));
    }
    Ok(n * 2)
}

fn main() {
    match read_and_double() {
        Ok(val) => println!("{}", val),
        Err(e) => println!("error: {:?}", e),
    }
}`,
          codeLanguage: "rust",
          quiz: {
            question: "Why must error types implement `From<SourceError>` for the `?` operator to work?",
            options: [
              "From is required for all Rust types",
              "The ? operator uses From to automatically convert the source error into the function's return error type",
              "From enables pattern matching on errors",
              "From is a marker trait that enables error printing",
            ],
            correct: 1,
            explanation: "When ? encounters an Err, it calls From::from() to convert the inner error type into the function's declared error type. Without this conversion, the types would not match.",
          },
          challenge: {
            description: "Read two lines from stdin: a numerator and a denominator. Parse both as i64. If the denominator is 0, print \"error: division by zero\". If parsing fails, print \"error: invalid number\". Otherwise print the integer division result.",
            starterCode: `use std::io;

fn divide(input: &str) -> Result<i64, String> {
    let lines: Vec<&str> = input.trim().split('\\n').collect();
    // TODO: parse both numbers, handle parse errors
    // TODO: check for zero division
    // TODO: return Ok(a / b)
    Ok(0)
}

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let mut line2 = String::new();
    io::stdin().read_line(&mut line2).unwrap();
    let full = format!("{}\\n{}", input.trim(), line2.trim());
    match divide(&full) {
        Ok(val) => println!("{}", val),
        Err(e) => println!("error: {}", e),
    }
}`,
            language: "rust",
            hints: [
              "Use .parse::<i64>().map_err(|_| \"invalid number\".to_string())? for parsing",
              "Check if b == 0 and return Err(\"division by zero\".to_string())",
              "Split on newline to get numerator and denominator",
            ],
            xpReward: 20,
            testCases: [
              { name: "Normal division", input: "10\n3", expectedOutput: "3" },
              { name: "Division by zero", input: "5\n0", expectedOutput: "error: division by zero" },
              { name: "Invalid input", input: "abc\n2", expectedOutput: "error: invalid number" },
            ],
          },
          xpReward: 35,
        },
      ],
    },
    // ── Module 3: Traits & Generics ──
    {
      id: "rust-m3",
      title: "Traits & Generics",
      description: "Traits, generics, trait bounds, and iterators — Rust's tools for abstraction and code reuse.",
      lessons: [
        {
          id: "rust-m3-l1",
          title: "Traits",
          theory: "Traits define shared behavior — similar to interfaces in Go or TypeScript but with more power. A trait declares method signatures that types must implement. Unlike Go's implicit interfaces, Rust traits are explicit: `impl TraitName for TypeName`. Traits can have default method implementations that types can override. The standard library defines key traits: `Display` for user-facing output, `Debug` for developer output, `Clone` for deep copying, `PartialEq` for comparison. Traits are the foundation of Rust's generics system and are used everywhere — from operator overloading to serialization.",
          codeExample: `use std::fmt;

trait Summary {
    fn summarize(&self) -> String;

    // Default implementation
    fn preview(&self) -> String {
        let s = self.summarize();
        if s.len() > 20 {
            format!("{}...", &s[..20])
        } else {
            s
        }
    }
}

struct Article {
    title: String,
    content: String,
}

impl Summary for Article {
    fn summarize(&self) -> String {
        format!("{}: {}", self.title, self.content)
    }
}

impl fmt::Display for Article {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "[{}]", self.title)
    }
}

fn main() {
    let a = Article {
        title: "Rust Traits".to_string(),
        content: "Traits define shared behavior".to_string(),
    };
    println!("{}", a.summarize());
    println!("{}", a.preview());
    println!("{}", a); // Uses Display
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What is the difference between a trait's required method and a default method?",
            options: [
              "Required methods are faster at runtime",
              "Default methods provide an implementation that types can use as-is or override; required methods must be implemented",
              "Default methods can only call other default methods",
              "There is no difference — they are interchangeable",
            ],
            correct: 1,
            explanation: "Required methods (no body) must be implemented by every type that implements the trait. Default methods (with a body) provide a fallback that types can optionally override.",
          },
          challenge: {
            description: "Read a line with a shape description: \"circle <radius>\" or \"rect <w> <h>\". Define a trait Describe with a method `describe(&self) -> String`. Implement it for Circle and Rectangle. For Circle: \"Circle with radius <r>\", for Rectangle: \"Rectangle <w>x<h>\". Print the description.",
            starterCode: `use std::io;

trait Describe {
    fn describe(&self) -> String;
}

struct Circle { radius: f64 }
struct Rectangle { width: f64, height: f64 }

// TODO: implement Describe for Circle
// TODO: implement Describe for Rectangle

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let parts: Vec<&str> = input.trim().split_whitespace().collect();
    // TODO: parse and print describe()
}`,
            language: "rust",
            hints: [
              "impl Describe for Circle { fn describe(&self) -> String { format!(...) } }",
              "Use format!(\"Circle with radius {}\", self.radius)",
              "Parse the shape type from parts[0] and create the appropriate struct",
            ],
            xpReward: 25,
            testCases: [
              { name: "Circle", input: "circle 5", expectedOutput: "Circle with radius 5" },
              { name: "Rectangle", input: "rect 3 4", expectedOutput: "Rectangle 3x4" },
              { name: "Unit circle", input: "circle 1", expectedOutput: "Circle with radius 1" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "rust-m3-l2",
          title: "Generic Functions",
          theory: "Generics let you write functions and types parameterized over types. `fn largest<T: PartialOrd>(list: &[T]) -> &T` works for any type that supports comparison. Without generics, you would need separate functions for i32, f64, String, etc. Rust generics are monomorphized at compile time — the compiler generates specialized code for each concrete type used. This means zero runtime overhead (unlike Java's type erasure or Go's interface boxing). Generic types (`struct Pair<T> { first: T, second: T }`) and generic implementations make data structures reusable across types.",
          codeExample: `fn largest<T: PartialOrd>(list: &[T]) -> &T {
    let mut largest = &list[0];
    for item in &list[1..] {
        if item > largest {
            largest = item;
        }
    }
    largest
}

#[derive(Debug)]
struct Pair<T> {
    first: T,
    second: T,
}

impl<T: std::fmt::Display> Pair<T> {
    fn show(&self) {
        println!("({}, {})", self.first, self.second);
    }
}

fn main() {
    let numbers = vec![34, 50, 25, 100, 65];
    println!("largest: {}", largest(&numbers));

    let words = vec!["hello", "world", "rust"];
    println!("largest: {}", largest(&words));

    let p = Pair { first: 1, second: 2 };
    p.show();
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What is monomorphization in Rust?",
            options: [
              "Converting all types to a single base type at runtime",
              "The compiler generates specialized code for each concrete type used with a generic, resulting in zero overhead",
              "Limiting generic functions to a single type parameter",
              "Converting generics to trait objects at compile time",
            ],
            correct: 1,
            explanation: "Monomorphization means the compiler creates a separate copy of the generic function for each concrete type (e.g., largest::<i32>, largest::<f64>). This gives the same performance as hand-written specialized functions.",
          },
          challenge: {
            description: "Read a line of space-separated values from stdin. Write a generic function `find_max<T: PartialOrd>(items: &[T]) -> &T` that returns the largest element. Parse the values as i32 and print the max.",
            starterCode: `use std::io;

// TODO: implement find_max<T: PartialOrd>(items: &[T]) -> &T

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let nums: Vec<i32> = input.trim().split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    // TODO: call find_max and print
}`,
            language: "rust",
            hints: [
              "Start with let max = &items[0], then iterate comparing",
              "Use PartialOrd trait bound so > comparison works",
              "Print with println!(\"{}\", find_max(&nums))",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic max", input: "3 7 1 9 4", expectedOutput: "9" },
              { name: "Single element", input: "42", expectedOutput: "42" },
              { name: "Negative numbers", input: "-5 -1 -10", expectedOutput: "-1" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "rust-m3-l3",
          title: "Trait Bounds",
          theory: "Trait bounds constrain generic type parameters: `<T: Display + Clone>` means T must implement both Display and Clone. The `where` clause is syntactically cleaner for complex bounds: `fn foo<T>(x: T) where T: Display + Clone + Send`. Bounds ensure you can only call methods that the type is guaranteed to have. `impl Trait` syntax in return position lets you return 'some type that implements this trait' without naming it — useful for closures and iterators. The `dyn Trait` syntax creates trait objects for dynamic dispatch, trading compile-time monomorphization for runtime flexibility.",
          codeExample: `use std::fmt::Display;

// Multiple bounds with +
fn print_if_positive<T: Display + PartialOrd + Default>(val: T) {
    if val > T::default() {
        println!("positive: {}", val);
    } else {
        println!("not positive: {}", val);
    }
}

// where clause for readability
fn longest_display<T>(x: T, y: T) -> T
where
    T: Display + PartialOrd,
{
    if x >= y { x } else { y }
}

// impl Trait in return position
fn make_greeting(name: &str) -> impl Display {
    format!("Hello, {}!", name)
}

fn main() {
    print_if_positive(42);
    print_if_positive(-3);
    println!("{}", longest_display("abc", "xyz"));
    println!("{}", make_greeting("Rust"));
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What is the difference between `impl Trait` and `dyn Trait`?",
            options: [
              "They are identical — just different syntax",
              "impl Trait uses static dispatch (monomorphized), dyn Trait uses dynamic dispatch (vtable)",
              "dyn Trait is faster because it avoids code duplication",
              "impl Trait works only in function parameters, dyn Trait only in return types",
            ],
            correct: 1,
            explanation: "impl Trait resolves to a concrete type at compile time (static dispatch, zero overhead). dyn Trait uses a vtable pointer for runtime dispatch, allowing different concrete types but with a small indirection cost.",
          },
          challenge: {
            description: "Read a line of space-separated items from stdin. Write a function `join_displayable<T: std::fmt::Display>(items: &[T], sep: &str) -> String` that joins items with the separator. Print the result.",
            starterCode: `use std::fmt::Display;
use std::io;

// TODO: implement join_displayable<T: Display>(items: &[T], sep: &str) -> String

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let nums: Vec<i32> = input.trim().split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    // TODO: call join_displayable with " | " separator and print
}`,
            language: "rust",
            hints: [
              "Use items.iter().map(|x| x.to_string()).collect::<Vec<_>>().join(sep)",
              "The Display bound allows calling .to_string() on each item",
              "This pattern works for any type that implements Display",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic join", input: "1 2 3", expectedOutput: "1 | 2 | 3" },
              { name: "Single item", input: "42", expectedOutput: "42" },
              { name: "Negative numbers", input: "-1 0 1", expectedOutput: "-1 | 0 | 1" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "rust-m3-l4",
          title: "Iterators",
          theory: "Iterators are Rust's primary abstraction for processing sequences. The `Iterator` trait requires one method: `next() -> Option<Self::Item>`. Adapter methods like `.map()`, `.filter()`, `.flat_map()`, `.take()`, `.skip()`, `.zip()`, `.enumerate()`, and `.chain()` transform iterators lazily — no work is done until a consumer (`.collect()`, `.sum()`, `.for_each()`, `.count()`, `.any()`, `.all()`) drives the chain. This lazy evaluation means chained operations are fused into a single loop by the compiler, often matching hand-written loop performance. Iterators are zero-cost abstractions — the compiled code is identical to imperative loops.",
          codeExample: `fn main() {
    let nums = vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

    // Chain of adapters — lazy until collect()
    let even_squares: Vec<i32> = nums.iter()
        .filter(|&&x| x % 2 == 0)
        .map(|&x| x * x)
        .collect();
    println!("{:?}", even_squares); // [4, 16, 36, 64, 100]

    // Sum with fold
    let total: i32 = nums.iter().sum();
    println!("sum: {}", total); // 55

    // Enumerate for index + value
    for (i, val) in nums.iter().enumerate().take(3) {
        println!("[{}] = {}", i, val);
    }

    // Zip two iterators
    let names = vec!["ssh", "http", "https"];
    let ports = vec![22, 80, 443];
    let pairs: Vec<_> = names.iter().zip(ports.iter()).collect();
    println!("{:?}", pairs);
}`,
          codeLanguage: "rust",
          quiz: {
            question: "When does a chain of iterator adapters like `.filter().map().take()` actually execute?",
            options: [
              "Immediately, as each adapter is called",
              "Only when a consuming method like .collect(), .sum(), or .for_each() is called",
              "When the function returns",
              "When the iterator goes out of scope",
            ],
            correct: 1,
            explanation: "Rust iterators are lazy. Adapters like filter and map just build up a chain of transformations. No work happens until a consumer (collect, sum, for_each, etc.) drives the iteration.",
          },
          challenge: {
            description: "Read a line of space-separated integers from stdin. Using iterator methods only (no manual loops), print the sum of squares of all even numbers.",
            starterCode: `use std::io;

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let nums: Vec<i64> = input.trim().split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    // TODO: use .iter().filter().map().sum() to compute sum of squares of even numbers
    // TODO: print the result
}`,
            language: "rust",
            hints: [
              "Filter with .filter(|&&x| x % 2 == 0) for even numbers",
              "Map with .map(|&x| x * x) to square them",
              "Use .sum::<i64>() to add them up",
            ],
            xpReward: 25,
            testCases: [
              { name: "Mixed numbers", input: "1 2 3 4 5", expectedOutput: "20" },
              { name: "All even", input: "2 4 6", expectedOutput: "56" },
              { name: "No even", input: "1 3 5", expectedOutput: "0" },
            ],
          },
          xpReward: 50,
        },
      ],
    },
    // ── Module 4: Memory & Concurrency ──
    {
      id: "rust-m4",
      title: "Memory & Concurrency",
      description: "Smart pointers, interior mutability, threads, and shared state — advanced Rust patterns.",
      lessons: [
        {
          id: "rust-m4-l1",
          title: "Smart Pointers: Box, Rc, Arc",
          theory: "`Box<T>` allocates data on the heap with single ownership — useful for recursive types (a tree node containing child nodes), large data you do not want on the stack, and trait objects (`Box<dyn Trait>`). `Rc<T>` (Reference Counted) enables multiple owners of the same data within a single thread. Each `clone()` increments the count, and the data is freed when the count reaches zero. `Arc<T>` (Atomic Reference Counted) is the thread-safe version of Rc, using atomic operations for the count. The rule: use Box for single ownership, Rc for shared ownership (single thread), Arc for shared ownership across threads.",
          codeExample: `use std::rc::Rc;

// Box for recursive type
#[derive(Debug)]
enum List {
    Cons(i32, Box<List>),
    Nil,
}

fn main() {
    // Box — heap allocation, single owner
    let list = List::Cons(1,
        Box::new(List::Cons(2,
            Box::new(List::Cons(3,
                Box::new(List::Nil))))));
    println!("{:?}", list);

    // Rc — multiple owners, single thread
    let shared = Rc::new(vec![1, 2, 3]);
    let a = Rc::clone(&shared);
    let b = Rc::clone(&shared);
    println!("ref count: {}", Rc::strong_count(&shared)); // 3
    println!("a: {:?}, b: {:?}", a, b);
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What is the difference between Rc<T> and Arc<T>?",
            options: [
              "Rc is faster but limited to a single thread; Arc is thread-safe using atomic reference counting",
              "Rc allows mutation, Arc does not",
              "Arc is a newer version of Rc that replaces it",
              "Rc works with Box, Arc works without Box",
            ],
            correct: 0,
            explanation: "Rc uses non-atomic operations for its reference count, making it faster but unsafe across threads. Arc uses atomic operations, making it thread-safe but slightly slower. Otherwise they are identical.",
          },
          challenge: {
            description: "Read a line of space-separated integers from stdin. Build a recursive linked list using Box (Cons/Nil enum). Print the sum of all elements by traversing the list.",
            starterCode: `use std::io;

enum List {
    Cons(i64, Box<List>),
    Nil,
}

fn sum_list(list: &List) -> i64 {
    // TODO: recursively sum the list
    0
}

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let nums: Vec<i64> = input.trim().split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    // TODO: build the linked list from nums
    // TODO: print sum_list result
}`,
            language: "rust",
            hints: [
              "Build the list in reverse: start with Nil, then fold right to left",
              "Use nums.iter().rev().fold(List::Nil, |acc, &n| List::Cons(n, Box::new(acc)))",
              "In sum_list, match on Cons(val, next) => val + sum_list(next), Nil => 0",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic sum", input: "1 2 3 4 5", expectedOutput: "15" },
              { name: "Single element", input: "42", expectedOutput: "42" },
              { name: "Negative numbers", input: "-1 -2 3", expectedOutput: "0" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "rust-m4-l2",
          title: "Interior Mutability: RefCell",
          theory: "`RefCell<T>` enables mutable access to data even through an immutable reference, by deferring borrow checking to runtime. Calling `.borrow()` returns an immutable reference, and `.borrow_mut()` returns a mutable reference. If you violate borrow rules at runtime (e.g., two simultaneous mutable borrows), the program panics. `RefCell` is commonly paired with `Rc`: `Rc<RefCell<T>>` gives you multiple owners that can each mutate the shared data. This pattern is useful for tree structures (parent pointers), observer patterns, and mock objects in tests. Use RefCell only when the compile-time borrow checker is too restrictive for your use case.",
          codeExample: `use std::cell::RefCell;
use std::rc::Rc;

#[derive(Debug)]
struct Counter {
    count: RefCell<i32>,
}

impl Counter {
    fn new() -> Self {
        Counter { count: RefCell::new(0) }
    }

    fn increment(&self) {
        // Mutable borrow through immutable &self
        *self.count.borrow_mut() += 1;
    }

    fn value(&self) -> i32 {
        *self.count.borrow()
    }
}

fn main() {
    let counter = Rc::new(Counter::new());
    let c1 = Rc::clone(&counter);
    let c2 = Rc::clone(&counter);

    c1.increment();
    c2.increment();
    counter.increment();

    println!("count: {}", counter.value()); // 3
}`,
          codeLanguage: "rust",
          quiz: {
            question: "What happens if you call .borrow_mut() twice on the same RefCell without dropping the first borrow?",
            options: [
              "Both borrows succeed — RefCell allows multiple mutable borrows",
              "A compile error occurs",
              "The program panics at runtime with a BorrowMutError",
              "The second borrow blocks until the first is released",
            ],
            correct: 2,
            explanation: "RefCell enforces Rust's borrow rules at runtime. Two simultaneous mutable borrows violate the rules, causing a panic. The compiler cannot catch this — it is a runtime check.",
          },
          challenge: {
            description: "Read a line of space-separated integers from stdin. Create a shared accumulator using Rc<RefCell<i64>>. For each number, add it to the accumulator. Print the final sum. (This demonstrates the Rc<RefCell<T>> pattern, though a simpler approach would work for this specific task.)",
            starterCode: `use std::cell::RefCell;
use std::rc::Rc;
use std::io;

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let nums: Vec<i64> = input.trim().split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();

    let acc = Rc::new(RefCell::new(0i64));
    // TODO: for each number, clone Rc, borrow_mut, add to accumulator
    // TODO: print the final value
}`,
            language: "rust",
            hints: [
              "For each num: let acc_ref = Rc::clone(&acc); *acc_ref.borrow_mut() += num;",
              "Print with println!(\"{}\", acc.borrow())",
              "The Rc::clone only increments the reference count, not the data",
            ],
            xpReward: 25,
            testCases: [
              { name: "Basic sum", input: "10 20 30", expectedOutput: "60" },
              { name: "Single value", input: "42", expectedOutput: "42" },
              { name: "With negatives", input: "5 -3 8", expectedOutput: "10" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "rust-m4-l3",
          title: "Threads & Message Passing",
          theory: "Rust's `std::thread::spawn` creates OS threads. The closure must own its data (use `move` keyword), because the thread might outlive the spawning scope. `std::sync::mpsc` (multi-producer, single-consumer) provides channels: `mpsc::channel()` returns a `(Sender, Receiver)` pair. Senders can be cloned for multiple producers. `recv()` blocks until a message arrives, `try_recv()` is non-blocking. `JoinHandle::join()` waits for the thread to finish. Rust's ownership system makes data races a compile-time error: you cannot accidentally share mutable data between threads without explicit synchronization.",
          codeExample: `use std::sync::mpsc;
use std::thread;

fn main() {
    let (tx, rx) = mpsc::channel();

    // Spawn producer thread
    let tx1 = tx.clone();
    thread::spawn(move || {
        for i in 0..5 {
            tx1.send(format!("thread1: {}", i)).unwrap();
        }
    });

    thread::spawn(move || {
        for i in 0..5 {
            tx.send(format!("thread2: {}", i)).unwrap();
        }
    });

    // Receive all messages
    for msg in rx {
        println!("{}", msg);
    }
}`,
          codeLanguage: "rust",
          quiz: {
            question: "Why must closures passed to `thread::spawn` use the `move` keyword for captured variables?",
            options: [
              "It is a syntax requirement with no functional purpose",
              "The thread might outlive the scope where the variable was created, so it must take ownership to ensure the data is valid",
              "Move makes the thread run faster",
              "Move allows the main thread to still access the variable",
            ],
            correct: 1,
            explanation: "Threads can outlive their spawning scope. `move` transfers ownership into the closure, ensuring the data lives as long as the thread needs it. Without move, the compiler rejects references that might dangle.",
          },
          challenge: {
            description: "Read an integer N from stdin. Spawn N threads where thread i sends i*i over a channel. Collect all values in the main thread, sort them, and print them space-separated.",
            starterCode: `use std::sync::mpsc;
use std::thread;
use std::io;

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let n: i32 = input.trim().parse().unwrap();

    let (tx, rx) = mpsc::channel();
    // TODO: spawn n threads, each sending i*i (for i in 1..=n)
    // TODO: drop the original tx so rx iterator ends
    // TODO: collect, sort, and print space-separated
}`,
            language: "rust",
            hints: [
              "Clone tx for each thread: let tx_clone = tx.clone(); then drop(tx) after spawning all threads",
              "Use move || { tx_clone.send(i * i).unwrap(); } in each thread",
              "Collect into Vec, sort, then join with spaces for output",
            ],
            xpReward: 30,
            testCases: [
              { name: "Four threads", input: "4", expectedOutput: "1 4 9 16" },
              { name: "Single thread", input: "1", expectedOutput: "1" },
              { name: "Six threads", input: "6", expectedOutput: "1 4 9 16 25 36" },
            ],
          },
          xpReward: 50,
        },
        {
          id: "rust-m4-l4",
          title: "Shared State with Mutex",
          theory: "`Mutex<T>` (mutual exclusion) protects shared data by allowing only one thread to access it at a time. `.lock()` returns a `MutexGuard` — a smart pointer that auto-unlocks when dropped. Combined with `Arc<T>` (atomic reference counting), `Arc<Mutex<T>>` is the standard pattern for shared mutable state across threads. Rust's type system ensures you cannot access the inner data without locking first, and the guard's Drop implementation ensures you cannot forget to unlock. This eliminates both data races (compile-time) and deadlocks from forgotten unlocks (automatic). `RwLock<T>` allows multiple readers or one writer for read-heavy workloads.",
          codeExample: `use std::sync::{Arc, Mutex};
use std::thread;

fn main() {
    let counter = Arc::new(Mutex::new(0));
    let mut handles = vec![];

    for _ in 0..10 {
        let counter = Arc::clone(&counter);
        let handle = thread::spawn(move || {
            for _ in 0..100 {
                let mut num = counter.lock().unwrap();
                *num += 1;
                // MutexGuard dropped here — auto-unlock
            }
        });
        handles.push(handle);
    }

    for handle in handles {
        handle.join().unwrap();
    }

    println!("final count: {}", *counter.lock().unwrap());
    // Always 1000
}`,
          codeLanguage: "rust",
          quiz: {
            question: "Why is `Arc<Mutex<T>>` used instead of `Rc<RefCell<T>>` for multi-threaded shared state?",
            options: [
              "Arc<Mutex<T>> is simpler to use",
              "Rc is not Send (not thread-safe), and RefCell's borrow checks are not atomic; Arc and Mutex provide thread-safe versions of both",
              "Mutex is faster than RefCell",
              "They are interchangeable — either works for threads",
            ],
            correct: 1,
            explanation: "Rc's reference count is not atomic (not thread-safe), and RefCell's borrow checking is not atomic. Arc uses atomic reference counting, and Mutex uses OS-level locking, making both safe across threads.",
          },
          challenge: {
            description: "Read an integer N from stdin. Spawn N threads that each increment a shared counter 100 times using Arc<Mutex<i64>>. Print the final counter value.",
            starterCode: `use std::sync::{Arc, Mutex};
use std::thread;
use std::io;

fn main() {
    let mut input = String::new();
    io::stdin().read_line(&mut input).unwrap();
    let n: i32 = input.trim().parse().unwrap();

    let counter = Arc::new(Mutex::new(0i64));
    // TODO: spawn n threads, each incrementing counter 100 times
    // TODO: join all threads
    // TODO: print the final value
}`,
            language: "rust",
            hints: [
              "Clone Arc for each thread: let counter = Arc::clone(&counter)",
              "Lock, dereference, increment: *counter.lock().unwrap() += 1",
              "Collect JoinHandles in a Vec and join them all before printing",
            ],
            xpReward: 30,
            testCases: [
              { name: "10 threads", input: "10", expectedOutput: "1000" },
              { name: "1 thread", input: "1", expectedOutput: "100" },
              { name: "50 threads", input: "50", expectedOutput: "5000" },
            ],
          },
          xpReward: 50,
        },
      ],
    },
  ],
};
