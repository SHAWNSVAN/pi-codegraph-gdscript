// pi-codegraph — pi extension
//
// CodeGraph support for pi: codegraph_explore tool, /codegraph-init,
// /codegraph-sync, /codegraph-status, and /codegraph-unlock commands.
//
// Bridges to CodeGraph by executing the CLI (see docs/adr/0001). Requires the
// codegraph CLI on PATH; this lean fork targets the codegraph-rust build
// (GDScript/Godot support, no telemetry):
// https://github.com/sunerpy/codegraph-rust

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const INSTALL_HINT =
	"codegraph CLI not found on PATH. Install codegraph-rust: curl -fsSL https://raw.githubusercontent.com/sunerpy/codegraph-rust/main/scripts/install.sh | sh";

// Set once `codegraph version` succeeds; failed probes are retried.
let cliAvailable = false;
let notifiedMissing = false;

async function execCg(
	pi: ExtensionAPI,
	args: string[],
	options: { signal?: AbortSignal; timeout?: number } = {},
) {
	if (process.platform === "win32") {
		return await pi.exec("cmd.exe", ["/d", "/s", "/c", "codegraph", ...args], options);
	}
	return await pi.exec("codegraph", args, options);
}

async function ensureCli(pi: ExtensionAPI): Promise<boolean> {
	if (cliAvailable) return true;
	try {
		const result = await execCg(pi, ["version"], { timeout: 10_000 });
		cliAvailable = result.code === 0 && !result.killed;
	} catch {
		cliAvailable = false;
	}
	return cliAvailable;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

function outputOf(result: { stdout: string; stderr: string; code: number }): string {
	return (result.stdout + result.stderr).trim() || `exit ${result.code}`;
}

const INDEX_DB = path.join(".codegraph", "codegraph.db");

async function hasIndexDb(dir: string): Promise<boolean> {
	try {
		await fs.access(path.join(dir, INDEX_DB));
		return true;
	} catch {
		return false;
	}
}

// Nearest ancestor directory containing a CodeGraph index, or null.
async function findIndexRoot(cwd: string): Promise<string | null> {
	let dir = path.resolve(cwd);
	for (;;) {
		if (await hasIndexDb(dir)) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

// Lead the agent to codegraph_explore BEFORE grep/read whenever the project is
// indexed. Injected into the system prompt every turn (before_agent_start):
// persistent presence survives compaction, unlike a one-shot session message.
const INDEX_HINT_CALL =
	"Call `codegraph_explore` FIRST for code investigation (symbols, callers, signal flows), before grep/read; grep after only for literal text.";
const INDEX_HINT_SAFE = `${INDEX_HINT_CALL} Returned source is verbatim, safe to edit.`;
const INDEX_HINT_PENDING = `${INDEX_HINT_CALL} Index sync is still running: returned source may lag files on disk; verify with read/grep before editing.`;
const INDEX_HINT_FAILED = `${INDEX_HINT_CALL} Index sync failed: returned source may lag files on disk; verify with read/grep before editing.`;

function indexedHint(root: string, sync: "pending" | "ok" | "failed" | null): string {
	const header = `# CodeGraph — indexed (root: ${root})\n`;
	if (sync === "pending") return header + INDEX_HINT_PENDING;
	if (sync === "failed") return header + INDEX_HINT_FAILED;
	return header + INDEX_HINT_SAFE;
}

const UNINDEXED_HINT = `# CodeGraph — not indexed: \`codegraph_explore\` errors until this project has an index; do not call it now. Run \`/codegraph-init\` to build the index, then call \`codegraph_explore\` before grep/read.`;

function isCodeGraphHint(section: string): boolean {
	return (
		section.startsWith("# CodeGraph — indexed (root: ") ||
		section.startsWith("# CodeGraph — not indexed: ")
	);
}

const GDSCRIPT_CAVEAT =
	"Callers/blast radius are a lower bound: untyped receivers (e.g. GDScript `var state`) do not resolve, so grep-verify before changing a shared symbol.";

// Spacing between background auto-syncs: mid-session edits are indexed before
// the model's next query without spawning a sync process on every single turn.
const AUTO_SYNC_INTERVAL_MS = 30_000;

// Output budget: explore returns dense verbatim source; unbounded output gets
// replaced downstream (context-mode cuts tool results over 4,096 bytes) and
// the model then re-reads with grep/read, eating the savings. So: default to
// fewer files, elide long source blocks (headers, symbol lists and call paths
// survive; bodies are one read away), and hard-cap the final result in UTF-8
// bytes — note included — under that threshold.
const DEFAULT_MAX_FILES = 6;
const MAX_OUTPUT_BYTES = 4_000;
const MAX_BLOCK_LINES = 12;

function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
			} else {
				bytes += 3;
			}
		} else bytes += 3;
	}
	return bytes;
}

