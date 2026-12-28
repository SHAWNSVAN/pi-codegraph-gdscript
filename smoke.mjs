// Smoke test: run the compiled extension against a mock pi + real codegraph CLI.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import codegraphExtension, { capOutput } from "./.smoke-build/codegraph.js";

const exec = (command, args, options = {}) =>
	new Promise((resolve) => {
		const proc = execFile(command, args, { timeout: options.timeout, cwd: options.cwd }, (err, stdout, stderr) => {
			resolve({ stdout: String(stdout), stderr: String(stderr), code: err ? (err.code ?? 1) : 0, killed: Boolean(err?.killed) });
		});
		if (options.signal) options.signal.addEventListener("abort", () => proc.kill());
	});

const tools = new Map();
const commands = new Map();
const handlers = new Map();
const execCalls = [];
const pi = {
	// Wrap the real exec with call tracking so the smoke can assert auto-sync.
	exec: (command, args, options = {}) => {
		const rec = { command, args, code: undefined };
		execCalls.push(rec);
		return exec(command, args, options).then((r) => {
			rec.code = r.code;
			return r;
		});
	},
	registerTool: (t) => tools.set(t.name, t),
	registerCommand: (n, c) => commands.set(n, c),
	on: (e, h) => handlers.set(e, h),
	sendMessage: () => {},
};
codegraphExtension(pi);

// Subcommand of a recorded exec, unwrapping the win32 cmd.exe wrapper.
const subcommand = (rec) => {
	const a = process.platform === "win32" && rec.command === "cmd.exe" ? rec.args.slice(4) : rec.args;
	return a[0] === "codegraph" ? a[1] : a[0];
};
const syncCount = () => execCalls.filter((c) => subcommand(c) === "sync").length;
const cliPresent = () => execCalls.some((c) => subcommand(c) === "version" && c.code === 0);

const ctx = (cwd) => ({ cwd, hasUI: false, ui: { notify: () => {}, setStatus: () => {} } });
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const entries = pkg.pi?.extensions;
if (!Array.isArray(entries) || entries.length !== 1 || entries[0] !== "./extensions/codegraph.ts") {
	fail(`expected pi.extensions ["./extensions/codegraph.ts"], got: ${JSON.stringify(entries)}`);
}
const entryFile = new URL(entries[0], import.meta.url);
if (!existsSync(entryFile) || !statSync(entryFile).isFile()) {
	fail(`declared extension entry is not an existing file: ${entries[0]}`);
}
console.log("Package entry OK");

// Scenario A: unindexed project → upstream "not initialized" passthrough.
const repoRoot = process.cwd();
const explore = tools.get("codegraph_explore") ?? fail("tool not registered");
if (explore.loadMode !== "essential") fail("expected loadMode 'essential' so oh-my-pi keeps the tool top-level");
const a = await explore.execute("1", { query: "anything", path: repoRoot }, undefined, undefined, ctx(repoRoot));
if (!a.content[0].text.includes("no .codegraph/ index exists") && !a.content[0].text.includes("not found")) {
	console.log("A passthrough info:", a.content[0].text);
}
console.log("A unindexed-passthrough OK");

// The extension module itself loads and registers from an empty directory.
const emptyDir = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-empty-"));
const extensionUrl = new URL("./.smoke-build/codegraph.js", import.meta.url).href;
const loadProbe = `import ext from ${JSON.stringify(extensionUrl)};
const tools = [];
const handlers = [];
ext({ exec: async () => ({ stdout: "", stderr: "", code: 1 }), registerTool: (t) => tools.push(t.name), registerCommand: () => {}, on: (e) => handlers.push(e), sendMessage: () => {} });
if (!tools.includes("codegraph_explore") || !handlers.includes("before_agent_start")) process.exit(2);`;
const loadResult = await exec(process.execPath, ["--input-type=module", "-e", loadProbe], {
	timeout: 30_000,
	cwd: emptyDir,
});
if (loadResult.code !== 0) fail(`extension failed to load from empty dir: ${loadResult.stderr || loadResult.stdout}`);
console.log("Empty-directory load OK");

