# pi-codegraph-lean

Lean fork of [izhimu/pi-codegraph](https://github.com/izhimu/pi-codegraph) for
[pi](https://github.com/earendil-works/pi), targeting the
[codegraph-rust](https://github.com/sunerpy/codegraph-rust) CLI — GDScript/Godot
support, no telemetry. One tool, `codegraph_explore`: relevant symbols'
verbatim line-numbered source plus call paths in one query.

## Requirements

`codegraph` (codegraph-rust build) on `PATH`:

```bash
curl -fsSL https://raw.githubusercontent.com/sunerpy/codegraph-rust/main/scripts/install.sh | sh
```

Indexing is manual and per project; for Godot, index at the project root
(where `project.godot` lives) or the Godot resolver stays off:

```bash
cd <project-root> && codegraph init .
```

## Install

```bash
pi install git:github.com/SHAWNSVAN/pi-codegraph-lean
```

Commands: `/codegraph-init`, `/codegraph-sync`, `/codegraph-status`,
`/codegraph-unlock`, `/codegraph-audit` (Godot orphans/dangling),
`/codegraph-callers <symbol>`, `/codegraph-impact <symbol>` — commands cost
zero resident prompt. Auto-sync at session start and at most once per 30s turn.

## Personal changes vs upstream

- CLI target is codegraph-rust; install hint updated.
- Resident cost cut: skill removed, tool description trimmed, snippet and
  guidelines dropped (the indexed-project hint carries the guidance), hint
  shortened. Unindexed projects get no hint injection at all.
- Indexed generic hint asks for `codegraph_explore` first. When the
  CodeGraph index contains GDScript, it adds the caveat that callers/blast
  radius are a lower bound (untyped receivers such as GDScript `var state` do
  not resolve); grep-verify shared symbols.
- `maxFiles` clamped to 1..20, defaults to 6; explore output elides long
  source blocks and is hard-capped at 4,000 UTF-8 bytes (note included) —
  under context-mode's 4,096-byte tool-result cut, which otherwise replaces
  the result and forces grep/read re-checks.

Verified on CyberHomoProto (Godot, pure GDScript): signal connect→handler
chains resolve, audit clean at project root, untyped member calls do not
resolve (documented limitation above).