function utf8PrefixSlice(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	let bytes = 0;
	let i = 0;
	for (; i < text.length; i++) {
		const code = text.charCodeAt(i);
		let size: number;
		if (code < 0x80) size = 1;
		else if (code < 0x800) size = 2;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) size = 4;
			else size = 3;
		} else size = 3;
		if (bytes + size > maxBytes) break;
		bytes += size;
		if (size === 4) i++;
	}
	return text.slice(0, i);
}

function countFenceLines(text: string): number {
	let count = 0;
	let start = 0;
	for (;;) {
		if (text.startsWith("```", start)) count++;
		const newline = text.indexOf("\n", start);
		if (newline < 0) return count;
		start = newline + 1;
	}
}

function truncateAtLine(text: string, maxBytes: number): string {
	const cut = utf8PrefixSlice(text, maxBytes);
	const lastNewline = cut.lastIndexOf("\n");
	return lastNewline > 0 ? cut.slice(0, lastNewline) : cut;
}

function elideSourceBlocks(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let inFence = false;
	let blockLines = 0;
	let elided = 0;
	for (const line of lines) {
		if (line.startsWith("```")) {
			if (inFence && elided > 0) out.push(`… (${elided} more lines elided)`);
			inFence = !inFence;
			blockLines = 0;
			elided = 0;
			out.push(line);
			continue;
		}
		if (inFence && ++blockLines > MAX_BLOCK_LINES) {
			elided++;
			continue;
		}
		out.push(line);
	}
	if (inFence && elided > 0) out.push(`… (${elided} more lines elided)`);
	return out.join("\n");
}

export function capOutput(text: string): string {
	const elided = elideSourceBlocks(text);
	if (utf8ByteLength(elided) <= MAX_OUTPUT_BYTES) return elided;
	const note =
		`\n\n[codegraph output capped: ${utf8ByteLength(text)} bytes total, shown under ` +
		`${MAX_OUTPUT_BYTES}. Narrow the query to specific symbols, or read the named files directly.]`;
	const fenceClose = "\n```";
	let budget = MAX_OUTPUT_BYTES - utf8ByteLength(note);
	let cut = truncateAtLine(elided, budget);
	if (countFenceLines(cut) % 2 === 1) {
		budget = Math.max(0, budget - utf8ByteLength(fenceClose));
		cut = truncateAtLine(elided, budget);
		if (countFenceLines(cut) % 2 === 1) cut += fenceClose;
	}
	return cut + note;
}

// ── Session stats ─────────────────────────────────────────────────────────
const ESC = "\x1b[";
const DIM = `${ESC}2m`;
const RST = `${ESC}0m`;

interface SessionStats {
	calls: number;
	hits: number;
	empty: number;
	errors: number;
}

let sessionStats: SessionStats = { calls: 0, hits: 0, empty: 0, errors: 0 };

function statsLine(): string {
	const s = sessionStats;
	return (
		` ${s.calls} explore calls ${DIM}│${RST} ${s.hits} hits ${DIM}│${RST}` +
		` ${s.empty} empty ${DIM}│${RST} ${s.errors} errors ${DIM}(this session)${RST}`
	);
}

