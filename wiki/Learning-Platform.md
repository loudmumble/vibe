# Learning Platform

Complete guide to Vibe's integrated learning system with programming tutorials, CTF challenges, and gamification.

---

## Overview

Vibe includes a comprehensive learning platform with:

- **155+ lessons** across 10 programming languages
- **CTF challenge system** with 14+ challenges
- **Gamification** with XP, achievements, skill trees, and quests
- **AI Tutor** for personalized assistance

---

## Tutor System

Access via `🎓 Tutor` tab or the Skills panel.

### Features

| Feature | Description |
|---------|-------------|
| Monaco Editor | Full code editor for challenge code |
| Test Execution | Sandboxed code execution with test comparison |
| AI Assistance | Socratic hints, error diagnosis, concept explanations |
| Progress Tracking | Track time, attempts, hints per lesson |

### Sandbox Execution

Code runs in isolated environment:

| Language | Execution |
|----------|-----------|
| Python | `python3` |
| JavaScript | `node` |
| Go | `go run` |
| TypeScript | `npx tsx` |
| Rust | `cargo run` (via rustc) |
| C/C++ | `gcc`/`g++` then execute |
| Bash | `bash` |
| SQL | SQLite |

### Test-Based Grading

1. Code submitted to sandbox
2. Tests run against submission
3. Results compared to expected output
4. Pass/fail with detailed feedback

---

## Programming Tracks

### Available Languages

| Language | Icon | Lessons | Focus |
|----------|------|---------|-------|
| Python | 🐍 | 20 | Exploit dev, scripting, automation |
| JavaScript | 🟨 | 20 | Web, Node.js, security |
| Go | 🔵 | 18 | Systems, APIs, security |
| TypeScript | 🔷 | 18 | Type-safe web, tooling |
| Rust | 🦀 | 18 | Systems, memory safety |
| C | ⚙️ | 17 | Binary, exploits, systems |
| C++ | 🔧 | 17 | OOP, systems, exploit dev |
| SQL | 🗃️ | 16 | Databases, injection testing |
| Bash | 💻 | 16 | Automation, scripting |
| Assembly | 📊 | 16 | Reverse engineering, exploits |

### Track Structure

Each language follows:

```
Track
├── Module 1: Fundamentals
│   ├── Lesson 1 (variables, basic syntax)
│   ├── Lesson 2 (control flow)
│   └── Lesson 3 (functions)
├── Module 2: Intermediate
│   ├── Lesson 1 (data structures)
│   ├── Lesson 2 (file I/O)
│   └── Lesson 3 (error handling)
└── Module 3: Advanced
    ├── Lesson 1 (security patterns)
    ├── Lesson 2 (exploit techniques)
    └── Lesson 3 (real-world projects)
```

### Lesson Format

Each lesson includes:

1. **Theory** — Concept explanation with code examples
2. **Code Example** — Working code demonstrating the concept
3. **Quiz** — Multiple choice question (optional)
4. **Challenge** — Code exercise with test cases
5. **Bonus Challenge** (optional) — Harder variant with 2x XP

### Difficulty Levels

| Level | XP Multiplier | Description |
|-------|---------------|-------------|
| Easy | 1x | Basic concepts, guided |
| Medium | 1.5x | Intermediate, moderate guidance |
| Hard | 2x | Advanced, minimal guidance |

---

## CTF Challenges

Access via `🏆 Challenges` in the Skills panel.

### Available Challenges

#### PWN Challenges

| Challenge | Difficulty | Skills |
|-----------|------------|--------|
| Baby PWN | Easy | Buffer overflow basics |
| Format Leak | Medium | Format string reading |
| Use After Free | Hard | Heap exploitation |
| ROP Chain | Hard | Return-oriented programming |
| Format String | Hard | Format string write |

#### Crypto Challenges

| Challenge | Difficulty | Skills |
|-----------|------------|--------|
| Caesar Cipher | Easy | Basic substitution |
| XOR Basics | Easy | XOR encryption |
| Textbook RSA | Medium | RSA mathematics |

#### Web Challenges

| Challenge | Difficulty | Skills |
|-----------|------------|--------|
| SQLi Login | Medium | SQL injection bypass |

#### Reverse Engineering

| Challenge | Difficulty | Skills |
|-----------|------------|--------|
| Reverse XOR | Easy | XOR decoding |
| Anti-Debug Binary | Medium | Anti-debug bypass |

#### Forensics

| Challenge | Difficulty | Skills |
|-----------|------------|--------|
| LSB Steganography | Medium | Image steganography |
| PCAP Traffic | Medium | Network analysis |
| Access Log Hunter | Medium | Log analysis |
| Volatile Memory | Hard | Memory forensics |

### Challenge Structure

Each challenge includes:

1. **Description** — Challenge scenario and objectives
2. **Backstory** — Context for the challenge
3. **Hints** (3 levels) — Progressive assistance
4. **Source Files** — Binary, source code, or data files
5. **Solve Template** — Skeleton exploit script
6. **Notes** — Detailed explanation after completion