// Output cap: UTF-8 bytes (note included) under context-mode's 4,096 cut,
// Chinese source included, fences closed, headers/call paths preserved.
const big = "# Exploration: x\n\n## Call paths\na -> b\n\n```gdscript\n" +
	Array.from({ length: 400 }, (_, i) => `\t# 中文注释行 ${i} var x_${i} = ${i}`).join("\n") +
	"\n```\n";
const capped = capOutput(big);
if (new TextEncoder().encode(capped).length > 4000) fail("capOutput exceeds 4000 bytes");
if (!capped.includes("## Call paths")) fail("capOutput lost call paths header");
if (!capped.includes("elided") && !capped.includes("capped")) fail("capOutput missing truncation note");
const fenceCount = capped.split("\n").filter((l) => l.startsWith("```")).length;
if (fenceCount % 2 !== 0) fail("capOutput left an unterminated fence");
console.log("Output cap OK");

// Hard-cap regression: odd fences are closed within the exact byte budget,
// multi-byte code points stay intact, ASCII keeps the expected content, and
// text under budget passes through unchanged.
const longLine = "x".repeat(600);
const oddInput =
	"# Exploration: long\n\n```gdscript\n" +
	Array.from({ length: 30 }, (_, i) => `${i} ${longLine}`).join("\n") +
	"\n```\n";
const cappedOdd = capOutput(oddInput);
if (new TextEncoder().encode(cappedOdd).length > 4000) fail("odd-fence cap exceeds 4000 bytes");
if (!cappedOdd.includes("[codegraph output capped:")) fail("odd-fence cap missing cap note");
if (cappedOdd.split("\n").filter((l) => l.startsWith("```")).length % 2 !== 0) {
	fail("odd-fence cap left an unterminated fence");
}
const wide = capOutput("中😀".repeat(2000));
if (new TextEncoder().encode(wide).length > 4000) fail("multi-byte cap exceeds 4000 bytes");
if (wide.includes("\uFFFD")) fail("multi-byte cap introduced replacement characters");
const ascii = capOutput("z".repeat(5000));
const asciiBytes = new TextEncoder().encode(ascii).length;
if (asciiBytes > 4000 || asciiBytes < 3900) fail(`unexpected ASCII cap size: ${asciiBytes}`);
const small = "# H\n\n```gdscript\nvar x = 1\n```\n";
if (capOutput(small) !== small) fail("capOutput changed text under budget");
console.log("Output cap regressions OK");

// Check commands registered
const init = commands.get("codegraph-init") ?? fail("init not registered");
const sync = commands.get("codegraph-sync") ?? fail("sync not registered");
const status = commands.get("codegraph-status") ?? fail("status not registered");
const unlock = commands.get("codegraph-unlock") ?? fail("unlock not registered");
for (const name of ["codegraph-audit", "codegraph-callers", "codegraph-impact"]) {
	if (!commands.get(name)) fail(`${name} not registered`);
}
// Explore defaults to a small --max-files (output budget) when unspecified.
const exploreCall = execCalls.find((c) => subcommand(c) === "explore");
if (exploreCall && !exploreCall.args.join(" ").includes("--max-files 6")) {
	fail(`expected default --max-files 6, got: ${exploreCall.args.join(" ")}`);
}
console.log("Commands registration OK");

// session_start: handler registered
const onStart = handlers.get("session_start") ?? fail("session_start not registered");

const tmpTestDir = ".smoke-tmp";
rmSync(tmpTestDir, { recursive: true, force: true });
mkdirSync(tmpTestDir, { recursive: true });