export default function codegraphExtension(pi: ExtensionAPI) {
	// Timestamp of the last background sync — shared by session_start and the
	// per-turn auto-sync so both throttle together.
	let lastAutoSyncAt = 0;
	const syncStatus = new Map<string, "pending" | "ok" | "failed">();

	const languageStatusCache = new Map<string, { signature: string; hasGdscript: boolean }>();
	const languageStatusInflight = new Map<
		string,
		{ signature: string; promise: Promise<boolean> }
	>();

	function invalidateLanguageCache(root?: string) {
		if (root) {
			const key = path.resolve(root);
			languageStatusCache.delete(key);
			languageStatusInflight.delete(key);
		} else {
			languageStatusCache.clear();
			languageStatusInflight.clear();
		}
	}

	async function indexDbSignature(root: string): Promise<string | null> {
		try {
			const st = await fs.stat(path.join(root, ".codegraph", "codegraph.db"), { bigint: true });
			return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
		} catch {
			return null;
		}
	}

	async function indexHasGdscript(pi: ExtensionAPI, root: string): Promise<boolean> {
		const key = path.resolve(root);
		const signature = await indexDbSignature(key);
		if (signature === null) {
			invalidateLanguageCache(key);
			return false;
		}
		const cached = languageStatusCache.get(key);
		if (cached?.signature === signature) return cached.hasGdscript;
		languageStatusCache.delete(key);
		const inflight = languageStatusInflight.get(key);
		if (inflight?.signature === signature) {
			return await inflight.promise;
		}
		if (!(await ensureCli(pi))) return false;
		const entry = {
			signature,
			promise: Promise.resolve(false),
		};
		entry.promise = (async (): Promise<boolean> => {
			try {
				const result = await execCg(pi, ["status", key, "-j"], { timeout: 30_000 });
				if (result.code !== 0) return false;
				const status = JSON.parse(result.stdout);
				if (!Array.isArray(status?.languages)) return false;
				return status.languages.some(
					(language: unknown) => typeof language === "string" && language.toLowerCase() === "gdscript",
				);
			} catch {
				return false;
			}
		})();
		languageStatusInflight.set(key, entry);
		try {
			const detected = await entry.promise;
			if (languageStatusInflight.get(key) === entry) {
				languageStatusCache.set(key, { signature, hasGdscript: detected });
			}
			return detected;
		} finally {
			if (languageStatusInflight.get(key) === entry) languageStatusInflight.delete(key);
		}
	}

	function scheduleSync(pi: ExtensionAPI, root: string) {
		const key = path.resolve(root);
		if (syncStatus.get(key) === "pending") return;
		syncStatus.set(key, "pending");
		lastAutoSyncAt = Date.now();
		// Incremental sync; near-zero cost when nothing changed.
		void execCg(pi, ["sync", "-q", root], { timeout: 300_000 })
			.then(
				(result) => {
					syncStatus.set(key, result.code === 0 && !result.killed ? "ok" : "failed");
				},
				() => {
					syncStatus.set(key, "failed");
				},
			)
			.finally(() => invalidateLanguageCache(root));
	}

	function staleSyncNote(root: string | null): string | null {
		if (!root) return null;
		const status = syncStatus.get(path.resolve(root));
		if (status === "pending") {
			return "[CodeGraph index sync is still running: returned source may lag files on disk; verify before editing.]";
		}
		if (status === "failed") {
			return "[CodeGraph index sync failed: returned source may lag files on disk; verify before editing.]";
		}
		return null;
	}
	// ── codegraph_explore tool ─────────────────────────────────────────────
	pi.registerTool({
		name: "codegraph_explore",
		label: "CodeGraph Explore",
		description:
			"Query the project's CodeGraph index: relevant symbols' verbatim line-numbered source plus call paths in one shot. " +
			"If not indexed, output says so: use built-in tools and suggest /codegraph-init; never init yourself.",
		parameters: Type.Object({
			query: Type.String({
				description: "Symbol names or a natural-language question about the code",
			}),
			path: Type.Optional(
				Type.String({
					description: "Project path to query; defaults to the current working directory",
				}),
			),
			maxFiles: Type.Optional(
				Type.Integer({
					description: "Maximum number of files to include source from",
				}),
			),
		}),
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			sessionStats.calls++;
			// Query from the index root so the tool works from any subdirectory.
			const cwd = params.path ?? (await findIndexRoot(ctx.cwd)) ?? ctx.cwd;
			const note = staleSyncNote(await findIndexRoot(cwd));
			const maxFiles =
				typeof params.maxFiles === "number" && params.maxFiles > 0
					? Math.min(20, Math.max(1, params.maxFiles))
					: DEFAULT_MAX_FILES;
			const args = ["explore", params.query, "-p", cwd, "--max-files", String(maxFiles)];
			const result = await execCg(pi, args, {
				signal,
				timeout: 120_000,
			});
			if (result.killed) {
				sessionStats.errors++;
				return textResult("codegraph explore timed out (120s)");
			}
			// Non-zero exits carry upstream's agent-friendly guidance (e.g. the
			// "not initialized" message) — pass it through verbatim.
			if (result.code !== 0) {
				sessionStats.errors++;
				return textResult(outputOf(result));
			}
			const out = result.stdout.trim();
			if (out) sessionStats.hits++;
			else sessionStats.empty++;
			if (!out) {
				const empty = "codegraph explore returned no results. Retry with different query terms (symbol names work best); if it stays empty, fall back to grep.";
				return textResult(note ? `${note}\n\n${empty}` : empty);
			}
			return textResult(capOutput(note ? `${note}\n\n${out}` : out));
		},
		// oh-my-pi defaults extension tools to loadMode "discoverable": the
		// schema stays off every request, reachable only via tool search or
		// xd:// mounting, so the model never sees it as a callable function.
		// Declaring "essential" keeps this tool top-level there; pi stores tool
		// definitions verbatim and ignores the extra key.
		...({ loadMode: "essential" } as const),
	});

	// ── /codegraph-init ────────────────────────────────────────────────────
	pi.registerCommand("codegraph-init", {
		description: "Build the CodeGraph index for the current project (codegraph init)",
		handler: async (args, ctx) => {
			if (!(await ensureCli(pi))) {
				if (ctx.hasUI) ctx.ui.notify(INSTALL_HINT, "error");
				return;
			}
			const target = args?.trim() || ctx.cwd;
			if (ctx.hasUI) {
				ctx.ui.notify(`Indexing ${target} — can take minutes on a large repo…`, "info");
			}
			const result = await execCg(pi, ["init", target], { timeout: 1_800_000 });
			const root = (await findIndexRoot(path.resolve(target))) ?? path.resolve(target);
			syncStatus.set(path.resolve(root), result.code === 0 && !result.killed ? "ok" : "failed");
			invalidateLanguageCache(root);
			const out = outputOf(result);
			const success = result.code === 0;
			if (ctx.hasUI) {
				ctx.ui.notify(
					success ? "CodeGraph index built." : `codegraph init failed (exit ${result.code})`,
					success ? "info" : "error",
				);
			}
			pi.sendMessage(
				{ customType: "codegraph-init", content: out, display: true },
				{ triggerTurn: false },
			);
		},
	});

	// ── /codegraph-sync ────────────────────────────────────────────────────
	pi.registerCommand("codegraph-sync", {
		description: "Sync CodeGraph changes since last index (codegraph sync)",
		handler: async (args, ctx) => {
			if (!(await ensureCli(pi))) {
				if (ctx.hasUI) ctx.ui.notify(INSTALL_HINT, "error");
				return;
			}
			const target = args?.trim() || ctx.cwd;
			if (ctx.hasUI) {
				ctx.ui.notify(`Syncing CodeGraph for ${target}…`, "info");
			}
			const result = await execCg(pi, ["sync", target], { timeout: 300_000 });
			const root = (await findIndexRoot(path.resolve(target))) ?? path.resolve(target);
			syncStatus.set(path.resolve(root), result.code === 0 && !result.killed ? "ok" : "failed");
			invalidateLanguageCache(root);
			const out = outputOf(result);
			if (ctx.hasUI) {
				ctx.ui.notify(out, result.code === 0 ? "info" : "warning");
			}
			pi.sendMessage(
				{ customType: "codegraph-sync", content: out, display: true },
				{ triggerTurn: false },
			);
		},
	});

	// ── /codegraph-status ──────────────────────────────────────────────────
	pi.registerCommand("codegraph-status", {
		description: "Show CodeGraph index status and statistics",
		handler: async (args, ctx) => {
			if (!(await ensureCli(pi))) {
				if (ctx.hasUI) ctx.ui.notify(INSTALL_HINT, "error");
				return;
			}
			const target = args?.trim() || ctx.cwd;
			const result = await execCg(pi, ["status", target], { timeout: 30_000 });
			const out = `${outputOf(result)}\n\n${statsLine()}`;
			if (ctx.hasUI) ctx.ui.notify(out, result.code === 0 ? "info" : "warning");
			pi.sendMessage(
				{ customType: "codegraph-status", content: out, display: true },
				{ triggerTurn: false },
			);
		},
	});

	// ── /codegraph-unlock ──────────────────────────────────────────────────
	pi.registerCommand("codegraph-unlock", {
		description: "Release stale CodeGraph database lock (codegraph unlock)",
		handler: async (args, ctx) => {
			if (!(await ensureCli(pi))) {
				if (ctx.hasUI) ctx.ui.notify(INSTALL_HINT, "error");
				return;
			}
			const target = args?.trim() || ctx.cwd;
			const result = await execCg(pi, ["unlock", target], { timeout: 10_000 });
			const out = outputOf(result);
			if (ctx.hasUI) ctx.ui.notify(out, result.code === 0 ? "info" : "warning");
			pi.sendMessage(
				{ customType: "codegraph-unlock", content: out, display: true },
				{ triggerTurn: false },
			);
		},
	});


	// ── /codegraph-audit, /codegraph-callers, /codegraph-impact ───────────
	// Zero resident cost (commands are not in the prompt): Godot resource
	// audit and precise graph queries without a second tool schema.
	function registerCliCommand(
		name: string,
		description: string,
		buildArgs: (arg: string, root: string) => string[] | null,
		usage: string,
	) {
		pi.registerCommand(name, {
			description,
			handler: async (args, ctx) => {
				if (!(await ensureCli(pi))) {
					if (ctx.hasUI) ctx.ui.notify(INSTALL_HINT, "error");
					return;
				}
				const root = (await findIndexRoot(ctx.cwd)) ?? ctx.cwd;
				const cliArgs = buildArgs(args?.trim() ?? "", root);
				if (!cliArgs) {
					if (ctx.hasUI) ctx.ui.notify(usage, "warning");
					return;
				}
				const result = await execCg(pi, cliArgs, { timeout: 120_000 });
				pi.sendMessage(
					{ customType: name, content: capOutput(outputOf(result)), display: true },
					{ triggerTurn: false },
				);
			},
		});
	}

	registerCliCommand(
		"codegraph-audit",
		"Godot resource audit: orphan resources and dangling references (codegraph audit)",
		(arg, root) => ["audit", ...(arg ? arg.split(/\s+/) : ["--orphans", "--dangling"]), "-p", root],
		"Usage: /codegraph-audit [--orphans] [--dangling] [--impact <path>]",
	);
	registerCliCommand(
		"codegraph-callers",
		"Who calls a symbol (codegraph callers); lower bound for untyped receivers",
		(arg, root) => (arg ? ["callers", arg, "-p", root] : null),
		"Usage: /codegraph-callers <symbol>",
	);
	registerCliCommand(
		"codegraph-impact",
		"Blast radius of changing a symbol (codegraph impact); lower bound for untyped receivers",
		(arg, root) => (arg ? ["impact", arg, "-p", root] : null),
		"Usage: /codegraph-impact <symbol>",
	);

	// ── session_start: CLI check + incremental sync ──────────────────────
	pi.on("session_start", async (_event, ctx) => {
		sessionStats = { calls: 0, hits: 0, empty: 0, errors: 0 };
		invalidateLanguageCache();
		if (!(await ensureCli(pi))) {
			if (ctx.hasUI && !notifiedMissing) {
				notifiedMissing = true;
				ctx.ui.notify(INSTALL_HINT, "warning");
			}
			return;
		}

		const root = await findIndexRoot(ctx.cwd);
		if (root) {
			scheduleSync(pi, root);
		}
	});


	// ── before_agent_start: auto-sync + system-prompt hint, every turn ───
	// Pi rebuilds the base prompt each turn and chains the `systemPrompt`
	// returned by handlers into every provider request; systemPromptOptions is
	// inspection-only. The extension owns its CodeGraph hint sections in that
	// chained string: replace any owned sections with exactly one hint matching
	// the current index state, keeping all other prompt content intact.
	pi.on("before_agent_start", async (event, ctx) => {
		const root = await findIndexRoot(ctx.cwd);
		// Auto-sync (fire-and-forget, throttled): index mid-session edits before
		// the model's next query.
		if (
			root &&
			Date.now() - lastAutoSyncAt > AUTO_SYNC_INTERVAL_MS &&
			(await ensureCli(pi))
		) {
			scheduleSync(pi, root);
		}
		const hint = root
			? indexedHint(root, syncStatus.get(path.resolve(root)) ?? null) +
				((await indexHasGdscript(pi, root)) ? `\n${GDSCRIPT_CAVEAT}` : "")
			: UNINDEXED_HINT;
		const kept = event.systemPrompt
			.split("\n\n")
			.filter((section) => !isCodeGraphHint(section))
			.join("\n\n");
		return { systemPrompt: kept ? `${kept}\n\n${hint}` : hint };
	});

}
