# {Workspace name} - the pipeline

The flow in one line: {plan it, make it, check it, ship it, in your workspace's words}.

| Stage | Job |
|---|---|
| `01_{name}` | {five words} |
| `02_{name}` | {five words} |
| `03_{name}` | {five words} |

Each stage's own `CONTEXT.md` holds its inputs, outputs and check.

Factory (stable, every run): `_shared/{voice.md, rules.md, ...}`
Product (new each run): each stage's `output/`

Status is whatever exists on disk, gated by its check: an automated stage is complete only when its `output/` holds a real artifact AND its `check.md` explicitly records `pass` for that exact output (an artifact alone does not complete the stage). A stage with a human check is complete only after the specified human approval is recorded for that exact output. Whenever a stage's output is regenerated or edited, remove or rewrite its prior `check.md` verdict (or recorded human approval) before reporting status — stale verdicts never carry over. A placeholder that only keeps an empty folder in git never counts.