// before_agent_start: returns the chained system prompt with one owned CodeGraph
// hint matching the index state (including subdirectories of an indexed root),
// preserving all other prompt content; systemPromptOptions stays read-only.
const onBeforeStart = handlers.get("before_agent_start") ?? fail("before_agent_start not registered");
// Hermetic unindexed dir under the OS temp root: this repo itself may be
// indexed, and index detection walks parent directories.
const bareDir = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-smoke-"));
const bareOpts = { appendSystemPrompt: "OTHER" };
const bareReturn = await onBeforeStart({ systemPrompt: "OTHER", systemPromptOptions: bareOpts }, ctx(bareDir));
const bareText = bareReturn?.systemPrompt ?? "";
if (!bareText.startsWith("OTHER\n\n# CodeGraph — not indexed")) {
	fail(`expected unindexed hint appended after existing prompt, got: ${bareText}`);
}
if (!bareText.includes("codegraph_explore") || !bareText.includes("/codegraph-init")) {
	fail(`expected unindexed hint to name the tool and index command, got: ${bareText}`);
}
if (!bareText.includes("do not call it now")) {
	fail(`expected unindexed hint to forbid calling before indexing, got: ${bareText}`);
}
if (bareText.includes("# CodeGraph — indexed") || bareText.includes("untyped receivers")) {
	fail(`unindexed dir must not get indexed or GDScript hint, got: ${bareText}`);
}
if (bareOpts.appendSystemPrompt !== "OTHER") {
	fail(`systemPromptOptions must stay read-only, got: ${bareOpts.appendSystemPrompt}`);
}
const bareRepeat = await onBeforeStart({ systemPrompt: bareText, systemPromptOptions: bareOpts }, ctx(bareDir));
if (bareRepeat?.systemPrompt?.split("# CodeGraph — not indexed").length !== 2) {
	fail("expected no double-injection of unindexed hint into returned prompt");
}

mkdirSync(`${tmpTestDir}/.codegraph`, { recursive: true });
writeFileSync(`${tmpTestDir}/.codegraph/codegraph.db`, "dummy-db");
const opts = { appendSystemPrompt: "OTHER" };
const indexedReturn = await onBeforeStart({ systemPrompt: "OTHER", systemPromptOptions: opts }, ctx(tmpTestDir));
const indexedText = indexedReturn?.systemPrompt ?? "";
if (!indexedText.startsWith("OTHER\n\n# CodeGraph — indexed")) {
	fail(`expected hint appended after existing prompt, got: ${indexedText}`);
}
if (!indexedText.includes("codegraph_explore")) {
	fail(`expected generic explore hint, got: ${indexedText}`);
}
if (indexedText.includes("untyped receivers")) {
	fail(`expected no GDScript caveat when detection fails, got: ${indexedText}`);
}
if (opts.appendSystemPrompt !== "OTHER") {
	fail(`systemPromptOptions must stay read-only, got: ${opts.appendSystemPrompt}`);
}
const indexedRepeat = await onBeforeStart({ systemPrompt: indexedText, systemPromptOptions: opts }, ctx(tmpTestDir));
if (indexedRepeat?.systemPrompt?.split("# CodeGraph — indexed").length !== 2) {
	fail("expected no double-injection into returned prompt");
}
mkdirSync(`${tmpTestDir}/sub/dir`, { recursive: true });
const subdirHint = await onBeforeStart({ systemPrompt: "BASE" }, ctx(`${tmpTestDir}/sub/dir`));
if (!subdirHint?.systemPrompt?.includes("# CodeGraph — indexed")) {
	fail(`expected indexed hint from subdirectory, got: ${JSON.stringify(subdirHint)}`);
}
// GDScript caveat comes from the CodeGraph index's language data: present for
// an indexed GDScript project, absent for an indexed non-GDScript project.
if (cliPresent()) {
	const initProject = async (prefix, file, content) => {
		const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
		writeFileSync(path.join(dir, file), content);
		const result =
			process.platform === "win32"
				? await exec("cmd.exe", ["/d", "/s", "/c", "codegraph", "init", dir], { timeout: 120_000 })
				: await exec("codegraph", ["init", dir], { timeout: 120_000 });
		if (result.code !== 0) fail(`codegraph init failed for ${prefix}: ${result.stdout}${result.stderr}`);
		return dir;
	};
	const gdDir = await initProject("pi-codegraph-gd-", "main.gd", "extends Node\nvar state\nfunc _ready():\n\tpass\n");
	const gdHint = (await onBeforeStart({ systemPrompt: "BASE" }, ctx(gdDir)))?.systemPrompt ?? "";
	if (!gdHint.includes("# CodeGraph — indexed")) fail(`expected generic hint for GDScript project, got: ${gdHint}`);
	if (!gdHint.includes("GDScript `var state`") || !gdHint.includes("grep-verify")) {
		fail(`expected GDScript caveat for GDScript index, got: ${gdHint}`);
	}
	const pyDir = await initProject("pi-codegraph-py-", "main.py", "def foo():\n    pass\n");
	const pyHint = (await onBeforeStart({ systemPrompt: "BASE" }, ctx(pyDir)))?.systemPrompt ?? "";
	if (!pyHint.includes("# CodeGraph — indexed")) fail(`expected generic hint for Python project, got: ${pyHint}`);
	if (pyHint.includes("untyped receivers") || pyHint.includes("Callers/blast radius are a lower bound")) {
		fail(`expected no GDScript caveat for non-GDScript index, got: ${pyHint}`);
	}
	rmSync(gdDir, { recursive: true, force: true });
	rmSync(pyDir, { recursive: true, force: true });
	console.log("GDScript hint detection OK");
} else {
	console.log("GDScript hint detection skipped: codegraph CLI not on PATH");
}
// Auto-sync: the first indexed turn spawned a background sync; an immediate
// follow-up turn must be throttled (no second spawn). Needs the real CLI.
if (cliPresent()) {
	const syncs = syncCount();
	if (syncs < 1) fail("expected a background sync on the first indexed turn");
	await onBeforeStart({ systemPrompt: "BASE" }, ctx(tmpTestDir));
	if (syncCount() !== syncs) fail("expected the immediate next turn to be throttled (no second sync spawn)");
	} else {
		console.log("auto-sync check skipped: codegraph CLI not on PATH");
	}
