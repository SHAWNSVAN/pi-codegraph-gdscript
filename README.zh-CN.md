# pi-codegraph-gdscript

[English](README.md) | 简体中文

面向 Pi 的精简 CodeGraph 扩展 fork，目标 CLI 为支持 GDScript 与 Godot 的 codegraph-rust。它向 agent 提供一个查询工具 `codegraph_explore`，一次调用即可返回相关符号的逐行源码原文与调用路径。

## 功能

- **单一查询工具。** `codegraph_explore` 接受符号名或自然语言问题，返回逐行编号的源码原文与调用路径。
- **感知索引的提示词。** 未建立索引的项目会收到一行系统提示词：`codegraph_explore` 需要索引，在 `/codegraph-init` 建好索引前不要调用，建好后应先于 grep/read 使用。已建立索引的项目会在每轮收到精简的系统提示词，要求 agent 在 grep/read 前先调用 `codegraph_explore`。提示词以追加方式写入，不会替换其他扩展添加的内容，并能在上下文压缩后保留。
- **仅在相关时提示 GDScript 限制。** 扩展通过 `codegraph status -j` 检查语言列表。只有索引包含 GDScript 时才追加提示：调用方与影响范围仅为下界，因为未标注类型的接收者不会解析，修改共享符号前应使用 grep 核实。状态查询失败时保留通用提示，并按索引根目录缓存该失败结果，直到索引签名变化或 init/sync 使其失效。
- **有界输出。** 代码围栏中的源码块在 12 行后省略超出部分。`codegraph_explore`、`/codegraph-audit`、`/codegraph-callers` 与 `/codegraph-impact` 的输出限制在 4,000 UTF-8 字节以内（包含截断说明），低于 context-mode 的 4,096 字节结果切点。输出超出上限时，扩展会补全未闭合的代码围栏，并提示 agent 缩小查询范围或直接读取所指文件。
- **斜杠命令。** 索引、同步、状态、锁恢复、Godot 资源审计、调用方与影响范围通过斜杠命令提供，不增加额外的模型可见工具 schema，也不占用常驻提示词空间。
- **自动同步。** 对已建立索引的项目，扩展会在会话开始时后台启动 `codegraph sync -q`，之后跨轮次最多每 30 秒运行一次。扩展按索引根目录记录同步结果；同步进行中或失败时，已建索引的提示词与 `codegraph_explore` 输出不再声称内容可直接安全编辑，并提示源码可能落后于磁盘。
- **最近索引查找。** 扩展从当前目录向上查找最近包含 `.codegraph/codegraph.db` 的父目录。除非显式传入 `path`，`codegraph_explore` 与图查询命令都使用该索引根目录，因此项目子目录也可正常工作。

## 安装

从 npm 安装：

```bash
pi install npm:@shawn-svan/pi-codegraph-gdscript
```

或从 GitHub 安装：

```bash
pi install git:github.com/SHAWNSVAN/pi-codegraph-gdscript
```

只使用其中一个来源。

## 要求

- Pi coding agent（`@earendil-works/pi-coding-agent`）。
- `PATH` 中存在来自 codegraph-rust 的 `codegraph` CLI：

```bash
curl -fsSL https://raw.githubusercontent.com/sunerpy/codegraph-rust/main/scripts/install.sh | sh
```

- 索引按项目手动创建。Godot 项目需在项目根目录（`project.godot` 所在位置）建立索引，否则 Godot resolver 不会启用：

```bash
cd <project-root> && codegraph init .
```

## 用法

在 Pi 中，`/codegraph-init` 会初始化当前目录；也可传入路径以指定其他项目：

```text
/codegraph-init
/codegraph-init path/to/project
```

项目建立索引后，在普通提示词中提出结构化代码问题即可。agent 会优先调用 `codegraph_explore`：

```text
How does the project load save data?
```

`codegraph_explore` 必须传入 `query`，可选传入 `path` 以覆盖项目根目录，以及 `maxFiles` 限制（限制在 1–20，默认 6）。未建立索引时，工具会透传 CodeGraph 的未初始化提示，且绝不会自行运行 `codegraph init`；此时请使用 `/codegraph-init`。

| 命令 | 用途 |
| --- | --- |
| `/codegraph-init [path]` | 建立 CodeGraph 索引。 |
| `/codegraph-sync [path]` | 增量更新索引。 |
| `/codegraph-status [path]` | 显示索引状态，以及本次会话中 `codegraph_explore` 的调用、命中、空结果与错误次数。 |
| `/codegraph-unlock [path]` | 释放陈旧的 CodeGraph 数据库锁。 |
| `/codegraph-audit [args]` | 运行 Godot 资源审计。无参数时报告 `--orphans` 与 `--dangling`，也接受 `--impact <path>`。 |
| `/codegraph-callers <symbol>` | 列出某个符号的调用方。 |
| `/codegraph-impact <symbol>` | 显示修改某个符号的影响范围。 |

生命周期命令默认使用当前目录或传入路径。`audit`、`callers` 与 `impact` 会从当前目录解析最近的上层 CodeGraph 索引。

## 上游与 fork 改动

本 fork 基于 [izhimu/pi-codegraph](https://github.com/izhimu/pi-codegraph)，后者是面向 [Pi](https://github.com/earendil-works/pi) 的 CodeGraph 扩展。本 fork 将桥接目标从上游的 `codegraph` CLI 改为 [codegraph-rust](https://github.com/sunerpy/codegraph-rust)（支持 GDScript/Godot，无遥测）。

- 保留 `codegraph_explore`、生命周期命令、向上查找索引、会话统计与后台自动同步。
- 移除上游的 skill、`promptSnippet` 与 `promptGuidelines`。每次 `before_agent_start` 返回追加了恰好一条当前索引状态提示的链式 system prompt：未建立索引的项目会收到提示，说明 `codegraph_explore` 在 `/codegraph-init` 建好索引前必然报错、不要调用；已建立索引的项目会收到 explore 优先提示。其他扩展的提示段保持原样。
- 新增 GDScript 提示，仅在 `codegraph status -j` 的语言数据报告 GDScript 时出现。
- 新增零常驻提示词成本的 `/codegraph-audit`、`/codegraph-callers` 与 `/codegraph-impact` 斜杠命令。
- 将 `maxFiles` 限制在 1–20 并默认设为 6，省略超长源码块，并把 explore 与图命令输出限制在 4,000 字节 UTF-8 预算内。

## 开发

```bash
npm ci
npm run typecheck
npm run smoke
```

`npm run smoke` 会编译扩展，并针对 mock Pi 运行 `smoke.mjs`。依赖 CLI 的 GDScript 语言检测、自动同步与状态统计检查仅在 `PATH` 中存在 `codegraph` 时运行，否则跳过。

## 许可证

MIT。见 [LICENSE](LICENSE)。原始作品版权归 [izhimu](https://github.com/izhimu) 所有。
