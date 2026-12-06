/**
 * Comprehensive code scaffolding library for Mentor Mode.
 * Each entry provides educational code snippets with detailed comments
 * explaining WHY things work, not just HOW.
 */

export interface ScaffoldingItem {
  id: string;
  category: string;
  subcategory?: string;
  name: string;
  description: string;
  language: 'go' | 'python' | 'typescript' | 'rust' | 'c' | 'javascript' | 'all';
  difficulty: 'beginner' | 'intermediate' | 'advanced';
  /** The template code with placeholder markers */
  template: string;
  /** Explanation of what the code does */
  explanation: string;
  /** Key concepts demonstrated */
  concepts: string[];
  /** Common variations or extensions */
  variations?: string[];
  /** Common mistakes and how to avoid them */
  pitfalls?: string[];
}

export const SCAFFOLDING_LIBRARY: ScaffoldingItem[] = [
  // ═══════════════════════════════════════════════════════════════════════════════
  // CONTROL FLOW
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'if-else',
    category: 'Control Flow',
    subcategory: 'Conditionals',
    name: 'If/Else Statement',
    description: 'Basic conditional branching to execute different code based on conditions',
    language: 'all',
    difficulty: 'beginner',
    template: `// IF/ELSE - Making decisions in code
// The condition inside () is evaluated to true or false
// If true, the first block executes; otherwise, the else block executes

const temperature = 72;

if (temperature > 80) {
    // This runs when the condition is TRUE
    console.log("It's hot outside!");
} else if (temperature > 60) {
    // This runs when the first condition is false, but this one is true
    console.log("The weather is nice.");
} else {
    // This runs when ALL previous conditions are false
    console.log("It's cold outside!");
}

// KEY CONCEPTS:
// 1. Conditions return boolean (true/false) values
// 2. else if allows checking multiple conditions in order
// 3. else is optional - catch-all for when no conditions match
// 4. Conditions are checked TOP to BOTTOM, first match wins`,
    explanation: 'Conditional statements let your program make decisions. The computer evaluates each condition in order and executes the first block whose condition is true.',
    concepts: ['boolean evaluation', 'short-circuit evaluation', 'condition ordering', 'truthy/falsy values'],
    variations: ['Ternary operator: condition ? value1 : value2', 'Switch statement for multiple discrete values', 'Guard clauses for early returns'],
    pitfalls: ['Using = (assignment) instead of == or === (comparison)', 'Falling through conditions in switch without break', 'Deeply nested if/else reducing readability'],
  },
  {
    id: 'for-loop',
    category: 'Control Flow',
    subcategory: 'Loops',
    name: 'For Loop',
    description: 'Iterate a specific number of times with full control over counter',
    language: 'all',
    difficulty: 'beginner',
    template: `// FOR LOOP - Repeat code a specific number of times
// Syntax: for (initialization; condition; update) { ... }

// Classic for loop - iterate 5 times
for (let i = 0; i < 5; i++) {
    // i starts at 0, runs while i < 5, increments i after each iteration
    // First iteration: i = 0
    // Second iteration: i = 1
    // ...continues until i = 5 (condition fails, loop exits)
    console.log("Iteration:", i);
}

// KEY CONCEPTS:
// 1. Initialization (let i = 0) - runs ONCE before the loop starts
// 2. Condition (i < 5) - checked BEFORE each iteration
// 3. Update (i++) - runs AFTER each iteration
// 4. Loop variable 'i' is accessible inside the loop

// Common patterns:
// Iterate array forwards
const fruits = ['apple', 'banana', 'orange'];
for (let i = 0; i < fruits.length; i++) {
    console.log(fruits[i]);
}

// Iterate array backwards
for (let i = fruits.length - 1; i >= 0; i--) {
    console.log(fruits[i]);
}`,
    explanation: 'For loops give you explicit control over iteration. They are ideal when you know exactly how many times to repeat or need access to the index.',
    concepts: ['loop counter', 'initialization', 'condition check', 'update expression', 'iteration'],
    variations: ['for...of loop for iterating values', 'for...in loop for iterating keys', 'Nested loops for multi-dimensional iteration'],
    pitfalls: ['Off-by-one errors (i < vs i <=)', 'Infinite loops if condition never becomes false', 'Modifying array while iterating'],
  },
  {
    id: 'while-loop',
    category: 'Control Flow',
    subcategory: 'Loops',
    name: 'While Loop',
    description: 'Repeat code while a condition remains true',
    language: 'all',
    difficulty: 'beginner',
    template: `// WHILE LOOP - Repeat as long as a condition is true
// Use when you don't know how many iterations you need

// Example: Keep asking for input until valid
let userInput = '';
let attempts = 0;
const maxAttempts = 3;

while (userInput !== 'yes' && attempts < maxAttempts) {
    // This block repeats until user enters 'yes' or attempts run out
    console.log("Have you finished? (yes/no)");
    // In real code, this would be input from user
    userInput = getUserInput(); // placeholder function
    attempts++;
}

if (userInput === 'yes') {
    console.log("Great, moving on!");
} else {
    console.log("Too many attempts, giving up.");
}

// KEY CONCEPTS:
// 1. Condition is checked BEFORE each iteration
// 2. If condition is initially false, loop never runs
// 3. You must update something inside the loop to eventually exit
// 4. while(true) creates infinite loop - use with break statement

// DO-WHILE variant: executes at least once
let password;
do {
    password = prompt("Enter password:");
} while (password !== "secret");`,
    explanation: 'While loops are for when you don\'t know the exact iteration count upfront. The loop continues as long as the condition evaluates to true.',
    concepts: ['pre-test loop', 'loop continuation condition', 'infinite loop prevention', 'do-while variant'],
    variations: ['do-while: executes body at least once', 'while(true) with break for event loops', 'Combined conditions with && and ||'],
    pitfalls: ['Forgetting to update loop variable causing infinite loops', 'Using assignment (=) instead of comparison (==) in condition', 'Off-by-one with do-while vs while'],
  },
  {
    id: 'for-each',
    category: 'Control Flow',
    subcategory: 'Loops',
    name: 'For-Each / Map / Filter',
    description: 'Modern array iteration methods',
    language: 'all',
    difficulty: 'beginner',
    template: `// MODERN ARRAY ITERATION
// Instead of index-based for loops, use functional methods

const numbers = [1, 2, 3, 4, 5];

// forEach - do something with each element (no return value)
numbers.forEach((num, index) => {
    console.log(\`Index \${index}: \${num}\`);
});

// map - transform each element, returns NEW array
const doubled = numbers.map(num => num * 2);
// doubled = [2, 4, 6, 8, 10]

// filter - keep elements that pass a test, returns NEW array
const evens = numbers.filter(num => num % 2 === 0);
// evens = [2, 4]

// reduce - combine all elements into single value
const sum = numbers.reduce((accumulator, current) => accumulator + current, 0);
// sum = 15

// KEY CONCEPTS:
// 1. These are DECLARATIVE - you say WHAT not HOW
// 2. They don't modify the original array (immutable)
// 3. Can be chained for powerful transformations
// 4. Arrow functions (=>) make callbacks concise

// Chaining example
const result = numbers
    .filter(n => n > 2)      // [3, 4, 5]
    .map(n => n * 10)        // [30, 40, 50]
    .reduce((sum, n) => sum + n, 0);  // 120`,
    explanation: 'Modern array methods are more readable and less error-prone than index-based loops. They express your intent clearly and chain together elegantly.',
    concepts: ['declarative programming', 'immutability', 'higher-order functions', 'method chaining', 'arrow functions'],
    variations: ['find: returns first matching element', 'some/every: check if any/all match', 'flatMap: map + flatten in one step'],
    pitfalls: ['Using forEach when you need map (forEach returns undefined)', 'Forgetting to return in map callback', 'Chaining too many operations hurting readability'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // FUNCTIONS
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'function-basics',
    category: 'Functions',
    subcategory: 'Fundamentals',
    name: 'Function Declaration',
    description: 'Define reusable blocks of code with parameters and return values',
    language: 'all',
    difficulty: 'beginner',
    template: `// FUNCTIONS - Reusable blocks of code
// Syntax: function name(parameters) { ... return value; }

// Function Declaration
function greet(name) {
    // 'name' is a parameter - a placeholder for the value passed in
    return \`Hello, \${name}!\`;  // Return sends value back to caller
}

// Function Call (Invocation)
const message = greet("Alice");  // 'Alice' is the argument
// message = "Hello, Alice!"

// Multiple Parameters
function calculateArea(width, height) {
    // Always validate inputs!
    if (width <= 0 || height <= 0) {
        return null;  // Early return for invalid input
    }
    return width * height;
}

// Arrow Function (modern syntax)
const multiply = (a, b) => a * b;  // Implicit return for single expressions

// Default Parameters
function createUser(name, role = "viewer") {
    // If role isn't provided, it defaults to "viewer"
    return { name, role, createdAt: new Date() };
}

// KEY CONCEPTS:
// 1. Functions are first-class values in JavaScript
// 2. Parameters are local variables inside the function
// 3. Return exits the function immediately
// 4. Arrow functions have lexical 'this' binding`,
    explanation: 'Functions encapsulate reusable logic. They take inputs (parameters), process them, and return outputs. Good function design follows single responsibility.',
    concepts: ['parameters vs arguments', 'return values', 'scope', 'hoisting', 'arrow functions', 'default parameters'],
    variations: ['Rest parameters: ...args for variable arguments', 'Destructuring parameters: ({name, age})', 'Higher-order functions: functions that take/return functions'],
    pitfalls: ['Not returning a value when expected', 'Mutating parameters that should be immutable', 'Arrow functions losing context when used as methods'],
  },
  {
    id: 'async-functions',
    category: 'Functions',
    subcategory: 'Async',
    name: 'Async/Await Functions',
    description: 'Handle asynchronous operations cleanly',
    language: 'typescript',
    difficulty: 'intermediate',
    template: `// ASYNC/AWAIT - Clean asynchronous code
// Async functions always return a Promise

// Basic async function
async function fetchUser(id: string): Promise<User | null> {
    try {
        // 'await' pauses execution until the Promise resolves
        const response = await fetch(\`/api/users/\${id}\`);

        // Check for HTTP errors
        if (!response.ok) {
            throw new Error(\`HTTP \${response.status}: \${response.statusText}\`);
        }

        const user: User = await response.json();
        return user;
    } catch (error) {
        // Handle network errors, JSON parse errors, etc.
        console.error('Failed to fetch user:', error);
        return null;
    }
}

// Parallel execution with Promise.all
async function fetchDashboard(userId: string): Promise<Dashboard> {
    // Start ALL requests at once, wait for all to complete
    const [user, posts, notifications] = await Promise.all([
        fetchUser(userId),
        fetchUserPosts(userId),
        fetchNotifications(userId),
    ]);

    return { user, posts, notifications };
}

// Error handling patterns
async function resilientFetch(url: string, retries = 3): Promise<Response> {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const response = await fetch(url);
            if (!response.ok) throw new Error(\`HTTP \${response.status}\`);
            return response;
        } catch (error) {
            if (attempt === retries) throw error;
            // Exponential backoff: wait longer between retries
            await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
        }
    }
    throw new Error('Unreachable');
}

// KEY CONCEPTS:
// 1. async functions always return Promise
// 2. await only works inside async functions
// 3. Promise.all runs operations in parallel
// 4. Error handling with try/catch mirrors sync code`,
    explanation: 'Async/await makes asynchronous code readable by allowing you to write it in a synchronous style. The engine pauses the function at each await until the Promise resolves.',
    concepts: ['Promises', 'async/await', 'error handling', 'parallel execution', 'exponential backoff'],
    variations: ['Promise.allSettled: wait for all regardless of failure', 'Promise.race: first to resolve wins', 'for await...of: iterate async generators'],
    pitfalls: ['Forgetting to await - returns Promise object instead of value', 'Sequential awaits when operations could be parallel', 'Not handling errors properly with try/catch'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // DATA STRUCTURES
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'objects-classes',
    category: 'Data Structures',
    subcategory: 'Objects',
    name: 'Objects & Classes',
    description: 'Model real-world entities with properties and methods',
    language: 'typescript',
    difficulty: 'intermediate',
    template: `// OBJECTS & CLASSES - Modeling real-world entities

// Object Literal (simple cases)
const user = {
    name: "Alice",
    age: 30,
    email: "alice@example.com",
    // Method: function inside an object
    greet() {
        return \`Hi, I'm \${this.name}\`;
    },
};

// Class (complex cases, inheritance, encapsulation)
class User {
    // Private fields (encapsulation)
    #password: string;

    // Public properties
    name: string;
    email: string;
    private _age: number;  // Convention for "private"

    constructor(name: string, email: string, password: string) {
        this.name = name;
        this.email = email;
        this.#password = this.hashPassword(password);
        this._age = 0;
    }

    // Getter (computed property)
    get age(): number {
        return this._age;
    }

    // Setter (with validation)
    set age(value: number) {
        if (value < 0 || value > 150) {
            throw new Error("Invalid age");
        }
        this._age = value;
    }

    // Method
    private hashPassword(password: string): string {
        // In real code, use bcrypt or similar
        return password.split('').reverse().join('');
    }

    // Static method (called on class, not instance)
    static fromJSON(json: string): User {
        const data = JSON.parse(json);
        return new User(data.name, data.email, data.password);
    }

    // Public method
    validatePassword(password: string): boolean {
        return this.#password === this.hashPassword(password);
    }
}

// Inheritance
class AdminUser extends User {
    permissions: string[];

    constructor(name: string, email: string, password: string, permissions: string[]) {
        super(name, email, password);  // Call parent constructor
        this.permissions = permissions;
    }

    hasPermission(perm: string): boolean {
        return this.permissions.includes(perm);
    }
}`,
    explanation: 'Classes are blueprints for creating objects. They encapsulate data (properties) and behavior (methods), support inheritance, and enable code reuse through OOP patterns.',
    concepts: ['encapsulation', 'inheritance', 'constructors', 'access modifiers', 'getters/setters', 'static members'],
    variations: ['Interfaces for type contracts', 'Abstract classes for partial implementation', 'Composition over inheritance patterns'],
    pitfalls: ['Arrow functions in classes lose proper this binding', 'Forgetting to call super() in constructors', 'Overusing inheritance vs composition'],
  },
  {
    id: 'maps-sets',
    category: 'Data Structures',
    subcategory: 'Collections',
    name: 'Maps & Sets',
    description: 'Efficient data structures for unique values and key-value pairs',
    language: 'typescript',
    difficulty: 'intermediate',
    template: `// MAPS & SETS - Efficient collections

// SET - Collection of unique values
const uniqueNumbers = new Set<number>();
uniqueNumbers.add(1);
uniqueNumbers.add(2);
uniqueNumbers.add(1);  // Ignored - already exists
console.log(uniqueNumbers.size);  // 2

// Check if value exists (O(1) lookup - very fast!)
if (uniqueNumbers.has(1)) {
    console.log("1 is in the set");
}

// Remove duplicates from array
const duplicates = [1, 2, 2, 3, 3, 3];
const unique = [...new Set(duplicates)];  // [1, 2, 3]

// MAP - Key-value pairs (like object, but keys can be ANY type)
const userCache = new Map<string, User>();

// Set with any key type
const functionCache = new Map<Function, string>();
const elementCache = new Map<HTMLElement, { width: number; height: number }>();

// Common operations
userCache.set("user:1", user);           // Add/update
const cachedUser = userCache.get("user:1");  // Get (returns undefined if not found)
userCache.delete("user:1");              // Remove
console.log(userCache.size);             // Number of entries

// Iterate
for (const [key, value] of userCache) {
    console.log(key, value);
}

// Use cases:
// 1. Set: tracking visited nodes in graphs, unique items
// 2. Map: caching expensive computations, memoization
// 3. Map: counting occurrences (word frequency)
// 4. Set: set operations (union, intersection, difference)

// Performance comparison:
// Array.includes: O(n) - slow for large collections
// Set.has: O(1) - constant time, very fast
// Object keys: O(n) for iteration, no proper size tracking
// Map: O(1) for get/set, proper size, any key type`,
    explanation: 'Maps and Sets are specialized collections. Sets guarantee uniqueness with O(1) lookups. Maps provide key-value storage with any key type (unlike objects which stringify keys).',
    concepts: ['hash tables', 'O(1) lookups', 'uniqueness guarantees', 'any key types', 'iterable collections'],
    variations: ['WeakMap: keys are weakly held (garbage collection friendly)', 'WeakSet: weakly held values', 'TypedMap for stricter typing'],
    pitfalls: ['Using Map when Set would suffice (storing only keys)', 'Confusing Map.set() (returns this) with Set.add() (returns set)', 'Not handling undefined in Map.get()'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // ERROR HANDLING
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'error-handling',
    category: 'Error Handling',
    subcategory: 'Fundamentals',
    name: 'Try/Catch & Custom Errors',
    description: 'Handle errors gracefully with structured error handling',
    language: 'typescript',
    difficulty: 'intermediate',
    template: `// ERROR HANDLING - Graceful failure management

// Basic try/catch
try {
    const data = JSON.parse(invalidJson);
} catch (error) {
    console.error("Failed to parse JSON:", error.message);
}

// Custom Error Classes (better debugging)
class AppError extends Error {
    public readonly code: string;
    public readonly statusCode: number;
    public readonly isOperational: boolean;

    constructor(message: string, code: string, statusCode = 500, isOperational = true) {
        super(message);
        this.name = 'AppError';
        this.code = code;
        this.statusCode = statusCode;
        this.isOperational = isOperational;
        Error.captureStackTrace(this, this.constructor);
    }
}

class NotFoundError extends AppError {
    constructor(resource: string, id: string | number) {
        super(\`\${resource} with id \${id} not found\`, 'NOT_FOUND', 404);
        this.name = 'NotFoundError';
    }
}

class ValidationError extends AppError {
    public readonly fields: Record<string, string>;

    constructor(fields: Record<string, string>) {
        super('Validation failed', 'VALIDATION_ERROR', 400);
        this.name = 'ValidationError';
        this.fields = fields;
    }
}

// Using custom errors
async function getUser(id: string): Promise<User> {
    const user = await db.users.findById(id);
    if (!user) {
        throw new NotFoundError('User', id);  // Clear, specific error
    }
    return user;
}

// Error handling with custom errors
try {
    const user = await getUser('123');
} catch (error) {
    if (error instanceof NotFoundError) {
        return res.status(404).json({ error: error.message });
    }
    if (error instanceof ValidationError) {
        return res.status(400).json({ errors: error.fields });
    }
    // Unknown error - don't expose internals
    console.error('Unexpected error:', error);
    return res.status(500).json({ error: 'Internal server error' });
}

// KEY CONCEPTS:
// 1. Custom errors carry structured data (code, status, etc.)
// 2. instanceof checks for error type matching
// 3. Operational vs programmer errors (isOperational flag)
// 4. Never expose internal errors to users`,
    explanation: 'Proper error handling means catching failures gracefully and providing useful feedback. Custom error classes make errors structured and easier to handle.',
    concepts: ['error types', 'stack traces', 'error propagation', 'graceful degradation', 'error boundaries'],
    variations: ['Result types (Rust-style) for explicit error handling', 'Error boundaries in React', 'Global error handlers'],
    pitfalls: ['Catching errors without handling them (empty catch)', 'Exposing internal details to users', 'Not distinguishing operational vs programmer errors'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // NETWORKING & IO
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'http-client',
    category: 'Networking',
    subcategory: 'HTTP',
    name: 'HTTP Client Pattern',
    description: 'Robust HTTP client with retries, timeouts, and error handling',
    language: 'typescript',
    difficulty: 'intermediate',
    template: `// HTTP CLIENT - Production-ready fetch wrapper

interface RequestOptions extends RequestInit {
    timeout?: number;
    retries?: number;
    baseURL?: string;
}

class HttpClient {
    private baseURL: string;
    private defaultTimeout = 10000;  // 10 seconds

    constructor(baseURL: string) {
        this.baseURL = baseURL;
    }

    async request<T>(
        path: string,
        options: RequestOptions = {}
    ): Promise<{ data: T; status: number }> {
        const { timeout = this.defaultTimeout, retries = 3, ...fetchOptions } = options;
        const url = this.baseURL + path;

        for (let attempt = 1; attempt <= retries; attempt++) {
            try {
                // Create abort controller for timeout
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), timeout);

                const response = await fetch(url, {
                    ...fetchOptions,
                    signal: controller.signal,
                });

                clearTimeout(timeoutId);

                if (!response.ok) {
                    const error = await response.json().catch(() => ({}));
                    throw new HttpError(response.status, response.statusText, error);
                }

                const data = await response.json() as T;
                return { data, status: response.status };

            } catch (error) {
                if (error instanceof HttpError && error.status < 500) {
                    throw error;  // Client errors (4xx) shouldn't retry
                }
                if (attempt === retries) throw error;

                // Exponential backoff with jitter
                const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
                const jitter = Math.random() * 1000;
                await new Promise(r => setTimeout(r, delay + jitter));
            }
        }

        throw new Error('Unreachable');
    }

    async get<T>(path: string, options?: RequestOptions) {
        return this.request<T>(path, { ...options, method: 'GET' });
    }

    async post<T>(path: string, body: unknown, options?: RequestOptions) {
        return this.request<T>(path, {
            ...options,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...options?.headers },
            body: JSON.stringify(body),
        });
    }
}

class HttpError extends Error {
    constructor(
        public status: number,
        public statusText: string,
        public body: unknown
    ) {
        super(\`HTTP \${status}: \${statusText}\`);
        this.name = 'HttpError';
    }
}

// Usage
const api = new HttpClient('https://api.example.com');
const { data: user } = await api.get<User>('/users/1');
const { data: created } = await api.post<User>('/users', { name: 'Bob' });`,
    explanation: 'A production HTTP client handles timeouts, retries with backoff, proper error types, and type safety. This pattern is reusable across your application.',
    concepts: ['timeout handling', 'retry logic', 'exponential backoff', 'type safety', 'error classification'],
    variations: ['Request/response interceptors', 'Authentication header injection', 'Response caching layer'],
    pitfalls: ['Not using AbortController for timeouts', 'Retrying client errors (4xx) that will always fail', 'Not setting Content-Type headers for POST requests'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // CONCURRENCY (Go-specific)
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'go-goroutines',
    category: 'Concurrency',
    subcategory: 'Goroutines',
    name: 'Goroutines & Channels',
    description: 'Go-style concurrency with goroutines and channels',
    language: 'go',
    difficulty: 'intermediate',
    template: `package main

import (
    "fmt"
    "sync"
    "time"
)

// GOROUTINES & CHANNELS - Go's concurrency primitives

// Goroutine: lightweight thread managed by Go runtime
func worker(id int, jobs <-chan int, results chan<- int) {
    for job := range jobs {
        fmt.Printf("worker %d processing job %d\\n", id, job)
        time.Sleep(time.Second) // Simulate work
        results <- job * 2
    }
}

func main() {
    const numWorkers = 3
    const numJobs = 10

    // Buffered channel: can hold values without receiver ready
    jobs := make(chan int, numJobs)
    results := make(chan int, numJobs)

    // Start worker goroutines
    var wg sync.WaitGroup
    for w := 1; w <= numWorkers; w++ {
        wg.Add(1)
        go func() {
            defer wg.Done()
            worker(w, jobs, results)
        }()
    }

    // Send jobs
    for j := 1; j <= numJobs; j++ {
        jobs <- j
    }
    close(jobs) // Signal no more jobs

    // Collect results
    go func() {
        wg.Wait()
        close(results)
    }()

    for result := range results {
        fmt.Println("Result:", result)
    }

    // SELECT statement for multiple channel operations
    ch1 := make(chan string)
    ch2 := make(chan string)

    go func() { ch1 <- "from ch1" }()
    go func() { ch2 <- "from ch2" }()

    select {
    case msg1 := <-ch1:
        fmt.Println(msg1)
    case msg2 := <-ch2:
        fmt.Println(msg2)
    case <-time.After(time.Second):
        fmt.Println("timeout")
    }
}

// KEY CONCEPTS:
// 1. Goroutines are lightweight (~2KB stack vs 1MB for OS threads)
// 2. Channels are typed conduits for communication
// 3. "Don't communicate by sharing memory; share memory by communicating"
// 4. select statement multiplexes channel operations`,
    explanation: 'Goroutines and channels are Go\'s solution to concurrency. They provide a safer, more ergonomic way to handle concurrent operations than traditional threading.',
    concepts: ['goroutines', 'channels', 'select statement', 'sync.WaitGroup', 'channel closing', 'deadlock prevention'],
    variations: ['errgroup for concurrent error handling', 'context for cancellation', 'worker pool patterns'],
    pitfalls: ['Goroutine leaks (goroutine that never exits)', 'Race conditions on shared state', 'Deadlocks from circular channel waits'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // TESTING
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'unit-testing',
    category: 'Testing',
    subcategory: 'Unit Tests',
    name: 'Unit Testing Patterns',
    description: 'Write effective unit tests with proper structure',
    language: 'typescript',
    difficulty: 'beginner',
    template: `// UNIT TESTING - Testing functions in isolation

import { describe, it, expect, vi } from 'vitest';

// Function to test
function calculateDiscount(price: number, discountPercent: number): number {
    if (price < 0 || discountPercent < 0 || discountPercent > 100) {
        throw new Error('Invalid input');
    }
    return price * (1 - discountPercent / 100);
}

// Test suite (group of related tests)
describe('calculateDiscount', () => {
    // Happy path tests
    it('should calculate 10% discount correctly', () => {
        // Arrange - set up test data
        const price = 100;
        const discount = 10;

        // Act - call the function
        const result = calculateDiscount(price, discount);

        // Assert - verify the result
        expect(result).toBe(90);
    });

    it('should handle 0% discount', () => {
        expect(calculateDiscount(100, 0)).toBe(100);
    });

    it('should handle 100% discount', () => {
        expect(calculateDiscount(100, 100)).toBe(0);
    });

    // Edge cases
    it('should handle decimal prices', () => {
        expect(calculateDiscount(99.99, 10)).toBeCloseTo(89.99, 2);
    });

    // Error cases
    it('should throw for negative price', () => {
        expect(() => calculateDiscount(-100, 10)).toThrow('Invalid input');
    });

    it('should throw for discount over 100%', () => {
        expect(() => calculateDiscount(100, 150)).toThrow('Invalid input');
    });
});

// Testing async functions
describe('fetchUser', () => {
    it('should return user data', async () => {
        // Arrange - mock the fetch
        const mockUser = { id: '1', name: 'Alice' };
        global.fetch = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve(mockUser),
        });

        // Act
        const user = await fetchUser('1');

        // Assert
        expect(user).toEqual(mockUser);
        expect(fetch).toHaveBeenCalledWith('/api/users/1');
    });
});

// KEY CONCEPTS:
// 1. AAA pattern: Arrange, Act, Assert
// 2. Test both happy path and edge cases
// 3. Mock external dependencies (APIs, DBs)
// 4. Each test should be independent`,
    explanation: 'Unit tests verify individual pieces of code work correctly in isolation. Good tests cover happy paths, edge cases, and error conditions.',
    concepts: ['AAA pattern', 'test isolation', 'mocking', 'assertions', 'edge cases', 'test coverage'],
    variations: ['Integration tests: test multiple units together', 'E2E tests: test complete user flows', 'Property-based tests: generate random inputs'],
    pitfalls: ['Testing implementation details instead of behavior', 'Not mocking external dependencies', 'Tests that depend on execution order'],
  },

  // ═══════════════════════════════════════════════════════════════════════════════
  // SECURITY
  // ═══════════════════════════════════════════════════════════════════════════════
  {
    id: 'input-validation',
    category: 'Security',
    subcategory: 'Input',
    name: 'Input Validation',
    description: 'Validate and sanitize user input to prevent attacks',
    language: 'typescript',
    difficulty: 'intermediate',
    template: `// INPUT VALIDATION - Never trust user input

import { z } from 'zod';  // Schema validation library

// 1. Define validation schema
const CreateUserSchema = z.object({
    username: z.string()
        .min(3, 'Username must be at least 3 characters')
        .max(20, 'Username must be at most 20 characters')
        .regex(/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, underscore'),
    email: z.string()
        .email('Invalid email format'),
    password: z.string()
        .min(8, 'Password must be at least 8 characters')
        .regex(/[A-Z]/, 'Password must contain uppercase letter')
        .regex(/[0-9]/, 'Password must contain a number')
        .regex(/[^A-Za-z0-9]/, 'Password must contain special character'),
    age: z.number()
        .int()
        .min(13, 'Must be at least 13 years old')
        .max(120, 'Invalid age')
        .optional(),
});

// 2. Use schema to validate input
function createUser(input: unknown) {
    // zod parses and validates, returning typed result or detailed errors
    const result = CreateUserSchema.safeParse(input);

    if (!result.success) {
        // result.error.issues contains detailed validation errors
        const errors = result.error.issues.map(issue => ({
            field: issue.path.join('.'),
            message: issue.message,
        }));
        throw new ValidationError(errors);
    }

    // result.data is now fully typed and validated
    const { username, email, password, age } = result.data;

    // Additional sanitization if needed
    const sanitizedUsername = username.toLowerCase().trim();

    // NEVER store passwords in plain text!
    const hashedPassword = await hashPassword(password);

    return {
        username: sanitizedUsername,
        email,
        password: hashedPassword,
        age,
    };
}

// 3. HTML sanitization (prevent XSS)
import DOMPurify from 'dompurify';

function renderUserComment(comment: string): string {
    // Sanitize HTML to prevent XSS attacks
    const clean = DOMPurify.sanitize(comment, {
        ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'p', 'br'],
        ALLOWED_ATTR: [],
    });
    return clean;
}

// KEY CONCEPTS:
// 1. Never trust client-side validation alone
// 2. Use schema validation for structured data
// 3. Sanitize HTML output to prevent XSS
// 4. Hash passwords with bcrypt/argon2, never plain text
// 5. Validate type, format, length, and business rules`,
    explanation: 'Input validation is your first line of defense against attacks. Validate everything from users, treat all external data as untrusted, and sanitize output.',
    concepts: ['schema validation', 'sanitization', 'type coercion', 'XSS prevention', 'SQL injection prevention'],
    variations: ['Joi for validation', 'class-validator for decorators', 'express-validator for middleware'],
    pitfalls: ['Relying only on client-side validation', 'Sanitizing on input but not output', 'Using weak hashing for passwords (MD5, SHA1)'],
  },
];

// ═══════════════════════════════════════════════════════════════════════════════
// Helper Functions
// ═══════════════════════════════════════════════════════════════════════════════

export const CATEGORIES = [...new Set(SCAFFOLDING_LIBRARY.map(s => s.category))];

export function getScaffoldsByCategory(category: string): ScaffoldingItem[] {
  return SCAFFOLDING_LIBRARY.filter(s => s.category === category);
}

export function getScaffoldsByLanguage(language: string): ScaffoldingItem[] {
  return SCAFFOLDING_LIBRARY.filter(s => s.language === 'all' || s.language === language);
}

export function searchScaffolds(query: string): ScaffoldingItem[] {
  const lower = query.toLowerCase();
  return SCAFFOLDING_LIBRARY.filter(s =>
    s.name.toLowerCase().includes(lower) ||
    s.description.toLowerCase().includes(lower) ||
    s.concepts.some(c => c.toLowerCase().includes(lower))
  );
}