// /codegraph-status ends with the session stats line; scenario A ran 1 explore.
if (cliPresent()) {
	const statusCmd = commands.get("codegraph-status") ?? fail("status not registered");
	const notes = [];
	const statusCtx = { cwd: repoRoot, hasUI: true, ui: { notify: (m) => notes.push(m) } };
	await statusCmd.handler("", statusCtx);
	const text = notes.join("\n");
	if (!text.includes("1 explore calls")) {
		fail(`/codegraph-status missing stats line, got: ${JSON.stringify(text)}`);
	}
	if (!text.includes("\x1b[2m│\x1b[0m")) {
		fail(`malformed ANSI CSI escape in stats line: ${JSON.stringify(text)}`);
	}
	if (text.includes("\x1b2m") || text.includes(" 2m│")) {
		fail(`unbracketed ESC sequence leaked into stats line: ${JSON.stringify(text)}`);
	}
} else {
	console.log("status stats check skipped: codegraph CLI not on PATH");
}
const emptyExplore = await explore.execute("1", { query: "anything" }, undefined, undefined, ctx(emptyDir));
if (!emptyExplore?.content?.[0]?.text?.trim()) fail("expected non-empty explore result in empty directory");
console.log("Empty-directory explore OK");
rmSync(bareDir, { recursive: true, force: true });
rmSync(emptyDir, { recursive: true, force: true });
console.log("before_agent_start hint OK");

// State changes in one session must replace the owned CodeGraph hint in the
// chained system prompt so every request has exactly one hint matching the
// current index state while preserving other extensions' prompt sections.
const transitionDir = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-transition-"));
const transitionCtx = ctx(transitionDir);
let transitionPrompt = "OTHER";
const countHints = (text, marker) => text.split(marker).length - 1;
function assertSingleTransitionHint(label, indexed) {
	const text = transitionPrompt;
	if (!text.includes("OTHER")) fail(`${label}: lost other prompt section: ${text}`);
	if (countHints(text, "# CodeGraph — indexed") + countHints(text, "# CodeGraph — not indexed") !== 1) {
		fail(`${label}: expected exactly one CodeGraph hint, got: ${text}`);
	}
	if (indexed) {
		if (countHints(text, "# CodeGraph — indexed") !== 1 || !text.includes(`# CodeGraph — indexed (root: ${transitionDir})`)) {
			fail(`${label}: expected one indexed hint for current root, got: ${text}`);
		}
		if (text.includes("# CodeGraph — not indexed")) fail(`${label}: kept unindexed hint: ${text}`);
	} else {
		if (countHints(text, "# CodeGraph — not indexed") !== 1) {
			fail(`${label}: expected one unindexed hint, got: ${text}`);
		}
		if (text.includes("# CodeGraph — indexed")) fail(`${label}: kept indexed hint: ${text}`);
	}
}
const transitionCall = async () => {
	const result = await onBeforeStart({ systemPrompt: transitionPrompt }, transitionCtx);
	transitionPrompt = result?.systemPrompt ?? "";
};
await transitionCall();
assertSingleTransitionHint("unindexed initial", false);
await transitionCall();
assertSingleTransitionHint("unindexed repeat", false);
transitionPrompt += "\n\nLATER";
mkdirSync(path.join(transitionDir, ".codegraph"));
writeFileSync(path.join(transitionDir, ".codegraph", "codegraph.db"), "dummy-db");
await transitionCall();
assertSingleTransitionHint("unindexed -> indexed", true);
if (!transitionPrompt.includes("LATER")) {
	fail(`unindexed -> indexed: lost other prompt section: ${transitionPrompt}`);
}
await transitionCall();
assertSingleTransitionHint("indexed repeat", true);
rmSync(path.join(transitionDir, ".codegraph"), { recursive: true, force: true });
await transitionCall();
assertSingleTransitionHint("indexed -> unindexed", false);
if (!transitionPrompt.includes("LATER")) {
	fail(`indexed -> unindexed: lost other prompt section: ${transitionPrompt}`);
}
await transitionCall();
assertSingleTransitionHint("unindexed repeat after reverse", false);
rmSync(transitionDir, { recursive: true, force: true });
console.log("Hint state transitions OK");

