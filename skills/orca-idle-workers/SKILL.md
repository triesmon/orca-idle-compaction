---
name: orca-idle-workers
description: Launch local Claude orchestration workers in Orca using the installed Idle Compaction policy. Use alongside Orca's orchestration skill when the user asks to start Claude workers.
---

Use this skill's `scripts/worker-start.mjs` in place of `orca orchestration worker-start` for new local Claude workers. Pass the same worker-start options, including placement, model, effort and the task or spec. For example:

```sh
node "$HOME/.agents/skills/orca-idle-workers/scripts/worker-start.mjs" --environment local --worktree current --agent claude --spec-file /absolute/path/to/spec.md --json
```

Resolve scripts relative to this skill if it is installed somewhere else. The launcher reads the running plugin's Claude policy, adds `--keep-open` when required, and registers the new worker for managed release. An explicit `--keep-open` still means keep the worker available for the user. Use the normal Orca workflow for remote workers, existing terminals and other providers. Read the launch receipt and follow Orca's orchestration instructions. If the launcher reports an enrollment problem, use the existing worker receipt and avoid starting a duplicate.