---

## Gamification

### XP System

Experience Points (XP) earned through:

| Activity | XP |
|----------|-----|
| Complete Lesson | 50-150 |
| Complete Challenge | 100-300 |
| Daily Quest | 50-100 |
| Weekly Quest | 200-500 |
| Achievement | 25-500 |

### Levels

| Level | XP Required | Title |
|-------|-------------|-------|
| 1 | 0 | Novice |
| 5 | 500 | Apprentice |
| 10 | 1500 | Journeyman |
| 15 | 3000 | Adept |
| 20 | 5000 | Expert |
| 25 | 8000 | Master |
| 30 | 12000 | Grandmaster |
| 40 | 20000 | Legend |

### Gems

Premium currency earned through:
- Level ups (5 gems per level)
- Complex milestones
- Special achievements

**Usage:**
- Unlock bonus content
- Skip prerequisite lessons
- Exclusive cosmetic items

### Achievements

#### Learning Achievements

| Achievement | Requirement | XP |
|-------------|-------------|-----|
| First Steps | Complete first lesson | 25 |
| Language Explorer | Complete lessons in 3 languages | 100 |
| Polyglot | Complete lessons in all 10 languages | 500 |
| Perfectionist | Score 100% on 10 quizzes | 150 |

#### Challenge Achievements

| Achievement | Requirement | XP |
|-------------|-------------|-----|
| Challenge Accepted | Complete first CTF challenge | 50 |
| PWN Master | Complete all PWN challenges | 200 |
| Crypto Breaker | Complete all crypto challenges | 150 |
| Web Warrior | Complete all web challenges | 150 |

#### Tutor Achievements

| Achievement | Requirement | XP |
|-------------|-------------|-----|
| Help Seeker | Ask tutor for help 10 times | 25 |
| Bug Hunter | Fix 20 bugs with tutor help | 100 |
| Code Scholar | Complete 50 hints | 75 |

#### General Achievements

| Achievement | Requirement | XP |
|-------------|-------------|-----|
| Night Owl | Use Vibe after midnight | 25 |
| Early Bird | Use Vibe before 6am | 25 |
| Streak Master | 7-day usage streak | 100 |
| Code Monkey | Write 10,000 lines | 150 |

### Skill Tree

Visual representation of skill progression:

```
                    ┌─────────────┐
                    │   PWN      │
                    ├─────────────┤
              ┌─────┤ Buffer OVF ├─────┐
              │     └─────────────┘     │
        ┌─────┴───┐                 ┌───┴─────┐
        │ Format  │                 │   ROP   │
        │ String  │                 │  Chains │
        └────┬────┘                 └────┬────┘
             │                          │
             └──────────┬───────────────┘
                        │
                   ┌────┴────┐
                   │   UAF   │
                   └─────────┘
```

Nodes unlock sequentially with prerequisite chains.

### Quests

#### Daily Quests

Refresh every 24 hours:

| Quest | Requirement | XP | Gems |
|-------|-------------|-----|------|
| First Blood | Complete 1 lesson | 50 | 1 |
| Bug Squasher | Fix 3 bugs with AI help | 75 | 2 |
| Code Warrior | Write 100 lines of code | 50 | 1 |

#### Weekly Quests

Refresh every 7 days:

| Quest | Requirement | XP | Gems |
|-------|-------------|-----|------|
| Language Deep Dive | Complete 5 lessons in one language | 200 | 5 |
| Challenge Master | Complete 3 CTF challenges | 300 | 8 |
| Perfect Week | Score 100% on 10 quizzes | 250 | 5 |

---

## Progress Tracking

### Lesson History

Each lesson tracks:
- Time spent
- Number of attempts
- Hints used
- Final score
- Completion status

### Session Stats

View in Skills panel:
- Total XP earned
- Current level
- Completion percentages per language
- Achievement progress
- Active quests

### Export Progress

Progress is stored in:
- `~/.vibe_stats.json` (gamification)
- Local storage (browser)
- Session database (agent history)

---

## Tips for Learning

### Effective Practice

1. **Start with Fundamentals** — Don't skip Module 1
2. **Complete Challenges** — Hands-on practice reinforces theory
3. **Use the Tutor** — Ask for hints before giving up
4. **Track Progress** — Review your skill tree regularly
5. **Daily Practice** — Consistent short sessions beat cramming

### Using the Tutor Effectively

**Good prompts:**
```
I'm getting this error when running my code. Can you help me
understand what's wrong?
```

```
Can you explain why my solution doesn't work for edge cases?
```

```
What's a better approach to solve this problem?
```

**Less effective:**
```
Give me the answer
```

---

## See Also

- [Agent System](Agent-System.md) — Tutor Agent details
- [Prompt Engineering](Prompt-Engineering.md) — Writing effective prompts
- [Getting Started](Getting-Started.md) — Initial setup

---

*Last updated: December 2026*