// Real Pi AgentSession lifecycle: the hint must reach the system prompt passed
// to the provider through the chained before_agent_start return value, across
// unindexed / indexed / transitions / repeats, preserving other extensions'
// prompts on both sides and the user's appended prompt.
const lifecycleProbe = `import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ext from ${JSON.stringify(extensionUrl)};
const fail = (m) => { console.error(m); process.exit(1); };
const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-lifecycle-"));
const captured = [];
const handlers = new Map();
const pi = {
	exec: async () => ({ stdout: "", stderr: "", code: 1 }),
	registerTool: () => {},
	registerCommand: () => {},
	on: (e, h) => handlers.set(e, h),
	sendMessage: () => {},
};
ext(pi);
const mkExt = (name, beforeAgentStart) => ({
	path: name,
	resolvedPath: name,
	sourceInfo: { source: "local" },
	handlers: new Map([["before_agent_start", [beforeAgentStart]]]),
	tools: new Map(),
	messageRenderers: new Map(),
	entryRenderers: new Map(),
	commands: new Map(),
	flags: new Map(),
	shortcuts: new Map(),
});
const appendOther = (label) => (event) => ({ systemPrompt: event.systemPrompt + "\\n\\n" + label });
const extensions = [
	mkExt("other-before", appendOther("OTHER_BEFORE")),
	mkExt("codegraph", handlers.get("before_agent_start")),
	mkExt("other-after", appendOther("OTHER_AFTER")),
];
const resourceLoader = {
	getExtensions: () => ({
		extensions,
		runtime: { flagValues: new Map(), pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [] },
	}),
	getSystemPrompt: () => undefined,
	getAppendSystemPrompt: () => ["USER_APPEND"],
	getSkills: () => ({ skills: [] }),
	getAgentsFiles: () => ({ agentsFiles: [] }),
	getPrompts: () => ({ prompts: [] }),
	reload: async () => {},
};
const model = {
	provider: "stub",
	id: "stub-model",
	api: "openai-completions",
	name: "Stub",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};
const streamSimple = async (_m, context) => {
	captured.push(context.systemPrompt);
	const finalMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-completions",
		provider: "stub",
		model: "stub-model",
		usage: { input: 0, output: 1, totalTokens: 1 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	return {
		[Symbol.asyncIterator]: async function* () {
			yield { type: "start", partial: { ...finalMessage, content: [] } };
			yield { type: "done" };
		},
		result: async () => finalMessage,
	};
};
const modelRuntime = {
	streamSimple,
	getAuth: async () => undefined,
	hasConfiguredAuth: () => true,
	getModel: () => model,
	getProvider: () => undefined,
	isUsingOAuth: () => false,
};
const { session } = await createAgentSession({
	cwd,
	sessionManager: SessionManager.inMemory(),
	resourceLoader,
	model,
	modelRuntime,
	noTools: true,
	thinkingLevel: "off",
});
const count = (text, marker) => text.split(marker).length - 1;
function check(label, indexed) {
	const sys = captured.at(-1) ?? "";
	if (!sys.includes("OTHER_BEFORE") || !sys.includes("OTHER_AFTER")) {
		fail(label + ": lost other extension prompts: " + sys);
	}
	if (!sys.includes("USER_APPEND")) fail(label + ": lost user append prompt: " + sys);
	const un = count(sys, "# CodeGraph — not indexed");
	const ix = count(sys, "# CodeGraph — indexed");
	if (un + ix !== 1) fail(label + ": expected exactly one CodeGraph hint, got unindexed=" + un + " indexed=" + ix + ": " + sys);
	if (indexed) {
		if (ix !== 1 || !sys.includes("# CodeGraph — indexed (root: " + cwd + ")")) fail(label + ": missing indexed hint for root: " + sys);
		if (un !== 0) fail(label + ": kept unindexed hint: " + sys);
	} else {
		if (un !== 1) fail(label + ": missing unindexed hint: " + sys);
		if (ix !== 0) fail(label + ": kept indexed hint: " + sys);
	}
}
await session.prompt("turn 1 unindexed");
check("unindexed initial", false);
await session.prompt("turn 2 unindexed repeat");
check("unindexed repeat", false);
mkdirSync(path.join(cwd, ".codegraph"));
writeFileSync(path.join(cwd, ".codegraph", "codegraph.db"), "dummy");
await session.prompt("turn 3 indexed");
check("unindexed -> indexed", true);
await session.prompt("turn 4 indexed repeat");
check("indexed repeat", true);
rmSync(path.join(cwd, ".codegraph"), { recursive: true, force: true });
await session.prompt("turn 5 unindexed after removal");
check("indexed -> unindexed", false);
await session.prompt("turn 6 unindexed repeat after removal");
check("unindexed repeat after removal", false);
rmSync(cwd, { recursive: true, force: true });
console.log("PROVIDER SYSTEM PROMPT LIFECYCLE OK");`;
const lifecycleResult = await exec(process.execPath, ["--input-type=module", "-e", lifecycleProbe], {
	timeout: 60_000,
	cwd: repoRoot,
});
if (lifecycleResult.code !== 0) fail(`provider system prompt lifecycle check failed: ${lifecycleResult.stderr || lifecycleResult.stdout}`);
console.log(lifecycleResult.stdout.trim());

