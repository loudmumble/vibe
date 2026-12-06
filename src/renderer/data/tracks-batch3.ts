import type { Track } from './courseData';

export const BASH_TRACK: Track = {
  id: "bash",
  language: "Bash",
  icon: "\ud83d\udcbb",
  color: "#4EAA25",
  description: "Bash scripting for automation, system administration, and security tooling.",
  vibeContext: "Bash scripts are the glue of Vibe's agent tool execution \u2014 every bash tool call runs in a shell.",
  modules: [
    {
      id: "bash-m1",
      title: "Shell Basics",
      description: "Variables, conditionals, loops, and functions \u2014 the building blocks of every shell script.",
      lessons: [
        {
          id: "bash-m1-l1",
          title: "Variables & Echo",
          theory: "Bash variables are untyped \u2014 everything is a string unless you force arithmetic context. Assignment uses `=` with NO spaces around it (spaces make it a command). You retrieve a variable's value with `$name` or `${name}`. Double quotes preserve the variable expansion while preventing word splitting; single quotes treat everything as literal text. Understanding this distinction is critical because a stray space or wrong quote type is the #1 source of subtle bash bugs.",
          codeExample: "#!/bin/bash\nname=\"world\"\ncount=42\necho \"Hello, $name!\"\necho \"The count is ${count}.\"\n\n# Single vs double quotes\necho 'No expansion: $name'   # prints literal $name\necho \"Expansion: $name\"      # prints world",
          codeLanguage: "bash",
          quiz: {
            question: "What happens if you write `name = \"Alice\"` (with spaces around `=`) in bash?",
            options: [
              "The variable name is set to Alice",
              "Bash runs a command called 'name' with arguments '=' and 'Alice'",
              "A syntax error is thrown at parse time",
              "The variable is set but contains extra whitespace"
            ],
            correct: 1,
            explanation: "Bash interprets `name = \"Alice\"` as running a command called `name` with `=` and `Alice` as arguments. Variable assignment requires NO spaces: `name=\"Alice\"`."
          },
          challenge: {
            description: "Read a person's name from stdin, then print `Hello, <name>! Welcome to bash.` on one line. Do not add extra spaces or punctuation.",
            starterCode: "#!/bin/bash\n# TODO: read a name from stdin\n# TODO: print the greeting",
            language: "bash",
            hints: [
              "Use `read` to capture a line from stdin into a variable",
              "Use double quotes with echo so the variable expands",
              "The format is exactly: Hello, Alice! Welcome to bash."
            ],
            xpReward: 15,
            testCases: [
              { name: "Simple name", input: "Alice", expectedOutput: "Hello, Alice! Welcome to bash." },
              { name: "Name with spaces", input: "Bob Smith", expectedOutput: "Hello, Bob Smith! Welcome to bash." },
              { name: "Single char", input: "X", expectedOutput: "Hello, X! Welcome to bash." }
            ]
          },
          xpReward: 25
        },
        {
          id: "bash-m1-l2",
          title: "Read Input & Conditionals",
          theory: "The `read` builtin captures a line of stdin into one or more variables. Combined with `if/elif/else`, you can branch logic based on user input or computed values. Bash conditionals use `[[ ... ]]` (preferred) or `[ ... ]` (POSIX). Numeric comparisons use `-eq`, `-ne`, `-lt`, `-gt`, `-le`, `-ge` \u2014 not `<` or `>` which are string/redirection operators inside `[ ]`. String comparison uses `==` and `!=`. Always quote your variables inside tests to prevent word-splitting bugs when a variable is empty.",
          codeExample: "#!/bin/bash\nread -r num\nif [[ $num -gt 100 ]]; then\n  echo \"big\"\nelif [[ $num -gt 0 ]]; then\n  echo \"small\"\nelse\n  echo \"non-positive\"\nfi",
          codeLanguage: "bash",
          quiz: {
            question: "Which operator correctly tests if variable `x` is less than 10 inside `[[ ]]`?",
            options: [
              "[[ $x < 10 ]]",
              "[[ $x -lt 10 ]]",
              "[[ $x lt 10 ]]",
              "[[ $x lesser 10 ]]"
            ],
            correct: 1,
            explanation: "Inside [[ ]], numeric comparisons use -lt, -gt, -eq, etc. The < operator does lexicographic (string) comparison, which gives wrong results for numbers (e.g., '9' > '10' lexicographically)."
          },
          challenge: {
            description: "Read an integer from stdin. Print `positive` if it is greater than zero, `zero` if it equals zero, or `negative` if it is less than zero.",
            starterCode: "#!/bin/bash\nread -r num\n# TODO: check if positive, zero, or negative\n# TODO: print the appropriate word",
            language: "bash",
            hints: [
              "Use -gt 0, -eq 0, and the else branch for negative",
              "Remember: if ... elif ... else ... fi",
              "Make sure to use [[ ]] or [ ] around the test"
            ],
            xpReward: 15,
            testCases: [
              { name: "Positive number", input: "42", expectedOutput: "positive" },
              { name: "Zero", input: "0", expectedOutput: "zero" },
              { name: "Negative number", input: "-7", expectedOutput: "negative" }
            ]
          },
          xpReward: 25
        },
        {
          id: "bash-m1-l3",
          title: "Loops (for & while)",
          theory: "Bash offers `for` loops for iterating over lists and `while` loops for condition-based repetition. `for item in list` iterates over whitespace-separated tokens or glob expansions. `for (( i=0; i<n; i++ ))` gives C-style counting. `while read -r line` is the idiomatic way to process input line-by-line \u2014 the `-r` flag prevents backslash interpretation. A common pitfall is piping into a while loop (`cat file | while read`), which runs the loop in a subshell so variable changes are lost. Use redirection instead: `while read -r line; do ...; done < file`.",
          codeExample: "#!/bin/bash\n# C-style for loop\nfor (( i=1; i<=5; i++ )); do\n  echo \"$i\"\ndone\n\n# Process stdin line by line\nwhile read -r line; do\n  echo \"Got: $line\"\ndone",
          codeLanguage: "bash",
          quiz: {
            question: "Why is `while read -r line` preferred over `while read line`?",
            options: [
              "It reads raw bytes instead of text",
              "It prevents backslash escape interpretation",
              "It reads the entire file at once for speed",
              "It automatically trims whitespace"
            ],
            correct: 1,
            explanation: "The -r flag tells read to treat backslashes as literal characters instead of escape sequences. Without it, `\\n` in input would be interpreted as a newline."
          },
          challenge: {
            description: "Read lines from stdin until EOF. For each line containing a number, print that number doubled. Non-numeric lines should be skipped silently.",
            starterCode: "#!/bin/bash\n# TODO: read lines from stdin\n# TODO: if the line is a valid integer, print it doubled\n# TODO: skip non-numeric lines",
            language: "bash",
            hints: [
              "Use `while read -r line` to process stdin",
              "Test if a string is numeric with a regex: [[ $line =~ ^-?[0-9]+$ ]]",
              "Use $(( line * 2 )) for arithmetic"
            ],
            xpReward: 20,
            testCases: [
              { name: "Mixed input", input: "3\nhello\n10", expectedOutput: "6\n20" },
              { name: "All numbers", input: "1\n2\n3", expectedOutput: "2\n4\n6" },
              { name: "Negative number", input: "-5\nabc\n0", expectedOutput: "-10\n0" }
            ]
          },
          xpReward: 25
        },
        {
          id: "bash-m1-l4",
          title: "Functions",
          theory: "Functions in bash group reusable logic. Define with `fname() { ... }` or `function fname { ... }`. Arguments are accessed positionally: `$1`, `$2`, etc. Functions return an exit code (0\u2013255) via `return`, not a value \u2014 to return data, echo it and capture with `$(fname args)`. Variables inside functions are global by default; use `local` to scope them. This is a frequent source of bugs: a helper function that modifies a variable you assumed was local will silently corrupt your script's state.",
          codeExample: "#!/bin/bash\ngreet() {\n  local name=\"$1\"\n  echo \"Hello, $name\"\n}\n\nadd() {\n  local result=$(( $1 + $2 ))\n  echo \"$result\"\n}\n\ngreet \"World\"\nsum=$(add 3 7)\necho \"Sum: $sum\"",
          codeLanguage: "bash",
          quiz: {
            question: "How do you capture the output of a bash function into a variable?",
            options: [
              "result = greet(\"Alice\")",
              "result=$(greet \"Alice\")",
              "return greet \"Alice\" into result",
              "greet \"Alice\" > $result"
            ],
            correct: 1,
            explanation: "Command substitution `$(...)` captures stdout. The function must `echo` its output. `return` only sets the exit code (0-255), it cannot return strings."
          },
          challenge: {
            description: "Write a function called `factorial` that takes a single integer argument and echoes its factorial. Read an integer from stdin and print the result of calling your function.",
            starterCode: "#!/bin/bash\n# TODO: define factorial function\n# It should echo n! for the given argument\n\n# TODO: read integer from stdin\n# TODO: call factorial and print result",
            language: "bash",
            hints: [
              "Use a local variable and a for loop to accumulate the product",
              "Capture function output with $(factorial $n)",
              "factorial(0) = 1 and factorial(1) = 1"
            ],
            xpReward: 20,
            testCases: [
              { name: "Factorial of 5", input: "5", expectedOutput: "120" },
              { name: "Factorial of 0", input: "0", expectedOutput: "1" },
              { name: "Factorial of 1", input: "1", expectedOutput: "1" }
            ]
          },
          xpReward: 25
        }
      ]
    },
    {
      id: "bash-m2",
      title: "Text Processing",
      description: "grep, sed, awk, and pipes \u2014 the classic Unix text processing toolkit.",
      lessons: [
        {
          id: "bash-m2-l1",
          title: "grep & Regex",
          theory: "grep searches input line-by-line and prints lines matching a pattern. Basic regex uses `.` (any char), `*` (zero-or-more), `^` (start), `$` (end). Extended regex (`grep -E` or `egrep`) adds `+`, `?`, `|`, and `()` grouping. The `-i` flag makes matching case-insensitive, `-c` counts matches, `-v` inverts the match (print non-matching lines), and `-o` prints only the matching portion. grep is the backbone of log analysis and recon \u2014 knowing its flags well saves enormous time.",
          codeExample: "#!/bin/bash\n# Count lines containing 'error' (case-insensitive)\ngrep -ic 'error' <<'EOF'\nError: disk full\nWarning: low memory\nERROR: segfault\nInfo: all good\nEOF\n\n# Extract IP addresses\necho '192.168.1.1 and 10.0.0.5 found' | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+'",
          codeLanguage: "bash",
          quiz: {
            question: "What does `grep -v 'debug'` do?",
            options: [
              "Prints lines containing 'debug' in verbose mode",
              "Prints lines that do NOT contain 'debug'",
              "Prints 'debug' with line numbers",
              "Validates that 'debug' is a correct regex"
            ],
            correct: 1,
            explanation: "The -v flag inverts matching: grep prints only lines that do NOT match the pattern."
          },
          challenge: {
            description: "Read lines from stdin. Print only lines that contain a valid email address pattern (word@word.word). Print just the matching email, one per line. If a line has no email, skip it.",
            starterCode: "#!/bin/bash\n# TODO: read from stdin and extract emails\n# Use grep -oE with a suitable regex\n# Pattern: sequences of [a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}",
            language: "bash",
            hints: [
              "Pipe stdin through grep -oE with the email pattern",
              "A simple email regex: [a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}",
              "grep -oE prints only the matching part of each line"
            ],
            xpReward: 20,
            testCases: [
              { name: "Mixed content", input: "contact alice@example.com today\nno email here\nbob@test.org is here", expectedOutput: "alice@example.com\nbob@test.org" },
              { name: "No emails", input: "hello world\nfoo bar", expectedOutput: "" },
              { name: "Multiple per line", input: "a@b.co and c@d.net", expectedOutput: "a@b.co\nc@d.net" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m2-l2",
          title: "sed Basics",
          theory: "sed (stream editor) transforms text line-by-line using commands. The most common is substitution: `s/pattern/replacement/flags`. The `g` flag replaces all occurrences on a line (without it, only the first match is replaced). sed uses basic regex by default; use `-E` for extended regex. You can chain commands with `-e` or semicolons. sed can also delete lines (`/pattern/d`), insert text (`i\\`), and address ranges (`2,5s/old/new/`). It processes stdin by default, making it perfect for pipeline transformations.",
          codeExample: "#!/bin/bash\n# Replace all 'foo' with 'bar'\necho 'foo is foo' | sed 's/foo/bar/g'\n\n# Delete blank lines\nprintf 'line1\\n\\nline2\\n\\nline3\\n' | sed '/^$/d'\n\n# Extract text between markers\necho 'START:payload:END' | sed -E 's/.*START:(.*):END.*/\\1/'",
          codeLanguage: "bash",
          quiz: {
            question: "What does `sed 's/cat/dog/'` do when a line contains 'cat cat cat'?",
            options: [
              "Replaces all three occurrences: 'dog dog dog'",
              "Replaces only the first: 'dog cat cat'",
              "Replaces the last: 'cat cat dog'",
              "Throws an error for ambiguous match"
            ],
            correct: 1,
            explanation: "Without the `g` flag, `s/pattern/replacement/` only replaces the first match on each line. Use `s/cat/dog/g` to replace all."
          },
          challenge: {
            description: "Read lines from stdin. Replace every occurrence of a 4-digit year (1000-2999) with 'YEAR' and print the result.",
            starterCode: "#!/bin/bash\n# TODO: use sed to replace 4-digit years with YEAR\n# A year pattern: a 4-digit number starting with 1 or 2\n# Make sure to replace ALL occurrences per line",
            language: "bash",
            hints: [
              "Use sed -E for extended regex",
              "Pattern for year: [12][0-9]{3}",
              "Add word boundaries or context to avoid replacing inside larger numbers: \\b[12][0-9]{3}\\b"
            ],
            xpReward: 20,
            testCases: [
              { name: "Simple year", input: "Founded in 2024", expectedOutput: "Founded in YEAR" },
              { name: "Multiple years", input: "From 1999 to 2025", expectedOutput: "From YEAR to YEAR" },
              { name: "No years", input: "No dates here 999 or 30000", expectedOutput: "No dates here 999 or 30000" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m2-l3",
          title: "awk One-Liners",
          theory: "awk is a pattern-action language that splits each input line into fields (`$1`, `$2`, ...) by whitespace (or a custom delimiter via `-F`). `$0` is the whole line, `NR` is the line number, `NF` is the number of fields. The structure is `awk 'pattern { action }'`. With no pattern, the action runs on every line. With no action, matching lines are printed. awk excels at columnar data extraction and arithmetic on fields \u2014 tasks that would require multiple piped commands with grep/sed/cut.",
          codeExample: "#!/bin/bash\n# Print second column\necho -e 'alice 90\\nbob 85\\neve 95' | awk '{ print $2 }'\n\n# Sum a column\necho -e '10\\n20\\n30' | awk '{ sum += $1 } END { print sum }'\n\n# Custom delimiter\necho 'root:x:0:0' | awk -F: '{ print $1, $3 }'",
          codeLanguage: "bash",
          quiz: {
            question: "In awk, what does `NF` represent?",
            options: [
              "The current line number",
              "The total number of lines in the file",
              "The number of fields in the current record",
              "The name of the input file"
            ],
            correct: 2,
            explanation: "NF is the Number of Fields in the current record (line). NR is the record (line) number. FILENAME is the input file name."
          },
          challenge: {
            description: "Read TSV (tab-separated) lines from stdin with format: `name\\tscore`. Print the name of the person with the highest score. If there is a tie, print the first one encountered.",
            starterCode: "#!/bin/bash\n# TODO: use awk to find the person with the highest score\n# Input is tab-separated: name<TAB>score\n# Print only the name",
            language: "bash",
            hints: [
              "Use awk -F'\\t' to split on tabs",
              "Track max score and corresponding name in variables",
              "Use END block to print the result"
            ],
            xpReward: 25,
            testCases: [
              { name: "Three entries", input: "alice\t90\nbob\t95\neve\t85", expectedOutput: "bob" },
              { name: "Tie goes to first", input: "x\t100\ny\t100\nz\t50", expectedOutput: "x" },
              { name: "Single entry", input: "solo\t42", expectedOutput: "solo" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m2-l4",
          title: "Pipes & Redirection",
          theory: "Pipes (`|`) connect one command's stdout to the next command's stdin, forming a processing pipeline. Redirection sends output to files: `>` overwrites, `>>` appends, `2>` redirects stderr, `&>` redirects both. `< file` feeds a file as stdin. `2>&1` merges stderr into stdout. The `tee` command duplicates a stream: it writes to a file AND passes through to stdout. Understanding file descriptors (0=stdin, 1=stdout, 2=stderr) is essential because many security tools write diagnostic info to stderr while sending structured output to stdout.",
          codeExample: "#!/bin/bash\n# Pipeline: sort, deduplicate, count\necho -e 'banana\\napple\\nbanana\\ncherry\\napple' | sort | uniq -c | sort -rn\n\n# Redirect stderr to /dev/null\nls /nonexistent 2>/dev/null\n\n# Tee: save and continue pipeline\necho 'data' | tee /tmp/saved.txt | wc -c",
          codeLanguage: "bash",
          quiz: {
            question: "What does `2>&1` do in a bash command?",
            options: [
              "Redirects stdin to stdout",
              "Redirects stdout to stderr",
              "Redirects stderr to stdout",
              "Redirects file descriptor 2 to file '1'"
            ],
            correct: 2,
            explanation: "`2>&1` redirects file descriptor 2 (stderr) to wherever file descriptor 1 (stdout) is currently pointing. This merges error output with normal output."
          },
          challenge: {
            description: "Read lines from stdin. Sort them alphabetically, remove exact duplicates, then print each unique line prefixed with its original count (like `uniq -c` output but trimmed). Format: `COUNT VALUE` with no leading spaces.",
            starterCode: "#!/bin/bash\n# TODO: sort stdin, count unique occurrences, print without leading spaces\n# Expected output format: COUNT VALUE (no leading whitespace)",
            language: "bash",
            hints: [
              "Pipe through: sort | uniq -c",
              "uniq -c adds leading spaces; use sed or awk to strip them",
              "sed 's/^[[:space:]]*//' removes leading whitespace"
            ],
            xpReward: 20,
            testCases: [
              { name: "Basic dedup", input: "b\na\nb\na\na", expectedOutput: "3 a\n2 b" },
              { name: "All unique", input: "x\ny\nz", expectedOutput: "1 x\n1 y\n1 z" },
              { name: "All same", input: "foo\nfoo\nfoo", expectedOutput: "3 foo" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m2-l5",
          title: "cut, tr, and sort",
          theory: "Beyond grep/sed/awk, three lightweight tools handle common text tasks. `cut` extracts fields or character ranges: `cut -d: -f1` gets the first colon-delimited field. `tr` translates or deletes characters: `tr 'a-z' 'A-Z'` uppercases, `tr -d '\\n'` removes newlines. `sort` orders lines: `-n` for numeric, `-k2` for second field, `-t,` for comma delimiter, `-r` for reverse. These small tools compose beautifully in pipelines and are often faster than awk for simple extractions.",
          codeExample: "#!/bin/bash\n# Extract usernames from /etc/passwd format\necho -e 'root:x:0:0\\nuser:x:1000:1000' | cut -d: -f1\n\n# Uppercase everything\necho 'hello world' | tr 'a-z' 'A-Z'\n\n# Sort CSV by second column numerically\necho -e 'alice,30\\nbob,25\\neve,35' | sort -t, -k2 -n",
          codeLanguage: "bash",
          quiz: {
            question: "What does `tr -d '0-9'` do?",
            options: [
              "Translates digits to spaces",
              "Deletes all digit characters from the input",
              "Duplicates all digits in the input",
              "Replaces digits with their ordinal position"
            ],
            correct: 1,
            explanation: "The -d flag in tr deletes all characters that belong to the specified set. `tr -d '0-9'` removes every digit from the input stream."
          },
          challenge: {
            description: "Read CSV lines from stdin (format: `name,age,city`). Print only the names, sorted alphabetically, one per line.",
            starterCode: "#!/bin/bash\n# TODO: extract the first field (name) from CSV\n# TODO: sort alphabetically\n# TODO: print one name per line",
            language: "bash",
            hints: [
              "Use cut -d, -f1 to extract the first comma-delimited field",
              "Pipe through sort for alphabetical ordering",
              "The whole solution is a single pipeline"
            ],
            xpReward: 15,
            testCases: [
              { name: "Three entries", input: "charlie,30,NYC\nalice,25,LA\nbob,35,CHI", expectedOutput: "alice\nbob\ncharlie" },
              { name: "Already sorted", input: "a,1,x\nb,2,y", expectedOutput: "a\nb" },
              { name: "Single entry", input: "zoe,20,SF", expectedOutput: "zoe" }
            ]
          },
          xpReward: 35
        }
      ]
    },
    {
      id: "bash-m3",
      title: "Script Design",
      description: "Arguments, error handling, arrays, and string manipulation for production-quality scripts.",
      lessons: [
        {
          id: "bash-m3-l1",
          title: "Command-Line Arguments",
          theory: "`$1`, `$2`, etc. are positional parameters passed to a script. `$@` expands to all arguments (preserving quoting), `$#` is the count, and `$0` is the script name. For more complex option parsing, `getopts` handles short flags like `-v` or `-f filename`. The pattern is a while loop: `while getopts 'vf:o:' opt; do case $opt in ...`. A colon after a letter means that option requires an argument (stored in `$OPTARG`). Always validate that required arguments are present and print usage info on failure.",
          codeExample: "#!/bin/bash\n# Simple positional args\necho \"Script: $0\"\necho \"Args: $@\"\necho \"Count: $#\"\n\n# getopts example\nverbose=0\nwhile getopts 'vf:' opt; do\n  case $opt in\n    v) verbose=1 ;;\n    f) file=\"$OPTARG\" ;;\n    ?) echo \"Usage: $0 [-v] [-f file]\" >&2; exit 1 ;;\n  esac\ndone\n[[ $verbose -eq 1 ]] && echo \"Verbose mode on\"\n[[ -n $file ]] && echo \"File: $file\"",
          codeLanguage: "bash",
          quiz: {
            question: "In `getopts 'vf:'`, what does the colon after `f` mean?",
            options: [
              "The -f flag is optional",
              "The -f flag requires an argument",
              "The -f flag can be repeated",
              "The -f flag is a boolean toggle"
            ],
            correct: 1,
            explanation: "A colon after a letter in the getopts string means that option requires an argument. The argument is stored in the variable $OPTARG."
          },
          challenge: {
            description: "Read a flag and a value from command-line args. Your script receives two lines on stdin: the first is the number of args, the second is all args joined by spaces. Parse the args: if `-u` is present, uppercase the remaining argument and print it. If `-l`, lowercase it. If no valid flag, print `usage: -u|-l text`.",
            starterCode: "#!/bin/bash\n# This reads simulated args from stdin for testing\nread -r _count\nread -r -a args\nset -- \"${args[@]}\"\n\n# TODO: parse $1 as the flag (-u or -l)\n# TODO: shift and get the text ($@ or $1)\n# TODO: print uppercased or lowercased text",
            language: "bash",
            hints: [
              "Use a case statement on $1 to match -u or -l",
              "After matching, shift and use $* as the text",
              "tr 'a-z' 'A-Z' for uppercase, tr 'A-Z' 'a-z' for lowercase"
            ],
            xpReward: 20,
            testCases: [
              { name: "Uppercase", input: "2\n-u hello", expectedOutput: "HELLO" },
              { name: "Lowercase", input: "2\n-l WORLD", expectedOutput: "world" },
              { name: "Invalid flag", input: "2\n-x test", expectedOutput: "usage: -u|-l text" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m3-l2",
          title: "Exit Codes & Error Handling",
          theory: "Every command returns an exit code: 0 for success, 1\u2013255 for various failures. `$?` holds the last exit code. `set -e` makes the script exit immediately on any non-zero return (use with care \u2014 it has subtle gotchas with pipes and conditionals). `set -o pipefail` ensures a pipeline's exit code reflects the first failing command, not just the last. The idiom `command || { echo 'failed'; exit 1; }` is a concise way to handle errors without `set -e`. `trap` lets you run cleanup on EXIT, ERR, or signal reception.",
          codeExample: "#!/bin/bash\nset -euo pipefail\n\ncleanup() {\n  echo \"Cleaning up...\"\n}\ntrap cleanup EXIT\n\n# This will trigger the trap on failure\nif ! ls /nonexistent 2>/dev/null; then\n  echo \"File not found, handling gracefully\"\nfi\n\necho \"Script completed successfully\"",
          codeLanguage: "bash",
          quiz: {
            question: "What does `set -o pipefail` change about pipeline behavior?",
            options: [
              "It makes pipes run in parallel instead of sequentially",
              "The pipeline returns the exit code of the last command that failed, not the last command",
              "It prevents broken pipe errors",
              "It buffers all pipe data in memory before processing"
            ],
            correct: 1,
            explanation: "Without pipefail, `false | true` returns 0 (true's exit code). With pipefail, it returns 1 (false's exit code) because a command in the pipeline failed."
          },
          challenge: {
            description: "Read a filename from stdin. If the filename is 'good', print `OK` and exit 0. If it is 'bad', print `ERROR: bad file` to stderr and exit 1. For anything else, print `UNKNOWN` and exit 2. (We simulate file checks with string matching for testability.)",
            starterCode: "#!/bin/bash\nread -r filename\n# TODO: check filename and respond accordingly\n# 'good' -> print OK, exit 0\n# 'bad'  -> print ERROR: bad file to stderr, exit 1\n# other  -> print UNKNOWN, exit 2",
            language: "bash",
            hints: [
              "Use a case statement: case $filename in good) ... ;; bad) ... ;; *) ... ;; esac",
              "Print to stderr with echo '...' >&2",
              "Exit with the appropriate code: exit 0, exit 1, exit 2"
            ],
            xpReward: 20,
            testCases: [
              { name: "Good file", input: "good", expectedOutput: "OK" },
              { name: "Bad file", input: "bad", expectedOutput: "ERROR: bad file" },
              { name: "Unknown file", input: "whatever", expectedOutput: "UNKNOWN" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m3-l3",
          title: "Arrays",
          theory: "Bash supports indexed arrays and associative arrays (dictionaries). Indexed arrays: `arr=(a b c)`, access with `${arr[0]}`, all elements with `${arr[@]}`, length with `${#arr[@]}`. Append with `arr+=(d)`. Associative arrays require `declare -A map` first, then `map[key]=value`. Iterate with `for key in \"${!map[@]}\"`. Arrays are essential for handling lists of files, arguments, or parsed data without fragile whitespace-splitting tricks. Always quote `\"${arr[@]}\"` to preserve elements that contain spaces.",
          codeExample: "#!/bin/bash\n# Indexed array\nfruits=(apple banana cherry)\necho \"First: ${fruits[0]}\"\necho \"All: ${fruits[@]}\"\necho \"Count: ${#fruits[@]}\"\n\n# Append\nfruits+=(date)\n\n# Associative array\ndeclare -A ports\nports[http]=80\nports[https]=443\nfor proto in \"${!ports[@]}\"; do\n  echo \"$proto -> ${ports[$proto]}\"\ndone",
          codeLanguage: "bash",
          quiz: {
            question: "How do you get the number of elements in a bash array `arr`?",
            options: [
              "len(arr)",
              "${#arr}",
              "${#arr[@]}",
              "arr.length"
            ],
            correct: 2,
            explanation: "`${#arr[@]}` returns the count of elements. `${#arr}` (without [@]) returns the string length of the first element, which is a common mistake."
          },
          challenge: {
            description: "Read space-separated numbers from stdin into an array. Print them in reverse order, space-separated on one line.",
            starterCode: "#!/bin/bash\nread -r -a nums\n# TODO: print the array elements in reverse order\n# Output should be space-separated on one line",
            language: "bash",
            hints: [
              "Get the length with ${#nums[@]}",
              "Loop from length-1 down to 0 with a C-style for loop",
              "Build output string or use printf for space separation"
            ],
            xpReward: 20,
            testCases: [
              { name: "Five numbers", input: "1 2 3 4 5", expectedOutput: "5 4 3 2 1" },
              { name: "Two numbers", input: "10 20", expectedOutput: "20 10" },
              { name: "Single number", input: "42", expectedOutput: "42" }
            ]
          },
          xpReward: 35
        },
        {
          id: "bash-m3-l4",
          title: "String Manipulation",
          theory: "Bash has powerful built-in string operations that avoid spawning external processes. `${var#pattern}` strips the shortest prefix match, `${var##pattern}` strips the longest. `${var%pattern}` and `${var%%pattern}` do the same for suffixes. `${var/old/new}` replaces the first occurrence, `${var//old/new}` replaces all. `${var:offset:length}` extracts a substring. `${#var}` gives the string length. These are significantly faster than piping through sed for simple transformations because they run in the shell process itself.",
          codeExample: "#!/bin/bash\npath=\"/home/user/docs/report.tar.gz\"\n\n# Strip prefix/suffix\necho \"${path##*/}\"      # report.tar.gz (basename)\necho \"${path%/*}\"       # /home/user/docs (dirname)\necho \"${path%%.*}\"      # /home/user/docs/report\n\n# Replacement\ngreeting=\"hello world hello\"\necho \"${greeting/hello/hi}\"    # hi world hello\necho \"${greeting//hello/hi}\"   # hi world hi\n\n# Substring\necho \"${greeting:0:5}\"  # hello",
          codeLanguage: "bash",
          quiz: {
            question: "Given `f=\"archive.tar.gz\"`, what does `${f%%.*}` return?",
            options: [
              "archive.tar",
              "archive",
              "gz",
              ".tar.gz"
            ],
            correct: 1,
            explanation: "`%%` strips the LONGEST suffix matching `.*`. Since `.*` matches `.tar.gz` (longest match from the first dot), only `archive` remains."
          },
          challenge: {
            description: "Read a file path from stdin. Print three lines: 1) the filename without directory (basename), 2) the directory without filename, 3) the file extension (after the last dot). Use only bash string operations, not external commands.",
            starterCode: "#!/bin/bash\nread -r filepath\n# TODO: extract and print basename (filename only)\n# TODO: extract and print directory path\n# TODO: extract and print extension (after last dot)",
            language: "bash",
            hints: [
              "Basename: ${filepath##*/} strips longest prefix ending with /",
              "Directory: ${filepath%/*} strips shortest suffix starting with /",
              "Extension: first get basename, then ${base##*.} gets text after last dot"
            ],
            xpReward: 20,
            testCases: [
              { name: "Normal path", input: "/home/user/report.txt", expectedOutput: "report.txt\n/home/user\ntxt" },
              { name: "Double extension", input: "/tmp/data.tar.gz", expectedOutput: "data.tar.gz\n/tmp\ngz" },
              { name: "Deep path", input: "/a/b/c/file.py", expectedOutput: "file.py\n/a/b/c\npy" }
            ]
          },
          xpReward: 35
        }
      ]
    },
    {
      id: "bash-m4",
      title: "Advanced Scripting",
      description: "Process management, find/xargs, here-docs, and putting it all together.",
      lessons: [
        {
          id: "bash-m4-l1",
          title: "Process Management",
          theory: "Bash can manage background processes with `&` (run in background), `wait` (wait for completion), `jobs` (list background jobs), and `kill` (send signals). `trap` catches signals: `trap 'cleanup' SIGINT SIGTERM` runs cleanup on Ctrl+C or termination. `$$` is the current PID, `$!` is the last background PID. For parallel execution, launch multiple commands with `&` and collect results with `wait`. The `nohup` command detaches from the terminal. Signal handling is essential for scripts that manage long-running operations or temporary resources.",
          codeExample: "#!/bin/bash\ntrap 'echo \"Caught SIGINT\"; exit 1' SIGINT\n\n# Run two tasks in parallel\nsleep 1 & pid1=$!\nsleep 2 & pid2=$!\n\necho \"Waiting for PIDs: $pid1 $pid2\"\nwait $pid1 && echo \"Task 1 done\"\nwait $pid2 && echo \"Task 2 done\"\necho \"All done\"",
          codeLanguage: "bash",
          quiz: {
            question: "What does `$!` contain in bash?",
            options: [
              "The exit code of the last command",
              "The PID of the last background process",
              "The PID of the current shell",
              "The number of running jobs"
            ],
            correct: 1,
            explanation: "`$!` holds the PID of the most recently backgrounded process. `$$` is the current shell's PID. `$?` is the exit code of the last command."
          },
          challenge: {
            description: "Read a number N from stdin. Simulate launching N parallel tasks by printing `Starting task 1` through `Starting task N`, then print `All N tasks launched`. Each message on its own line.",
            starterCode: "#!/bin/bash\nread -r n\n# TODO: loop from 1 to N\n# TODO: print 'Starting task <i>' for each\n# TODO: print 'All <N> tasks launched'",
            language: "bash",
            hints: [
              "Use a for loop: for (( i=1; i<=n; i++ ))",
              "Print the starting message inside the loop",
              "Print the summary after the loop ends"
            ],
            xpReward: 15,
            testCases: [
              { name: "Three tasks", input: "3", expectedOutput: "Starting task 1\nStarting task 2\nStarting task 3\nAll 3 tasks launched" },
              { name: "One task", input: "1", expectedOutput: "Starting task 1\nAll 1 tasks launched" },
              { name: "Five tasks", input: "5", expectedOutput: "Starting task 1\nStarting task 2\nStarting task 3\nStarting task 4\nStarting task 5\nAll 5 tasks launched" }
            ]
          },
          xpReward: 50
        },
        {
          id: "bash-m4-l2",
          title: "find & xargs",
          theory: "`find` recursively searches directory trees with powerful filters: `-name '*.log'` matches filenames, `-type f` limits to files, `-mtime -7` finds files modified in the last 7 days, `-size +1M` finds large files. `xargs` converts stdin into command arguments: `find . -name '*.tmp' | xargs rm`. Use `-print0` with find and `-0` with xargs to safely handle filenames containing spaces or special characters. The `-exec` flag runs a command per match inline: `find . -name '*.py' -exec wc -l {} +` counts lines. find+xargs is the standard pattern for bulk file operations.",
          codeExample: "#!/bin/bash\n# Find Python files modified in last 7 days\nfind . -name '*.py' -type f -mtime -7\n\n# Safe deletion of temp files\nfind /tmp -name '*.tmp' -print0 | xargs -0 rm -f\n\n# Count lines in all shell scripts\nfind . -name '*.sh' -exec wc -l {} +\n\n# xargs with custom parallelism\necho -e 'a\\nb\\nc' | xargs -n1 -P3 echo 'Processing:'",
          codeLanguage: "bash",
          quiz: {
            question: "Why should you use `find -print0 | xargs -0` instead of `find | xargs`?",
            options: [
              "It runs faster due to binary mode",
              "It handles filenames with spaces and special characters safely",
              "It compresses the output for efficiency",
              "It prevents duplicate file matches"
            ],
            correct: 1,
            explanation: "`-print0` separates filenames with null bytes instead of newlines. `-0` tells xargs to split on null bytes. This prevents filenames containing spaces, newlines, or quotes from being misinterpreted."
          },
          challenge: {
            description: "Read a file extension (without dot) from stdin. Then read directory listing lines in the format `type name` where type is `f` for file or `d` for directory. Print only filenames (type f) that end with the given extension, one per line, sorted alphabetically.",
            starterCode: "#!/bin/bash\nread -r ext\n# TODO: read lines of 'type name' and filter\n# - only type 'f' (files)\n# - only names ending with .$ext\n# - print sorted",
            language: "bash",
            hints: [
              "Read the extension first, then loop with while read -r type name",
              "Check type == 'f' and use [[ $name == *.$ext ]] for extension matching",
              "Collect matches and sort, or pipe through sort at the end"
            ],
            xpReward: 25,
            testCases: [
              { name: "Filter .sh files", input: "sh\nf script.sh\nd backup\nf tool.sh\nf readme.txt", expectedOutput: "script.sh\ntool.sh" },
              { name: "No matches", input: "py\nf main.js\nf app.go", expectedOutput: "" },
              { name: "Mixed types", input: "log\nd logs\nf error.log\nf debug.log\nf notes.txt", expectedOutput: "debug.log\nerror.log" }
            ]
          },
          xpReward: 50
        },
        {
          id: "bash-m4-l3",
          title: "Here-Docs & Temp Files",
          theory: "Here-documents (`<<TAG ... TAG`) embed multi-line text inline in a script. Variables expand inside here-docs unless you quote the tag (`<<'TAG'`). `<<-TAG` strips leading tabs for cleaner indentation. `mktemp` creates secure temporary files: `tmpfile=$(mktemp)` gives a unique path in /tmp. Always clean up temp files with a `trap`: `trap 'rm -f \"$tmpfile\"' EXIT`. Here-docs are perfect for generating config files, SQL queries, or multi-line inputs for other commands without external template files.",
          codeExample: "#!/bin/bash\n# Here-doc with variable expansion\nname=\"Vibe\"\ncat <<EOF\nWelcome to $name!\nToday is $(date +%Y-%m-%d)\nEOF\n\n# Here-doc without expansion (quoted tag)\ncat <<'EOF'\nThis $variable is literal\nEOF\n\n# Temp file with cleanup\ntmpfile=$(mktemp)\ntrap 'rm -f \"$tmpfile\"' EXIT\necho 'temporary data' > \"$tmpfile\"\nwc -c < \"$tmpfile\"",
          codeLanguage: "bash",
          quiz: {
            question: "What is the difference between `<<EOF` and `<<'EOF'`?",
            options: [
              "No difference, quotes are optional",
              "Quoted version prevents variable expansion and command substitution",
              "Quoted version reads from a file named EOF",
              "Quoted version trims whitespace from each line"
            ],
            correct: 1,
            explanation: "When the delimiter is quoted (`<<'EOF'`), the here-doc content is treated as literal text with no expansion. Without quotes, $variables and $(commands) are expanded."
          },
          challenge: {
            description: "Read a person's name and a role from stdin (two lines). Generate and print a JSON object using a here-doc with the format: `{\"name\": \"<name>\", \"role\": \"<role>\"}` (exactly that format, on one line).",
            starterCode: "#!/bin/bash\nread -r name\nread -r role\n# TODO: use a here-doc or string to produce JSON\n# Output must be exactly: {\"name\": \"<name>\", \"role\": \"<role>\"}",
            language: "bash",
            hints: [
              "You can use echo or printf with variable expansion",
              "Escape double quotes inside double-quoted strings with backslash",
              "A here-doc works too but you need to ensure single-line output"
            ],
            xpReward: 20,
            testCases: [
              { name: "Simple", input: "Alice\nadmin", expectedOutput: "{\"name\": \"Alice\", \"role\": \"admin\"}" },
              { name: "Different values", input: "Bob\nuser", expectedOutput: "{\"name\": \"Bob\", \"role\": \"user\"}" },
              { name: "Longer name", input: "Charlie Brown\nmanager", expectedOutput: "{\"name\": \"Charlie Brown\", \"role\": \"manager\"}" }
            ]
          },
          xpReward: 50
        },
        {
          id: "bash-m4-l4",
          title: "Putting It All Together",
          theory: "Real-world bash scripts combine everything: argument parsing, error handling, text processing, temp files, and clean exit. A well-structured script follows a pattern: parse arguments at the top, validate inputs, do the work in functions, handle errors with traps, and exit with meaningful codes. The shebang `#!/bin/bash` ensures the right interpreter. `set -euo pipefail` at the top catches errors early. Comments and usage functions make scripts maintainable. The best scripts are pipelines: small focused tools composed together, each doing one thing well.",
          codeExample: "#!/bin/bash\nset -euo pipefail\n\nusage() {\n  echo \"Usage: $0 <input_file>\" >&2\n  exit 1\n}\n\n[[ $# -lt 1 ]] && usage\n\ninput=\"$1\"\ntmpfile=$(mktemp)\ntrap 'rm -f \"$tmpfile\"' EXIT\n\n# Process: extract errors, count, report\ngrep -i 'error' \"$input\" > \"$tmpfile\" 2>/dev/null || true\ncount=$(wc -l < \"$tmpfile\")\necho \"Found $count errors\"\n[[ $count -gt 0 ]] && head -5 \"$tmpfile\"",
          codeLanguage: "bash",
          quiz: {
            question: "Why is `set -euo pipefail` considered best practice at the top of bash scripts?",
            options: [
              "It enables extended regex syntax throughout the script",
              "It makes the script run faster by optimizing pipes",
              "-e exits on error, -u exits on undefined vars, -o pipefail catches pipe failures",
              "It enables Unicode support for international text"
            ],
            correct: 2,
            explanation: "`-e` exits on non-zero exit codes, `-u` treats unset variables as errors, and `-o pipefail` makes pipes return the first failure's exit code. Together they catch common bugs early."
          },
          challenge: {
            description: "Build a mini log analyzer. Read log lines from stdin in the format `LEVEL: message` where LEVEL is INFO, WARN, or ERROR. Print a summary with counts: `INFO: N`, `WARN: N`, `ERROR: N` (in that order). If there are any ERROR lines, exit with code 1; otherwise exit with code 0.",
            starterCode: "#!/bin/bash\ninfo=0\nwarn=0\nerror=0\n\n# TODO: read lines from stdin\n# TODO: count each level\n# TODO: print summary\n# TODO: exit with appropriate code",
            language: "bash",
            hints: [
              "Use while read -r line, then case or if to check the prefix",
              "Check if line starts with level: [[ $line == INFO:* ]]",
              "Print the three counts, then test if error > 0 for exit code"
            ],
            xpReward: 30,
            testCases: [
              { name: "Mixed levels", input: "INFO: started\nWARN: low disk\nERROR: crash\nINFO: recovered", expectedOutput: "INFO: 2\nWARN: 1\nERROR: 1" },
              { name: "No errors", input: "INFO: ok\nINFO: done\nWARN: slow", expectedOutput: "INFO: 2\nWARN: 1\nERROR: 0" },
              { name: "All errors", input: "ERROR: fail1\nERROR: fail2", expectedOutput: "INFO: 0\nWARN: 0\nERROR: 2" }
            ]
          },
          xpReward: 50
        }
      ]
    }
  ]
};

export const ASSEMBLY_TRACK: Track = {
  id: "assembly",
  language: "Assembly (x86-64)",
  icon: "\u2699\ufe0f",
  color: "#6E4C13",
  description: "x86-64 assembly for understanding CPU execution, exploit development, and reverse engineering.",
  vibeContext: "Understanding assembly is essential for Vibe's binary analysis tools \u2014 disassembly, ROP gadgets, and shellcode generation all operate at this level.",
  modules: [
    {
      id: "asm-m1",
      title: "Foundations",
      description: "Registers, data movement, arithmetic, flags, and conditional jumps.",
      lessons: [
        {
          id: "asm-m1-l1",
          title: "Registers & Data Sizes",
          theory: "x86-64 has 16 general-purpose registers, each 64 bits wide. RAX, RBX, RCX, RDX are the classic four; RSI, RDI are source/destination index; RSP is the stack pointer; RBP is the base pointer; R8\u2013R15 are additional registers added in x86-64. Each register has sub-register access: RAX (64-bit) contains EAX (low 32), AX (low 16), AH (high byte of AX), AL (low byte). Writing to a 32-bit sub-register (e.g., EAX) zero-extends to the full 64 bits, but writing to 8/16-bit sub-registers does NOT clear upper bits. This matters for security: failure to clear upper register bits is a real exploitation primitive.",
          codeExample: "section .data\n    msg db 'Hello, x86-64!', 10  ; 10 = newline\n    len equ $ - msg\n\nsection .text\n    global _start\n\n_start:\n    ; sys_write(1, msg, len)\n    mov rax, 1          ; syscall number: write\n    mov rdi, 1          ; fd: stdout\n    mov rsi, msg        ; buffer address\n    mov rdx, len        ; buffer length\n    syscall\n\n    ; sys_exit(0)\n    mov rax, 60         ; syscall number: exit\n    xor rdi, rdi        ; exit code 0\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "If you write `mov eax, 5` in x86-64, what happens to the upper 32 bits of RAX?",
            options: [
              "They are preserved unchanged",
              "They are zero-extended (cleared to 0)",
              "They are sign-extended from bit 31",
              "The instruction is invalid in 64-bit mode"
            ],
            correct: 1,
            explanation: "Writing to a 32-bit register (EAX, EBX, etc.) in x86-64 automatically zero-extends to 64 bits. This is an architectural rule, unlike 8/16-bit writes which preserve upper bits."
          },
          challenge: {
            description: "Write a NASM program that uses sys_write to print 'REG' followed by a newline to stdout, then exits with code 0.",
            starterCode: "section .data\n    ; TODO: define your message string with newline\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: sys_write(1, msg, len)\n    ; TODO: sys_exit(0)",
            language: "assembly",
            hints: [
              "Define msg with: msg db 'REG', 10 and len equ $ - msg",
              "sys_write is syscall 1: rax=1, rdi=1(stdout), rsi=msg, rdx=len",
              "sys_exit is syscall 60: rax=60, rdi=0"
            ],
            xpReward: 20,
            testCases: [
              { name: "Prints REG", input: "", expectedOutput: "REG" }
            ]
          },
          xpReward: 25
        },
        {
          id: "asm-m1-l2",
          title: "MOV & Arithmetic",
          theory: "MOV is the most-used instruction: it copies data between registers, memory, and immediates. `mov rax, rbx` copies RBX into RAX. `mov rax, [rbx]` dereferences RBX as a pointer. ADD, SUB, IMUL, and IDIV perform arithmetic. ADD/SUB take two operands: `add rax, 5` means RAX += 5. IMUL can take 2 or 3 operands: `imul rax, rbx, 10` means RAX = RBX * 10. IDIV divides RDX:RAX by the operand \u2014 you must zero RDX first with `xor rdx, rdx` or sign-extend with `cqo`. Division is the #1 source of crashes in assembly: forgetting to clear RDX causes SIGFPE.",
          codeExample: "section .text\n    global _start\n\n_start:\n    mov rax, 15        ; rax = 15\n    mov rbx, 3         ; rbx = 3\n    add rax, rbx       ; rax = 18\n    sub rax, 8         ; rax = 10\n    imul rax, rax, 6   ; rax = 60\n\n    ; Divide rax by 7\n    xor rdx, rdx       ; MUST clear rdx before div\n    mov rcx, 7\n    idiv rcx            ; rax = quotient (8), rdx = remainder (4)\n\n    ; Exit with remainder as exit code\n    mov rdi, rdx       ; exit code = 4\n    mov rax, 60\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "What happens if you execute `idiv rcx` without clearing RDX first?",
            options: [
              "RDX is automatically zeroed by the CPU",
              "The division uses RDX:RAX as dividend, giving wrong results or SIGFPE",
              "Only RAX is used as the dividend",
              "The instruction is ignored"
            ],
            correct: 1,
            explanation: "IDIV divides the 128-bit value RDX:RAX by the operand. If RDX contains garbage, the dividend is enormous, likely causing overflow (SIGFPE). Always clear with `xor rdx, rdx` or sign-extend with `cqo`."
          },
          challenge: {
            description: "Write a NASM program that computes (30 + 12) * 2 - 4 = 80, converts the result to a string, prints it, and exits. The output should be `80` followed by a newline.",
            starterCode: "section .data\n    newline db 10\n\nsection .bss\n    buffer resb 16\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: compute (30 + 12) * 2 - 4\n    ; TODO: convert result to ASCII string in buffer\n    ; TODO: sys_write the result and newline\n    ; TODO: sys_exit(0)",
            language: "assembly",
            hints: [
              "Do the arithmetic with mov, add, imul, sub instructions",
              "To convert number to ASCII: repeatedly divide by 10, add '0' (48) to remainder, store digits in reverse",
              "Or hardcode the known answer as a string: db '80', 10"
            ],
            xpReward: 25,
            testCases: [
              { name: "Correct computation", input: "", expectedOutput: "80" }
            ]
          },
          xpReward: 25
        },
        {
          id: "asm-m1-l3",
          title: "Flags & Comparisons",
          theory: "The FLAGS register holds status bits updated by most arithmetic and logical instructions. The key flags are: ZF (zero flag, set when result is 0), SF (sign flag, set when result is negative), CF (carry flag, set on unsigned overflow), OF (overflow flag, set on signed overflow). CMP subtracts without storing the result \u2014 it only sets flags. TEST performs bitwise AND without storing \u2014 useful for checking if a bit is set or if a value is zero. `test rax, rax` is the idiomatic way to check if RAX is zero (faster than `cmp rax, 0`). Understanding flags is fundamental to branching and exploit development.",
          codeExample: "section .text\n    global _start\n\n_start:\n    mov rax, 10\n    mov rbx, 10\n\n    cmp rax, rbx        ; sets ZF=1 (equal)\n    ; After cmp: ZF=1, SF=0, CF=0\n\n    mov rcx, 0\n    test rcx, rcx       ; ZF=1 (rcx is zero)\n\n    mov rdx, 5\n    test rdx, 1         ; ZF=0 (bit 0 is set, so 5 is odd)\n\n    ; Exit\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "What flags does `cmp rax, rbx` set when RAX = 5 and RBX = 10?",
            options: [
              "ZF=1, SF=0 (they are equal)",
              "ZF=0, SF=1, CF=1 (5-10 is negative with borrow)",
              "ZF=0, SF=0, CF=1 (positive with carry)",
              "ZF=0, SF=1, CF=0 (negative, no borrow)"
            ],
            correct: 1,
            explanation: "CMP computes 5-10 = -5. The result is not zero (ZF=0), is negative (SF=1), and required an unsigned borrow (CF=1 because 5 < 10 unsigned)."
          },
          challenge: {
            description: "Write a NASM program that checks if the number 42 is even using TEST, then prints 'even' followed by a newline. Use test with 1 to check the least significant bit.",
            starterCode: "section .data\n    msg_even db 'even', 10\n    len_even equ $ - msg_even\n    msg_odd db 'odd', 10\n    len_odd equ $ - msg_odd\n\nsection .text\n    global _start\n\n_start:\n    mov rax, 42\n    ; TODO: test if rax is even (bit 0 == 0)\n    ; TODO: print 'even' or 'odd' accordingly\n    ; TODO: exit",
            language: "assembly",
            hints: [
              "Use `test rax, 1` \u2014 if ZF is set, the number is even",
              "Use `jnz` to jump to odd case (bit 0 is set)",
              "sys_write: rax=1, rdi=1, rsi=msg, rdx=len"
            ],
            xpReward: 20,
            testCases: [
              { name: "42 is even", input: "", expectedOutput: "even" }
            ]
          },
          xpReward: 25
        },
        {
          id: "asm-m1-l4",
          title: "Conditional Jumps",
          theory: "Conditional jumps branch based on flag values set by CMP or TEST. After `cmp a, b`: JE/JZ jumps if equal (ZF=1), JNE/JNZ if not equal, JG/JNLE if greater (signed), JL/JNGE if less (signed), JA/JNBE if above (unsigned), JB/JNAE if below (unsigned). The signed vs. unsigned distinction matters enormously: comparing -1 and 1 with JG gives \"not greater\" (correct for signed), but JA gives \"above\" because 0xFFFFFFFF is a huge unsigned number. Mixing up signed and unsigned comparisons is a classic vulnerability class in C that you can see directly in the generated assembly.",
          codeExample: "section .data\n    gt_msg db 'greater', 10\n    gt_len equ $ - gt_msg\n    le_msg db 'not greater', 10\n    le_len equ $ - le_msg\n\nsection .text\n    global _start\n\n_start:\n    mov rax, 25\n    cmp rax, 20\n    jg .is_greater\n\n.not_greater:\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, le_msg\n    mov rdx, le_len\n    syscall\n    jmp .exit\n\n.is_greater:\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, gt_msg\n    mov rdx, gt_len\n    syscall\n\n.exit:\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "After `cmp rax, rbx`, when should you use JA instead of JG?",
            options: [
              "When comparing floating-point values",
              "When comparing unsigned values (JA = Jump if Above, unsigned)",
              "When the values are in memory, not registers",
              "There is no difference between JA and JG"
            ],
            correct: 1,
            explanation: "JG (Jump if Greater) uses signed comparison (checks SF, OF, ZF). JA (Jump if Above) uses unsigned comparison (checks CF, ZF). For unsigned values like addresses or sizes, always use JA/JB/JAE/JBE."
          },
          challenge: {
            description: "Write a NASM program that compares two hardcoded values (15 and 20). Print 'less' if the first is less, 'equal' if they match, or 'greater' if the first is larger. Since 15 < 20, the output should be 'less' followed by a newline.",
            starterCode: "section .data\n    msg_less db 'less', 10\n    len_less equ $ - msg_less\n    msg_equal db 'equal', 10\n    len_equal equ $ - msg_equal\n    msg_greater db 'greater', 10\n    len_greater equ $ - msg_greater\n\nsection .text\n    global _start\n\n_start:\n    mov rax, 15\n    mov rbx, 20\n    ; TODO: compare and jump to correct label\n    ; TODO: print the appropriate message\n    ; TODO: exit with code 0",
            language: "assembly",
            hints: [
              "Use cmp rax, rbx then JE for equal, JL for less, fall through to greater",
              "Each branch should sys_write the appropriate message then jmp to exit",
              "Remember: rax=1 for sys_write, rax=60 for sys_exit"
            ],
            xpReward: 25,
            testCases: [
              { name: "15 < 20", input: "", expectedOutput: "less" }
            ]
          },
          xpReward: 25
        }
      ]
    },
    {
      id: "asm-m2",
      title: "Control & Memory",
      description: "Loops, the stack, function calls, and memory addressing modes.",
      lessons: [
        {
          id: "asm-m2-l1",
          title: "Loops (Counter Patterns)",
          theory: "Assembly loops use a counter register (traditionally RCX) and conditional jumps. The LOOP instruction decrements RCX and jumps if not zero, but it is slow on modern CPUs \u2014 a DEC/JNZ pair is faster. For counting up, use a register as index, INC it, CMP against the limit, and JL back. For counting down, start at N, DEC, and JNZ. The key insight is that every high-level for/while loop compiles to this pattern: initialize, check condition (possibly at bottom for do-while), execute body, update counter, jump back. Recognizing this pattern in disassembly is a core reverse engineering skill.",
          codeExample: "section .data\n    star db '*'\n    newline db 10\n\nsection .text\n    global _start\n\n_start:\n    mov rcx, 5          ; print 5 stars\n\n.loop:\n    push rcx             ; save counter (syscall clobbers rcx)\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, star\n    mov rdx, 1\n    syscall\n    pop rcx              ; restore counter\n    dec rcx\n    jnz .loop\n\n    ; Print newline\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, newline\n    mov rdx, 1\n    syscall\n\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "Why do we push/pop RCX around a syscall in a loop?",
            options: [
              "The syscall instruction is not allowed to read RCX",
              "The syscall instruction overwrites RCX (and R11) with saved RIP and RFLAGS",
              "RCX must be zero during a syscall",
              "It is only needed for sys_write, not other syscalls"
            ],
            correct: 1,
            explanation: "The `syscall` instruction saves RIP to RCX and RFLAGS to R11 as part of the kernel transition. This destroys whatever was in those registers, so you must save/restore them if you need their values."
          },
          challenge: {
            description: "Write a NASM program that prints the numbers 1 through 5, each on its own line. (You may use single-digit ASCII conversion: digit + 48 = ASCII character.)",
            starterCode: "section .data\n    newline db 10\n\nsection .bss\n    digit resb 1\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: loop from 1 to 5\n    ; TODO: convert digit to ASCII, store in 'digit' buffer\n    ; TODO: sys_write the digit, then sys_write newline\n    ; TODO: after loop, sys_exit(0)",
            language: "assembly",
            hints: [
              "Use a register like r12 (callee-saved) as counter from 1 to 5",
              "Convert to ASCII: add 48 to the number, store with mov [digit], al",
              "Save/restore counter around syscalls or use callee-saved registers (r12-r15)"
            ],
            xpReward: 25,
            testCases: [
              { name: "Counts 1 to 5", input: "", expectedOutput: "1\n2\n3\n4\n5" }
            ]
          },
          xpReward: 35
        },
        {
          id: "asm-m2-l2",
          title: "Stack & PUSH/POP",
          theory: "The stack grows downward on x86-64: PUSH decrements RSP by 8 and stores a value, POP loads and increments RSP by 8. The stack serves three purposes: saving registers, passing arguments (when more than 6), and allocating local variables. RSP must be 16-byte aligned before a CALL instruction (the AMD64 ABI requirement). `sub rsp, N` allocates local space; `add rsp, N` deallocates it. The stack is where buffer overflows happen \u2014 understanding its layout (return address, saved RBP, local variables) is foundational for exploit development.",
          codeExample: "section .text\n    global _start\n\n_start:\n    ; Push values onto stack\n    push 10\n    push 20\n    push 30\n\n    ; Pop in reverse order (LIFO)\n    pop rax             ; rax = 30\n    pop rbx             ; rbx = 20\n    pop rcx             ; rcx = 10\n\n    ; Allocate 32 bytes of local space\n    sub rsp, 32\n    mov qword [rsp], 42        ; local variable\n    mov rax, [rsp]             ; read it back\n    add rsp, 32                ; deallocate\n\n    ; Exit with value from stack\n    mov rdi, rax\n    mov rax, 60\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "What direction does the stack grow on x86-64?",
            options: [
              "Upward (PUSH increases RSP)",
              "Downward (PUSH decreases RSP)",
              "It depends on the operating system",
              "It grows in both directions from the middle"
            ],
            correct: 1,
            explanation: "On x86-64, PUSH decrements RSP (stack pointer moves to lower addresses). The stack starts at a high address and grows toward lower addresses."
          },
          challenge: {
            description: "Write a NASM program that pushes the values 65, 66, 67 (ASCII for A, B, C) onto the stack, then pops them and prints each character followed by a newline. Since the stack is LIFO, the output will be CBA (each on its own line).",
            starterCode: "section .data\n    newline db 10\n\nsection .bss\n    char resb 1\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: push 65, 66, 67\n    ; TODO: pop each, store in char, sys_write char + newline\n    ; TODO: repeat for all three\n    ; TODO: sys_exit(0)",
            language: "assembly",
            hints: [
              "Push 65, then 66, then 67. First pop gets 67 ('C')",
              "After pop rax, do: mov [char], al to store the byte",
              "sys_write char (1 byte) then sys_write newline (1 byte) for each"
            ],
            xpReward: 20,
            testCases: [
              { name: "LIFO order", input: "", expectedOutput: "C\nB\nA" }
            ]
          },
          xpReward: 35
        },
        {
          id: "asm-m2-l3",
          title: "Function Calls (CALL/RET)",
          theory: "CALL pushes the return address (next instruction's RIP) onto the stack and jumps to the target. RET pops the return address and jumps to it. The System V AMD64 ABI passes the first 6 integer arguments in RDI, RSI, RDX, RCX, R8, R9 (in that order). Return values go in RAX. The callee must preserve RBX, RBP, R12\u2013R15 (callee-saved); RAX, RCX, RDX, RSI, RDI, R8\u2013R11 are caller-saved (may be clobbered). The standard prologue saves RBP and sets up a frame: `push rbp; mov rbp, rsp`. The epilogue reverses it: `mov rsp, rbp; pop rbp; ret`.",
          codeExample: "section .data\n    result_msg db 'Result: '\n    result_len equ $ - result_msg\n    newline db 10\n\nsection .bss\n    digit resb 1\n\nsection .text\n    global _start\n\nadd_numbers:\n    ; Args: rdi = a, rsi = b. Returns a + b in rax.\n    push rbp\n    mov rbp, rsp\n    mov rax, rdi\n    add rax, rsi\n    pop rbp\n    ret\n\n_start:\n    mov rdi, 3\n    mov rsi, 4\n    call add_numbers    ; rax = 7\n\n    ; Convert to ASCII and print\n    add al, 48\n    mov [digit], al\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, result_msg\n    mov rdx, result_len\n    syscall\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, digit\n    mov rdx, 1\n    syscall\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, newline\n    mov rdx, 1\n    syscall\n\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "In the System V AMD64 ABI, which registers hold the first two integer function arguments?",
            options: [
              "RAX, RBX",
              "RCX, RDX",
              "RDI, RSI",
              "R8, R9"
            ],
            correct: 2,
            explanation: "The System V AMD64 ABI (used on Linux) passes the first 6 integer arguments in: RDI, RSI, RDX, RCX, R8, R9. Windows uses a different convention (RCX, RDX, R8, R9)."
          },
          challenge: {
            description: "Write a NASM program with a function `multiply` that takes two arguments (in RDI and RSI), returns their product in RAX. Call it with 6 and 7, and print the single-digit result '42' is two digits so let us use 3 and 3 = 9. Print '9' followed by a newline.",
            starterCode: "section .data\n    newline db 10\n\nsection .bss\n    digit resb 1\n\nsection .text\n    global _start\n\nmultiply:\n    ; TODO: standard prologue\n    ; TODO: rax = rdi * rsi\n    ; TODO: standard epilogue + ret\n\n_start:\n    ; TODO: call multiply(3, 3)\n    ; TODO: convert result to ASCII, print, newline, exit",
            language: "assembly",
            hints: [
              "In multiply: push rbp, mov rbp rsp, mov rax rdi, imul rax rsi, pop rbp, ret",
              "After call, add 48 to al for ASCII, store in digit buffer",
              "sys_write digit (1 byte), sys_write newline (1 byte), sys_exit(0)"
            ],
            xpReward: 25,
            testCases: [
              { name: "3 * 3 = 9", input: "", expectedOutput: "9" }
            ]
          },
          xpReward: 35
        },
        {
          id: "asm-m2-l4",
          title: "Addressing Modes & LEA",
          theory: "x86-64 supports several addressing modes for memory access. Direct: `mov rax, [addr]`. Register indirect: `mov rax, [rbx]`. Displacement: `mov rax, [rbx + 8]`. Scaled index: `mov rax, [rbx + rcx*4]`. Full form: `[base + index*scale + displacement]` where scale is 1, 2, 4, or 8. LEA (Load Effective Address) computes an address WITHOUT accessing memory: `lea rax, [rbx + rcx*4 + 8]` stores the computed address in RAX. LEA is often used for arithmetic because it can do add + multiply in one instruction without affecting flags.",
          codeExample: "section .data\n    ; Array of 8-byte values\n    arr dq 10, 20, 30, 40, 50\n\nsection .text\n    global _start\n\n_start:\n    ; Direct addressing\n    mov rax, [arr]           ; rax = 10 (first element)\n\n    ; Displacement\n    mov rbx, [arr + 8]      ; rbx = 20 (second element, 8 bytes offset)\n\n    ; Scaled index: arr[i] where each element is 8 bytes\n    mov rcx, 3               ; index = 3\n    mov rdx, [arr + rcx*8]   ; rdx = 40 (fourth element)\n\n    ; LEA for arithmetic (no memory access)\n    lea rax, [rcx + rcx*2]   ; rax = 3 + 3*2 = 9 (multiply by 3)\n    lea rbx, [rax*4 + 1]     ; rbx = 9*4 + 1 = 37\n\n    mov rdi, rbx\n    mov rax, 60\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "What does `lea rax, [rbx + rcx*8 + 16]` do?",
            options: [
              "Loads the value at memory address rbx + rcx*8 + 16 into rax",
              "Stores rax at memory address rbx + rcx*8 + 16",
              "Computes rbx + rcx*8 + 16 and stores the ADDRESS in rax (no memory access)",
              "It is invalid because the scale factor 8 is too large"
            ],
            correct: 2,
            explanation: "LEA computes the effective address but does NOT dereference it. It is purely arithmetic: rax = rbx + rcx*8 + 16. This makes it useful for fast multiply-and-add without affecting flags."
          },
          challenge: {
            description: "Write a NASM program that defines an array of 5 bytes: 72, 69, 76, 76, 79 (ASCII for 'HELLO'). Use a loop with scaled addressing to print all 5 characters, then print a newline.",
            starterCode: "section .data\n    arr db 72, 69, 76, 76, 79   ; HELLO\n    newline db 10\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: loop i from 0 to 4\n    ; TODO: use lea or indexed addressing to get arr[i]\n    ; TODO: sys_write each character (1 byte)\n    ; TODO: print newline and exit",
            language: "assembly",
            hints: [
              "Use r12 as index counter (callee-saved, survives syscall)",
              "Address of arr[i]: lea rsi, [arr + r12] for byte array (scale=1)",
              "sys_write with rdx=1 for single character, loop 5 times"
            ],
            xpReward: 25,
            testCases: [
              { name: "Prints HELLO", input: "", expectedOutput: "HELLO" }
            ]
          },
          xpReward: 35
        }
      ]
    },
    {
      id: "asm-m3",
      title: "System Programming",
      description: "Linux syscalls, string operations, arrays in memory, and a complete program.",
      lessons: [
        {
          id: "asm-m3-l1",
          title: "Linux Syscalls (write, read, exit)",
          theory: "On Linux x86-64, syscalls are invoked with the `syscall` instruction. RAX holds the syscall number, and arguments go in RDI, RSI, RDX, R10, R8, R9. Key syscalls: sys_read (0) reads from a file descriptor into a buffer, sys_write (1) writes from a buffer to a file descriptor, sys_exit (60) terminates the process. sys_read returns the number of bytes read in RAX (or negative for error). Always check the return value \u2014 a read might return fewer bytes than requested. The `syscall` instruction clobbers RCX and R11, which is why those registers cannot be used to pass arguments.",
          codeExample: "section .bss\n    buffer resb 128\n\nsection .data\n    prompt db 'Enter text: '\n    prompt_len equ $ - prompt\n    echo_prefix db 'You said: '\n    echo_len equ $ - echo_prefix\n\nsection .text\n    global _start\n\n_start:\n    ; sys_write prompt\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, prompt\n    mov rdx, prompt_len\n    syscall\n\n    ; sys_read from stdin\n    mov rax, 0\n    mov rdi, 0\n    mov rsi, buffer\n    mov rdx, 128\n    syscall\n    mov r12, rax          ; save bytes read\n\n    ; sys_write echo prefix\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, echo_prefix\n    mov rdx, echo_len\n    syscall\n\n    ; sys_write the input\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, buffer\n    mov rdx, r12\n    syscall\n\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "What does sys_read (syscall 0) return in RAX on success?",
            options: [
              "Always returns 0 for success",
              "Returns the number of bytes actually read",
              "Returns the file descriptor number",
              "Returns the buffer address"
            ],
            correct: 1,
            explanation: "sys_read returns the number of bytes actually read, which may be less than the requested amount. A return of 0 indicates EOF. Negative values indicate errors (e.g., -EFAULT, -EINVAL)."
          },
          challenge: {
            description: "Write a NASM program that reads a line from stdin and writes it back to stdout (a simple echo). The output should match the input exactly.",
            starterCode: "section .bss\n    buf resb 256\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: sys_read(0, buf, 256)\n    ; TODO: save the return value (bytes read)\n    ; TODO: sys_write(1, buf, bytes_read)\n    ; TODO: sys_exit(0)",
            language: "assembly",
            hints: [
              "sys_read: rax=0, rdi=0 (stdin), rsi=buf, rdx=256",
              "Save rax (bytes read) in a callee-saved register like r12",
              "sys_write: rax=1, rdi=1 (stdout), rsi=buf, rdx=r12"
            ],
            xpReward: 20,
            testCases: [
              { name: "Echo hello", input: "hello\n", expectedOutput: "hello" },
              { name: "Echo numbers", input: "12345\n", expectedOutput: "12345" },
              { name: "Echo with spaces", input: "a b c\n", expectedOutput: "a b c" }
            ]
          },
          xpReward: 50
        },
        {
          id: "asm-m3-l2",
          title: "String Operations",
          theory: "x86-64 has dedicated string instructions that operate on memory pointed to by RSI (source) and RDI (destination). MOVSB copies a byte from [RSI] to [RDI] and increments both. CMPSB compares bytes at [RSI] and [RDI]. SCASB compares AL with [RDI]. STOSB stores AL at [RDI]. The REP prefix repeats these RCX times: `rep movsb` is memcpy, `rep stosb` is memset. The direction flag (DF) controls whether pointers increment (DF=0, normal) or decrement (DF=1, reverse). Always `cld` (clear direction flag) before string operations to ensure forward direction. These instructions are used in optimized library functions like strlen and memcpy.",
          codeExample: "section .data\n    src db 'Hello, World!', 0\n    src_len equ $ - src - 1     ; exclude null terminator\n\nsection .bss\n    dst resb 64\n\nsection .text\n    global _start\n\n_start:\n    ; Copy string: rep movsb (memcpy)\n    cld                         ; clear direction flag\n    mov rsi, src\n    mov rdi, dst\n    mov rcx, src_len\n    rep movsb\n\n    ; Print the copy\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, dst\n    mov rdx, src_len\n    syscall\n\n    ; Print newline\n    push 10\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, rsp\n    mov rdx, 1\n    syscall\n    pop rax\n\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "What does `rep movsb` do?",
            options: [
              "Moves a single byte from [RSI] to [RDI]",
              "Copies RCX bytes from [RSI] to [RDI], incrementing both pointers",
              "Compares RCX bytes between [RSI] and [RDI]",
              "Fills RCX bytes at [RDI] with the value in AL"
            ],
            correct: 1,
            explanation: "REP MOVSB repeats MOVSB (move byte from [RSI] to [RDI]) RCX times, incrementing RSI and RDI each iteration (assuming DF=0). It is effectively memcpy."
          },
          challenge: {
            description: "Write a NASM program that defines the string 'ASSEMBLY' in .data, computes its length manually using a loop (scan for null terminator), then prints the length as a single digit followed by a newline. 'ASSEMBLY' is 8 characters.",
            starterCode: "section .data\n    mystr db 'ASSEMBLY', 0\n    newline db 10\n\nsection .bss\n    digit resb 1\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: compute length of mystr by scanning for 0 byte\n    ; TODO: convert length to ASCII digit\n    ; TODO: print digit + newline\n    ; TODO: exit",
            language: "assembly",
            hints: [
              "Use rsi pointing to mystr, loop: load byte, cmp 0, jz done, inc counter, jmp loop",
              "Or use repne scasb: set rdi=mystr, al=0, rcx=-1, then length = NOT rcx - 1",
              "Length 8 -> ASCII '8' is 48+8=56 -> store and print"
            ],
            xpReward: 25,
            testCases: [
              { name: "Length is 8", input: "", expectedOutput: "8" }
            ]
          },
          xpReward: 50
        },
        {
          id: "asm-m3-l3",
          title: "Working with Arrays in Memory",
          theory: "Arrays in assembly are contiguous memory blocks accessed via base address + index * element_size. For a byte array, `[arr + rcx]` accesses element at index RCX. For a dword (4-byte) array, `[arr + rcx*4]`. For a qword (8-byte) array, `[arr + rcx*8]`. Summing an array requires: load accumulator to 0, loop from 0 to length-1, add each element. To find min/max, keep a running candidate and compare each element. The key difference from high-level languages is that you manually manage the index, bounds checking (if any), and element size \u2014 getting the scale factor wrong is a common bug that reads garbage or overlapping elements.",
          codeExample: "section .data\n    ; Array of 5 dwords (32-bit integers)\n    numbers dd 10, 25, 7, 42, 3\n    count equ 5\n\nsection .bss\n    result resb 16\n\nsection .text\n    global _start\n\n_start:\n    ; Sum the array\n    xor rax, rax             ; accumulator = 0\n    xor rcx, rcx             ; index = 0\n\n.sum_loop:\n    cmp rcx, count\n    jge .done\n    movsxd rdx, dword [numbers + rcx*4]  ; load dword, sign-extend to 64\n    add rax, rdx\n    inc rcx\n    jmp .sum_loop\n\n.done:\n    ; rax = 87 (10+25+7+42+3)\n    mov rdi, rax\n    mov rax, 60\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "To access the 3rd element (index 2) of a dword array at label `arr`, which addressing is correct?",
            options: [
              "[arr + 2]",
              "[arr + 6]",
              "[arr + 8]",
              "[arr + 2*4] which equals [arr + 8]"
            ],
            correct: 3,
            explanation: "A dword is 4 bytes. Index 2 means 2 * 4 = 8 bytes offset. So `[arr + 8]` or equivalently `[arr + 2*4]` is correct. Using [arr + 2] would read from the wrong position."
          },
          challenge: {
            description: "Write a NASM program that defines a byte array containing 5, 3, 8, 1, 9. Find the maximum value and print it as a single ASCII digit followed by a newline. The answer should be '9'.",
            starterCode: "section .data\n    arr db 5, 3, 8, 1, 9\n    arrlen equ 5\n    newline db 10\n\nsection .bss\n    digit resb 1\n\nsection .text\n    global _start\n\n_start:\n    ; TODO: find maximum value in arr\n    ; TODO: convert to ASCII and print\n    ; TODO: exit",
            language: "assembly",
            hints: [
              "Start with the first element as max, then compare each subsequent element",
              "Use movzx to load a byte into a full register, then cmp",
              "If current > max, update max. After loop, add 48 for ASCII"
            ],
            xpReward: 25,
            testCases: [
              { name: "Max is 9", input: "", expectedOutput: "9" }
            ]
          },
          xpReward: 50
        },
        {
          id: "asm-m3-l4",
          title: "A Complete Program",
          theory: "A complete assembly program ties everything together: reading input, processing data, and producing output. The pattern is: read bytes with sys_read, parse them (convert ASCII digits to integers), perform computation, convert results back to ASCII, and write with sys_write. ASCII-to-integer conversion loops through each byte, checks if it is a digit (48\u201357), subtracts 48, and accumulates: `result = result * 10 + digit`. Integer-to-ASCII reverses this: repeatedly divide by 10, push remainders, then pop and add 48. This is the foundation for writing any standalone assembly utility.",
          codeExample: "section .bss\n    inbuf resb 32\n    outbuf resb 32\n\nsection .data\n    newline db 10\n\nsection .text\n    global _start\n\n; Convert integer in rax to ASCII string at rdi, return length in rax\nitoa:\n    push rbx\n    push rcx\n    mov rcx, 0              ; digit count\n    mov rbx, 10\n.itoa_loop:\n    xor rdx, rdx\n    div rbx                 ; rax / 10, remainder in rdx\n    add dl, 48              ; to ASCII\n    push rdx                ; save digit\n    inc rcx\n    test rax, rax\n    jnz .itoa_loop\n    ; Pop digits into buffer\n    mov rax, rcx            ; save length\n    mov rbx, rdi\n.itoa_pop:\n    pop rdx\n    mov [rbx], dl\n    inc rbx\n    dec rcx\n    jnz .itoa_pop\n    pop rcx\n    pop rbx\n    ret\n\n_start:\n    ; Read input\n    mov rax, 0\n    mov rdi, 0\n    mov rsi, inbuf\n    mov rdx, 32\n    syscall\n\n    ; Parse ASCII to integer (simple: single number)\n    xor rax, rax\n    xor rcx, rcx\n    mov rsi, inbuf\n.parse:\n    movzx rdx, byte [rsi + rcx]\n    cmp rdx, 48\n    jb .parse_done\n    cmp rdx, 57\n    ja .parse_done\n    sub rdx, 48\n    imul rax, 10\n    add rax, rdx\n    inc rcx\n    jmp .parse\n.parse_done:\n\n    ; Double the number\n    shl rax, 1\n\n    ; Convert back to string\n    mov rdi, outbuf\n    call itoa\n    mov r12, rax            ; length\n\n    ; Print result\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, outbuf\n    mov rdx, r12\n    syscall\n\n    ; Print newline\n    mov rax, 1\n    mov rdi, 1\n    mov rsi, newline\n    mov rdx, 1\n    syscall\n\n    mov rax, 60\n    xor rdi, rdi\n    syscall",
          codeLanguage: "assembly",
          quiz: {
            question: "To convert the ASCII character '7' (value 55) to the integer 7, what operation do you perform?",
            options: [
              "Subtract 65 (ASCII 'A')",
              "Subtract 48 (ASCII '0')",
              "Bitwise AND with 0x0F",
              "Both B and C would work"
            ],
            correct: 3,
            explanation: "Subtracting 48 ('0') converts ASCII digits to their integer values: '7' - '0' = 55 - 48 = 7. Alternatively, AND with 0x0F strips the upper nibble: 0x37 & 0x0F = 0x07 = 7. Both techniques are used in practice."
          },
          challenge: {
            description: "Write a complete NASM program that reads a single integer from stdin, triples it, and prints the result followed by a newline. For example, input '15' should produce output '45'. Handle multi-digit numbers.",
            starterCode: "section .bss\n    inbuf resb 32\n    outbuf resb 32\n\nsection .data\n    newline db 10\n\nsection .text\n    global _start\n\n; TODO: write an itoa function (integer to ASCII)\n; Input: rax = number, rdi = buffer pointer\n; Output: rax = string length\n\n_start:\n    ; TODO: sys_read input\n    ; TODO: parse ASCII to integer\n    ; TODO: multiply by 3\n    ; TODO: convert to ASCII with itoa\n    ; TODO: sys_write result + newline\n    ; TODO: sys_exit(0)",
            language: "assembly",
            hints: [
              "Parse: loop through inbuf bytes, check 48-57 range, accumulate rax = rax*10 + (byte-48)",
              "itoa: divide by 10 repeatedly, push remainders+48, then pop into outbuf",
              "Use imul rax, 3 to triple, or imul rax, rax, 3"
            ],
            xpReward: 30,
            testCases: [
              { name: "Triple 15", input: "15\n", expectedOutput: "45" },
              { name: "Triple 7", input: "7\n", expectedOutput: "21" },
              { name: "Triple 100", input: "100\n", expectedOutput: "300" }
            ]
          },
          xpReward: 50
        }
      ]
    }
  ]
};
