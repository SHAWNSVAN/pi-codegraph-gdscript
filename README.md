# pi-codegraph-gdscript

English | [简体中文](README.zh-CN.md)

A lean fork of CodeGraph support for Pi, targeting the codegraph-rust CLI with GDScript and Godot support. It gives the agent one query tool, `codegraph_explore`, which returns relevant symbols' verbatim line-numbered source and call paths in one call.

## Features

- **Single query tool.** `codegraph_explore` accepts a symbol name or natural-language question and returns verbatim, line-numbered source plus call paths.
- **Index-aware prompting.** Unindexed projects receive a one-line system-prompt hint that `codegraph_explore` requires an index, must not be called before `/codegraph-init` builds one, and should be used before grep/read once indexed. Indexed projects receive a compact system-prompt hint each turn that directs the agent to call `codegraph_explore` before grep/read. The hint is appended without replacing other extensions' prompt additions and survives compaction.
- **GDScript caveat only when relevant.** The extension checks the language list from `codegraph status -j`. Only GDScript indexes add the caveat that callers and blast radius are a lower bound because untyped receivers do not resolve, so shared symbols should be grep-verified. A status failure keeps the generic hint and is cached per index root until the index signature changes or init/sync invalidates it.
- **Bounded output.** Fenced source blocks are elided after 12 lines. Output from `codegraph_explore`, `/codegraph-audit`, `/codegraph-callers`, and `/codegraph-impact` is capped to 4,000 UTF-8 bytes including the truncation note, below context-mode's 4,096-byte result cut. When output is capped, an open code fence is closed and the agent is told to narrow the query or read the named files.
- **Slash commands.** Indexing, sync, status, lock recovery, Godot resource audit, callers, and impact are exposed as slash commands without adding another model-visible tool schema or consuming resident prompt space.
- **Automatic sync.** For an indexed project, the extension starts a background `codegraph sync -q` at session start and at most once every 30 seconds across turns. Its exit result is tracked per index root; while a sync is pending or failed, the indexed hint and `codegraph_explore` output drop the safe-to-edit claim and warn that source may lag disk.
- **Nearest index lookup.** The extension walks up from the current directory to the nearest ancestor containing `.codegraph/codegraph.db`. Unless `path` is passed, `codegraph_explore` and graph-query commands use that index root, so subdirectories work.

## Install

Install from npm:

```bash
pi install npm:@shawn-svan/pi-codegraph-gdscript
```

Or install from GitHub:

```bash
pi install git:github.com/SHAWNSVAN/pi-codegraph-gdscript
```

Use one source only.

## Requirements

- Pi coding agent (`@earendil-works/pi-coding-agent`).
- The `codegraph` CLI from codegraph-rust on `PATH`:

```bash
curl -fsSL https://raw.githubusercontent.com/sunerpy/codegraph-rust/main/scripts/install.sh | sh
```

- Indexes are manual and per project. For Godot, index at the project root (where `project.godot` lives) or the Godot resolver stays off:

```bash
cd <project-root> && codegraph init .
```

## Usage

Inside Pi, `/codegraph-init` initializes the current directory; pass a path to target another project:

```text
/codegraph-init
/codegraph-init path/to/project
```

Once the project is indexed, ask structural code questions in normal prompts. The agent calls `codegraph_explore` first:

```text
How does the project load save data?
```

`codegraph_explore` requires `query`, accepts an optional `path` to override the project root, and accepts an optional `maxFiles` limit clamped to 1–20 (default 6). On an unindexed project, the tool passes through CodeGraph's not-initialized guidance and never runs `codegraph init` itself; use `/codegraph-init` instead.

| Command | Purpose |
| --- | --- |
| `/codegraph-init [path]` | Build the CodeGraph index. |
| `/codegraph-sync [path]` | Incrementally update the index. |
| `/codegraph-status [path]` | Show index status plus this session's `codegraph_explore` calls, hits, empty results, and errors. |
| `/codegraph-unlock [path]` | Release a stale CodeGraph database lock. |
| `/codegraph-audit [args]` | Run the Godot resource audit. With no arguments, report `--orphans` and `--dangling`; `--impact <path>` is also accepted. |
| `/codegraph-callers <symbol>` | List callers of a symbol. |
| `/codegraph-impact <symbol>` | Show the blast radius of changing a symbol. |

The lifecycle commands default to the current directory or the supplied path. `audit`, `callers`, and `impact` resolve the nearest ancestor CodeGraph index from the current directory.

## Upstream and fork changes

This fork is based on [izhimu/pi-codegraph](https://github.com/izhimu/pi-codegraph), a [Pi](https://github.com/earendil-works/pi) extension for CodeGraph. It retargets the bridge from the upstream `codegraph` CLI to [codegraph-rust](https://github.com/sunerpy/codegraph-rust) (GDScript/Godot support, no telemetry).

- Retains `codegraph_explore`, the lifecycle commands, ancestor index lookup, session stats, and background auto-sync.
- Removes the upstream skill, `promptSnippet`, and `promptGuidelines`. Each `before_agent_start` returns the chained system prompt with one CodeGraph hint matching the current index state: unindexed projects are told that `codegraph_explore` errors until `/codegraph-init` builds an index and must not be called before then; indexed projects receive an explore-first hint. Other extensions' prompt sections are preserved.
- Adds the GDScript caveat only when the CodeGraph index reports GDScript in `codegraph status -j` language data.
- Adds `/codegraph-audit`, `/codegraph-callers`, and `/codegraph-impact` as zero-resident-cost slash commands.
- Clamps `maxFiles` to 1–20, defaults it to 6, elides long source blocks, and caps explore and graph-command output to a 4,000-byte UTF-8 budget.

## Development

```bash
npm ci
npm run typecheck
npm run smoke
```

`npm run smoke` compiles the extension and runs `smoke.mjs` against a mock Pi. CLI-backed GDScript language detection, auto-sync, and status-stat checks run when `codegraph` is on `PATH` and are skipped otherwise.

## License

MIT. See [LICENSE](LICENSE). Original work © [izhimu](https://github.com/izhimu).