const mockCtx = (cwd) => ({
	cwd,
	hasUI: true,
	ui: { notify: () => {} },
});

await onStart({ reason: "start" }, mockCtx(tmpTestDir));

rmSync(tmpTestDir, { recursive: true, force: true });
console.log("session_start OK");

// Language-status cache: hit avoids repeated `status -j`, DB change and
// init/sync completion invalidate, existing hint text skips the probe.
const cacheProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const root = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-cache-"));
mkdirSync(path.join(root, ".codegraph"));
const db = path.join(root, ".codegraph", "codegraph.db");
writeFileSync(db, "v1");
let statusCalls = 0;
let gdscript = true;
const handlers = new Map();
const commands = new Map();
const pi = {
	exec: async (_command, args) => {
		const sub = process.platform === "win32" ? args[4] : args[0];
		if (sub === "version") return { stdout: "", stderr: "", code: 0 };
		if (sub === "status") {
			statusCalls++;
			return { stdout: JSON.stringify({ languages: gdscript ? ["gdscript"] : ["python"] }), stderr: "", code: 0 };
		}
		if (sub === "sync" || sub === "init") return { stdout: "ok", stderr: "", code: 0 };
		return { stdout: "", stderr: "unexpected " + sub, code: 1 };
	},
	registerTool() {},
	registerCommand(name, command) { commands.set(name, command); },
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
ext(pi);
const onStart = handlers.get("session_start");
const onBefore = handlers.get("before_agent_start");
const ctx = { cwd: root, hasUI: false, ui: { notify() {}, setStatus() {} } };
await onStart({ reason: "start" }, ctx);
await new Promise((r) => setTimeout(r, 0));
const getPrompt = async () => (await onBefore({ systemPrompt: "BASE" }, ctx))?.systemPrompt ?? "";
const text1 = await getPrompt();
if (statusCalls !== 1) fail("expected first status probe, got " + statusCalls);
if (!text1.includes("GDScript \`var state\`")) fail("missing GDScript caveat");
const text2 = await getPrompt();
if (statusCalls !== 1) fail("expected cache hit, got " + statusCalls + " status calls");
if (!text2.includes("GDScript \`var state\`")) fail("cache hit lost GDScript caveat");
gdscript = false;
writeFileSync(db, "v2-database-changed");
const text3 = await getPrompt();
if (statusCalls !== 2) fail("expected DB change to invalidate cache, got " + statusCalls);
if (text3.includes("GDScript \`var state\`")) fail("stale GDScript caveat after DB change");
gdscript = true;
await commands.get("codegraph-sync").handler(root, ctx);
const text4 = await getPrompt();
if (statusCalls !== 3) fail("expected sync completion to invalidate cache, got " + statusCalls);
if (!text4.includes("GDScript \`var state\`")) fail("sync invalidation lost GDScript caveat");
gdscript = false;
await commands.get("codegraph-init").handler(root, ctx);
const text5 = await getPrompt();
if (statusCalls !== 4) fail("expected init completion to invalidate cache, got " + statusCalls);
if (text5.includes("GDScript \`var state\`")) fail("init invalidation kept stale caveat");
rmSync(root, { recursive: true, force: true });
console.log("LANGUAGE CACHE OK");`;
const cacheResult = await exec(process.execPath, ["--input-type=module", "-e", cacheProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (cacheResult.code !== 0) fail(`language status cache check failed: ${cacheResult.stderr || cacheResult.stdout}`);
console.log(cacheResult.stdout.trim());

// Ancestor root cache: repeated turns reuse the resolved root, new/removed
// .codegraph/codegraph.db and cwd changes invalidate it immediately.
const rootCacheProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const base = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-rootcache-"));
const root = path.join(base, "project");
const nested = path.join(root, "sub", "dir");
mkdirSync(nested, { recursive: true });
const putDb = (dir, value = "db") => {
	mkdirSync(path.join(dir, ".codegraph"), { recursive: true });
	writeFileSync(path.join(dir, ".codegraph", "codegraph.db"), value);
};
const dropDb = (dir) => rmSync(path.join(dir, ".codegraph"), { recursive: true, force: true });
putDb(root);
const handlers = new Map();
const pi = {
	exec: async (_command, args) => {
		const sub = process.platform === "win32" ? args[4] : args[0];
		if (sub === "version") return { stdout: "", stderr: "", code: 0 };
		if (sub === "status") return { stdout: JSON.stringify({ languages: ["python"] }), stderr: "", code: 0 };
		if (sub === "sync" || sub === "init") return { stdout: "ok", stderr: "", code: 0 };
		return { stdout: "", stderr: "unexpected " + sub, code: 1 };
	},
	registerTool() {},
	registerCommand() {},
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
ext(pi);
const onBefore = handlers.get("before_agent_start");
const hintRoot = async (cwd) => {
	const result = await onBefore(
		{ systemPrompt: "BASE" },
		{ cwd, hasUI: false, ui: { notify() {}, setStatus() {} } },
	);
	const text = result?.systemPrompt ?? "";
	if (!text) return null;
	if (text.includes("# CodeGraph — not indexed")) {
		if (!text.includes("/codegraph-init")) fail("unindexed hint missing init command: " + text);
		return null;
	}
	const prefix = "(root: ";
	const start = text.indexOf(prefix);
	if (start < 0) fail("hint without root: " + text);
	const end = text.indexOf(")", start + prefix.length);
	return text.slice(start + prefix.length, end);
};
if ((await hintRoot(nested)) !== root) fail("expected parent index root");
if ((await hintRoot(nested)) !== root) fail("expected cached parent index root");
if ((await hintRoot(root)) !== root) fail("expected cwd index root");
putDb(nested);
if ((await hintRoot(nested)) !== nested) fail("expected newly created nearer index root after cache hit");
dropDb(nested);
if ((await hintRoot(nested)) !== root) fail("expected fallback to parent after nested db removal");
dropDb(root);
if ((await hintRoot(nested)) !== null) fail("expected no hint after root db removal");
putDb(root);
if ((await hintRoot(nested)) !== root) fail("expected root hint after db recreated");
const other = path.join(base, "other");
mkdirSync(other, { recursive: true });
putDb(other, "other");
if ((await hintRoot(other)) !== other) fail("expected cwd change to use its own index");
rmSync(base, { recursive: true, force: true });
console.log("ROOT CACHE OK");`;
const rootCacheResult = await exec(process.execPath, ["--input-type=module", "-e", rootCacheProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (rootCacheResult.code !== 0) fail(`root cache check failed: ${rootCacheResult.stderr || rootCacheResult.stdout}`);
console.log(rootCacheResult.stdout.trim());

// Background auto-sync single-flight: overlapping turns share one pending
// sync, the 30s throttle still holds, and completion/removal clears in-flight
// state plus the language cache on both resolve and reject.
const syncProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const flush = () => new Promise((r) => setTimeout(r, 0));
const root = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-sync-"));
mkdirSync(path.join(root, ".codegraph"));
writeFileSync(path.join(root, ".codegraph", "codegraph.db"), "db");
let syncCalls = 0;
let statusCalls = 0;
const pending = [];
const handlers = new Map();
const pi = {
	exec: async (_command, args) => {
		const sub = process.platform === "win32" ? args[4] : args[0];
		if (sub === "version") return { stdout: "", stderr: "", code: 0 };
		if (sub === "status") {
			statusCalls++;
			return { stdout: JSON.stringify({ languages: ["python"] }), stderr: "", code: 0 };
		}
		if (sub === "sync") {
			syncCalls++;
			return await new Promise((resolve, reject) => pending.push({ resolve, reject }));
		}
		if (sub === "init") return { stdout: "ok", stderr: "", code: 0 };
		return { stdout: "", stderr: "unexpected " + sub, code: 1 };
	},
	registerTool() {},
	registerCommand() {},
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
ext(pi);
const onStart = handlers.get("session_start");
const onBefore = handlers.get("before_agent_start");
const ctx = { cwd: root, hasUI: false, ui: { notify() {}, setStatus() {} } };
let now = 1_000_000;
Date.now = () => now;
await onStart({ reason: "start" }, ctx);
if (syncCalls !== 1) fail("expected session_start to schedule sync, got " + syncCalls);
await onStart({ reason: "start" }, ctx);
if (syncCalls !== 1) fail("overlapping session_start spawned duplicate sync: " + syncCalls);
now += 60_000;
await onBefore({ systemPrompt: "BASE" }, ctx);
if (syncCalls !== 1) fail("overlapping turn spawned duplicate sync: " + syncCalls);
if (statusCalls !== 1) fail("expected initial status probe, got " + statusCalls);
pending.shift().resolve({ stdout: "ok", stderr: "", code: 0 });
await flush();
now += 60_000;
await onBefore({ systemPrompt: "BASE" }, ctx);
if (syncCalls !== 2) fail("expected new sync after resolution, got " + syncCalls);
if (statusCalls !== 2) fail("expected resolved sync to invalidate language cache, got " + statusCalls);
await onBefore({ systemPrompt: "BASE" }, ctx);
if (syncCalls !== 2) fail("expected 30s throttle to hold, got " + syncCalls);
pending.shift().reject(new Error("sync failed"));
await flush();
now += 60_000;
await onBefore({ systemPrompt: "BASE" }, ctx);
if (syncCalls !== 3) fail("expected new sync after rejection, got " + syncCalls);
if (statusCalls !== 3) fail("expected rejected sync to invalidate language cache, got " + statusCalls);
pending.shift().resolve({ stdout: "ok", stderr: "", code: 0 });
await flush();
rmSync(root, { recursive: true, force: true });
console.log("AUTO-SYNC SINGLE FLIGHT OK");`;
const syncResult = await exec(process.execPath, ["--input-type=module", "-e", syncProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (syncResult.code !== 0) fail(`auto-sync single-flight check failed: ${syncResult.stderr || syncResult.stdout}`);
console.log(syncResult.stdout.trim());

rmSync(".smoke-build", { recursive: true, force: true });
console.log("SMOKE PASS");
