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

const ctx = (cwd) => ({ cwd, hasUI: false, ui: { notify: () => {} } });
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

const repoRoot = process.cwd();
const explore = tools.get("codegraph_explore") ?? fail("tool not registered");
if (explore.loadMode !== "essential") fail("expected loadMode 'essential' so oh-my-pi keeps the tool top-level");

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
commands.get("codegraph-init") ?? fail("init not registered");
commands.get("codegraph-sync") ?? fail("sync not registered");
commands.get("codegraph-status") ?? fail("status not registered");
commands.get("codegraph-unlock") ?? fail("unlock not registered");
for (const name of ["codegraph-audit", "codegraph-callers", "codegraph-impact"]) {
	if (!commands.get(name)) fail(`${name} not registered`);
}
console.log("Commands registration OK");

// session_start: handler registered
const onStart = handlers.get("session_start") ?? fail("session_start not registered");

const tmpTestDir = ".smoke-tmp";
rmSync(tmpTestDir, { recursive: true, force: true });
mkdirSync(tmpTestDir, { recursive: true });

// before_agent_start: returns the chained system prompt with one owned CodeGraph
// hint matching the index state (including subdirectories of an indexed root),
// preserving all other prompt content.
const onBeforeStart = handlers.get("before_agent_start") ?? fail("before_agent_start not registered");
// Hermetic unindexed dir under the OS temp root: this repo itself may be
// indexed, and index detection walks parent directories.
const bareDir = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-smoke-"));
const bareReturn = await onBeforeStart({ systemPrompt: "OTHER" }, ctx(bareDir));
const bareText = bareReturn?.systemPrompt ?? "";
if (!bareText.startsWith("OTHER\n\n# CodeGraph — not indexed")) {
	fail(`expected unindexed hint appended after existing prompt, got: ${bareText}`);
}
if (!bareText.includes("codegraph_explore") || !bareText.includes("/codegraph-init")) {
	fail(`expected unindexed hint to name the tool and index command, got: ${bareText}`);
}
if (bareText.includes("# CodeGraph — indexed")) {
	fail(`unindexed dir must not get indexed hint, got: ${bareText}`);
}
const bareRepeat = await onBeforeStart({ systemPrompt: bareText }, ctx(bareDir));
if (bareRepeat?.systemPrompt?.split("# CodeGraph — not indexed").length !== 2) {
	fail("expected no double-injection of unindexed hint into returned prompt");
}

mkdirSync(`${tmpTestDir}/.codegraph`, { recursive: true });
writeFileSync(`${tmpTestDir}/.codegraph/codegraph.db`, "dummy-db");
const indexedReturn = await onBeforeStart({ systemPrompt: "OTHER" }, ctx(tmpTestDir));
const indexedText = indexedReturn?.systemPrompt ?? "";
if (!indexedText.startsWith("OTHER\n\n# CodeGraph — indexed")) {
	fail(`expected hint appended after existing prompt, got: ${indexedText}`);
}
if (!indexedText.includes("codegraph_explore")) {
	fail(`expected generic explore hint, got: ${indexedText}`);
}
const indexedRepeat = await onBeforeStart({ systemPrompt: indexedText }, ctx(tmpTestDir));
if (indexedRepeat?.systemPrompt?.split("# CodeGraph — indexed").length !== 2) {
	fail("expected no double-injection into returned prompt");
}
mkdirSync(`${tmpTestDir}/sub/dir`, { recursive: true });
const subdirHint = await onBeforeStart({ systemPrompt: "BASE" }, ctx(`${tmpTestDir}/sub/dir`));
if (!subdirHint?.systemPrompt?.includes("# CodeGraph — indexed")) {
	fail(`expected indexed hint from subdirectory, got: ${JSON.stringify(subdirHint)}`);
}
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
	const pyDir = await initProject("pi-codegraph-py-", "main.py", "def foo():\n    pass\n");
	const pyHint = (await onBeforeStart({ systemPrompt: "BASE" }, ctx(pyDir)))?.systemPrompt ?? "";
	if (!pyHint.includes("# CodeGraph — indexed")) fail(`expected generic hint for Python project, got: ${pyHint}`);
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
if (cliPresent()) {
	const statusCmd = commands.get("codegraph-status") ?? fail("status not registered");
	const notes = [];
	const statusCtx = { cwd: repoRoot, hasUI: true, ui: { notify: (m) => notes.push(m) } };
	await statusCmd.handler("", statusCtx);
	const text = notes.join("\n");
	if (text.includes("\x1b2m") || text.includes(" 2m│")) {
		fail(`unbracketed ESC sequence leaked into stats line: ${JSON.stringify(text)}`);
	}
} else {
	console.log("status stats check skipped: codegraph CLI not on PATH");
}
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
	} else {
		if (countHints(text, "# CodeGraph — not indexed") !== 1) {
			fail(`${label}: expected one unindexed hint, got: ${text}`);
		}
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


const mockCtx = (cwd) => ({
	cwd,
	hasUI: true,
	ui: { notify: () => {} },
});

await onStart({ reason: "start" }, mockCtx(tmpTestDir));

rmSync(tmpTestDir, { recursive: true, force: true });
console.log("session_start OK");

// Language-status cache: hit avoids repeated `status -j`, DB change and
// init/sync completion invalidate.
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
const ctx = { cwd: root, hasUI: false, ui: { notify() {} } };
await onStart({ reason: "start" }, ctx);
await new Promise((r) => setTimeout(r, 0));
const getPrompt = async () => (await onBefore({ systemPrompt: "BASE" }, ctx))?.systemPrompt ?? "";
await getPrompt();
if (statusCalls !== 1) fail("expected first status probe, got " + statusCalls);
await getPrompt();
if (statusCalls !== 1) fail("expected cache hit, got " + statusCalls + " status calls");
gdscript = false;
writeFileSync(db, "v2-database-changed");
await getPrompt();
if (statusCalls !== 2) fail("expected DB change to invalidate cache, got " + statusCalls);
gdscript = true;
await commands.get("codegraph-sync").handler(root, ctx);
await getPrompt();
if (statusCalls !== 3) fail("expected sync completion to invalidate cache, got " + statusCalls);
gdscript = false;
await commands.get("codegraph-init").handler(root, ctx);
await getPrompt();
if (statusCalls !== 4) fail("expected init completion to invalidate cache, got " + statusCalls);
rmSync(root, { recursive: true, force: true });
console.log("LANGUAGE CACHE OK");`;
const cacheResult = await exec(process.execPath, ["--input-type=module", "-e", cacheProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (cacheResult.code !== 0) fail(`language status cache check failed: ${cacheResult.stderr || cacheResult.stdout}`);
console.log(cacheResult.stdout.trim());

// Ancestor root resolution: nested roots, new/removed .codegraph/codegraph.db,
// and cwd changes.
const rootProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const base = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-root-"));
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
		{ cwd, hasUI: false, ui: { notify() {} } },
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
if ((await hintRoot(root)) !== root) fail("expected cwd index root");
putDb(nested);
if ((await hintRoot(nested)) !== nested) fail("expected newly created nearer index root");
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
console.log("ROOT OK");`;
const rootResult = await exec(process.execPath, ["--input-type=module", "-e", rootProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (rootResult.code !== 0) fail(`root check failed: ${rootResult.stderr || rootResult.stdout}`);
console.log(rootResult.stdout.trim());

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
const ctx = { cwd: root, hasUI: false, ui: { notify() {} } };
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

// CLI probe failures are not cached: each explicit call re-probes until one
// succeeds, then the successful probe stays cached.
const cliProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const root = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-cli-"));
mkdirSync(path.join(root, ".codegraph"));
writeFileSync(path.join(root, ".codegraph", "codegraph.db"), "db");
let versionCalls = 0;
let statusCalls = 0;
let versionState = "fail";
const handlers = new Map();
const commands = new Map();
const pi = {
	exec: async (_command, args) => {
		const cli = process.platform === "win32" ? args.slice(4) : args;
		if (cli[0] === "version") {
			versionCalls++;
			if (versionState === "throw") throw new Error("probe failed");
			if (versionState === "fail") return { stdout: "", stderr: "missing", code: 1 };
			return { stdout: "codegraph 0.1", stderr: "", code: 0 };
		}
		if (cli[0] === "status") {
			statusCalls++;
			return { stdout: JSON.stringify({ languages: ["gdscript"] }), stderr: "", code: 0 };
		}
		return { stdout: "", stderr: "unexpected " + cli[0], code: 1 };
	},
	registerTool() {},
	registerCommand(name, command) { commands.set(name, command); },
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
ext(pi);
const statusCmd = commands.get("codegraph-status");
if (!statusCmd) fail("status command not registered");
const ctx = { cwd: root, hasUI: false, ui: { notify: () => {} } };
await statusCmd.handler("", ctx);
if (versionCalls !== 1) fail("expected failed CLI probe once, got " + versionCalls);
if (statusCalls !== 0) fail("status ran despite failed CLI probe: " + statusCalls);
versionState = "throw";
await statusCmd.handler("", ctx);
if (versionCalls !== 2) fail("expected retry after failed CLI probe, got " + versionCalls);
if (statusCalls !== 0) fail("status ran despite thrown CLI probe: " + statusCalls);
versionState = "ok";
await statusCmd.handler("", ctx);
if (versionCalls !== 3) fail("expected retry after thrown probe to succeed, got " + versionCalls);
if (statusCalls !== 1) fail("expected status after successful probe, got " + statusCalls);
await statusCmd.handler("", ctx);
if (versionCalls !== 3) fail("successful CLI probe was not cached: " + versionCalls);
if (statusCalls !== 2) fail("expected second status call, got " + statusCalls);
rmSync(root, { recursive: true, force: true });
console.log("CLI PROBE RETRY OK");`;
const cliResult = await exec(process.execPath, ["--input-type=module", "-e", cliProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (cliResult.code !== 0) fail(`CLI probe retry check failed: ${cliResult.stderr || cliResult.stdout}`);
console.log(cliResult.stdout.trim());

// GDScript language probes cache failures too, retry after invalidation, and
// stay isolated per index root.
const languageFailureProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const base = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-langfail-"));
const rootA = path.join(base, "a");
const rootB = path.join(base, "b");
for (const dir of [rootA, rootB]) {
	mkdirSync(path.join(dir, ".codegraph"), { recursive: true });
	writeFileSync(path.join(dir, ".codegraph", "codegraph.db"), path.basename(dir) + "-initial");
}
const statusCalls = new Map([[rootA, 0], [rootB, 0]]);
const statusModes = new Map([
	[rootA, { code: 1 }],
	[rootB, { code: 0, languages: ["gdscript"] }],
]);
const handlers = new Map();
const commands = new Map();
const pi = {
	exec: async (_command, args) => {
		const cli = process.platform === "win32" ? args.slice(4) : args;
		if (cli[0] === "version") return { stdout: "", stderr: "", code: 0 };
		if (cli[0] === "status") {
			const root = path.resolve(cli[1]);
			statusCalls.set(root, (statusCalls.get(root) ?? 0) + 1);
			const mode = statusModes.get(root);
			if (mode.code !== 0) return { stdout: "", stderr: "status failed", code: mode.code };
			if (mode.badJson) return { stdout: "not-json", stderr: "", code: 0 };
			return { stdout: JSON.stringify({ languages: mode.languages }), stderr: "", code: 0 };
		}
		if (cli[0] === "sync") return { stdout: "ok", stderr: "", code: 0 };
		return { stdout: "", stderr: "unexpected " + cli[0], code: 1 };
	},
	registerTool() {},
	registerCommand(name, command) { commands.set(name, command); },
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
Date.now = () => 0;
ext(pi);
const onBefore = handlers.get("before_agent_start");
const syncCmd = commands.get("codegraph-sync");
if (!onBefore || !syncCmd) fail("missing handler or command");
const promptFor = async (cwd) => (await onBefore({ systemPrompt: "BASE" }, { cwd, hasUI: false, ui: { notify() {} } }))?.systemPrompt ?? "";
const calls = (root) => statusCalls.get(root) ?? 0;
const hasCaveat = (text) => text.includes("lower bound");
if (hasCaveat(await promptFor(rootA))) fail("failed status probe should keep generic hint");
if (calls(rootA) !== 1) fail("expected first status probe for A, got " + calls(rootA));
await promptFor(rootA);
await promptFor(rootA);
if (calls(rootA) !== 1) fail("failed status probe was not cached, got " + calls(rootA));
if (!hasCaveat(await promptFor(rootB))) fail("expected GDScript caveat for B");
if (calls(rootB) !== 1) fail("expected first status probe for B, got " + calls(rootB));
await promptFor(rootB);
if (calls(rootB) !== 1) fail("successful status probe not cached for B, got " + calls(rootB));
if (calls(rootA) !== 1) fail("B probe changed A cache, got " + calls(rootA));
writeFileSync(path.join(rootB, ".codegraph", "codegraph.db"), "b2-changed-content");
statusModes.set(rootB, { code: 0, languages: ["python"] });
if (hasCaveat(await promptFor(rootB))) fail("expected generic hint after B db change to python");
if (calls(rootB) !== 2) fail("expected B re-probe after db change, got " + calls(rootB));
if (calls(rootA) !== 1) fail("B db change disturbed A cache, got " + calls(rootA));
writeFileSync(path.join(rootA, ".codegraph", "codegraph.db"), "a2-changed-content");
statusModes.set(rootA, { code: 0, languages: ["gdscript"] });
if (!hasCaveat(await promptFor(rootA))) fail("expected failed status cache to retry after db change");
if (calls(rootA) !== 2) fail("expected A retry after db change, got " + calls(rootA));
statusModes.set(rootA, { code: 0, badJson: true });
writeFileSync(path.join(rootA, ".codegraph", "codegraph.db"), "a3-changed-content");
if (hasCaveat(await promptFor(rootA))) fail("bad status json should keep generic hint");
if (calls(rootA) !== 3) fail("expected A probe on bad json, got " + calls(rootA));
await promptFor(rootA);
if (calls(rootA) !== 3) fail("bad json probe was not cached, got " + calls(rootA));
statusModes.set(rootA, { code: 0, languages: ["gdscript"] });
await syncCmd.handler("", { cwd: rootA, hasUI: false, ui: { notify() {} } });
if (!hasCaveat(await promptFor(rootA))) fail("sync completion should invalidate cached failure");
if (calls(rootA) !== 4) fail("expected A retry after sync invalidation, got " + calls(rootA));
if (calls(rootB) !== 2) fail("A sync invalidation disturbed B cache, got " + calls(rootB));
rmSync(base, { recursive: true, force: true });
console.log("LANGUAGE FAILURE CACHE OK");`;
const languageFailureResult = await exec(process.execPath, ["--input-type=module", "-e", languageFailureProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (languageFailureResult.code !== 0) fail(`language failure cache check failed: ${languageFailureResult.stderr || languageFailureResult.stdout}`);
console.log(languageFailureResult.stdout.trim());

// Auto-sync outcomes drive the safe-to-edit claim: pending, rejected, and
// non-zero syncs must drop it from both the hint and explore output; a
// successful sync restores it.
const syncStateProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const flush = () => new Promise((r) => setTimeout(r, 0));
const root = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-sync-state-"));
mkdirSync(path.join(root, ".codegraph"));
writeFileSync(path.join(root, ".codegraph", "codegraph.db"), "db");
let now = 1_000_000;
Date.now = () => now;
let syncCalls = 0;
const pending = [];
const tools = new Map();
const handlers = new Map();
const pi = {
	exec: async (_command, args) => {
		const cli = process.platform === "win32" ? args.slice(4) : args;
		if (cli[0] === "version") return { stdout: "", stderr: "", code: 0 };
		if (cli[0] === "status") return { stdout: JSON.stringify({ languages: ["python"] }), stderr: "", code: 0 };
		if (cli[0] === "sync") {
			syncCalls++;
			return await new Promise((resolve, reject) => pending.push({ resolve, reject }));
		}
		if (cli[0] === "explore") return { stdout: "EXPLORED_SOURCE", stderr: "", code: 0 };
		return { stdout: "", stderr: "unexpected " + cli[0], code: 1 };
	},
	registerTool(t) { tools.set(t.name, t); },
	registerCommand() {},
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
ext(pi);
const onStart = handlers.get("session_start");
const onBefore = handlers.get("before_agent_start");
const explore = tools.get("codegraph_explore");
const ctx = { cwd: root, hasUI: false, ui: { notify() {} } };
const prompt = async () => (await onBefore({ systemPrompt: "BASE" }, ctx))?.systemPrompt ?? "";
const runExplore = async () => {
	const result = await explore.execute("call", { query: "x" }, undefined, undefined, ctx);
	return result?.content?.[0]?.text ?? "";
};
const assertSafe = (text, label) => {
	if (!text.includes("verbatim, safe to edit")) fail(label + ": expected safe claim, got: " + text);
};
const assertUnsafe = (text, label, marker) => {
	if (text.includes("safe to edit")) fail(label + ": must not claim safe to edit, got: " + text);
	if (text.includes("verbatim")) fail(label + ": must not claim verbatim, got: " + text);
	if (!text.includes(marker)) fail(label + ": expected '" + marker + "', got: " + text);
};
await onStart({ reason: "start" }, ctx);
if (syncCalls !== 1) fail("expected session_start auto-sync, got " + syncCalls);
assertUnsafe(await prompt(), "pending hint", "still running");
const pendingExplore = await runExplore();
assertUnsafe(pendingExplore, "pending explore", "still running");
if (!pendingExplore.includes("EXPLORED_SOURCE")) fail("pending explore lost source");
pending.shift().resolve({ stdout: "ok", stderr: "", code: 0 });
await flush();
assertSafe(await prompt(), "success hint");
const okExplore = await runExplore();
if (!okExplore.includes("EXPLORED_SOURCE") || okExplore.includes("may lag")) fail("success explore unexpected: " + okExplore);
now += 60_000;
await prompt();
if (syncCalls !== 2) fail("expected next auto-sync after throttle, got " + syncCalls);
assertUnsafe(await prompt(), "pending retry hint", "still running");
pending.shift().reject(new Error("sync failed"));
await flush();
assertUnsafe(await prompt(), "rejected sync hint", "sync failed");
assertUnsafe(await runExplore(), "rejected sync explore", "sync failed");
now += 60_000;
await prompt();
if (syncCalls !== 3) fail("expected auto-sync after rejection, got " + syncCalls);
pending.shift().resolve({ stdout: "", stderr: "error", code: 1 });
await flush();
assertUnsafe(await prompt(), "failed exit sync hint", "sync failed");
assertUnsafe(await runExplore(), "failed exit sync explore", "sync failed");
now += 60_000;
await prompt();
if (syncCalls !== 4) fail("expected auto-sync after nonzero exit, got " + syncCalls);
pending.shift().resolve({ stdout: "ok", stderr: "", code: 0 });
await flush();
assertSafe(await prompt(), "recovered hint");
const recoveredExplore = await runExplore();
if (recoveredExplore.includes("may lag")) fail("recovered explore still warns: " + recoveredExplore);
rmSync(root, { recursive: true, force: true });
console.log("SYNC RESULT STATE OK");`;
const syncStateResult = await exec(process.execPath, ["--input-type=module", "-e", syncStateProbe], {
	timeout: 30_000,
	cwd: repoRoot,
});
if (syncStateResult.code !== 0) fail(`sync state check failed: ${syncStateResult.stderr || syncStateResult.stdout}`);
console.log(syncStateResult.stdout.trim());

// Real-path auto-sync: real codegraph init/sync/explore on a temp project.
// A gated real sync keeps the index pending while an external source rewrite
// happens, a read-only index forces a real sync failure, and recovery syncs
// the rewritten source.
if (cliPresent()) {
	const syncRealProbe = `import ext from ${JSON.stringify(extensionUrl)};
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const fail = (m) => { console.error(m); process.exit(1); };
const run = (command, args, options = {}) =>
	new Promise((resolve) => {
		const proc = execFile(command, args, { timeout: options.timeout, cwd: options.cwd }, (err, stdout, stderr) => {
			resolve({ stdout: String(stdout), stderr: String(stderr), code: err ? (err.code ?? 1) : 0, killed: Boolean(err?.killed) });
		});
		if (options.signal) options.signal.addEventListener("abort", () => proc.kill());
	});
const cli = (args, options) =>
	process.platform === "win32"
		? run("cmd.exe", ["/d", "/s", "/c", "codegraph", ...args], options)
		: run("codegraph", args, options);
const root = mkdtempSync(path.join(os.tmpdir(), "pi-codegraph-real-sync-"));
const file = path.join(root, "main.gd");
const dbDir = path.join(root, ".codegraph");
writeFileSync(file, "extends Node\\nvar state\\nfunc _ready():\\n\\tprint(\\"original\\")\\n");
const initResult = await cli(["init", root], { timeout: 120_000 });
if (initResult.code !== 0) fail("real codegraph init failed: " + initResult.stdout + initResult.stderr);
let now = 1_000_000;
Date.now = () => now;
let syncGate = null;
let gatedSyncs = 0;
const tools = new Map();
const handlers = new Map();
const realPi = {
	exec: async (command, args, options = {}) => {
		const argv = process.platform === "win32" ? args.slice(4) : args;
		if (argv[0] === "sync" && syncGate) {
			gatedSyncs++;
			await syncGate;
		}
		return await run(command, args, options);
	},
	registerTool(t) { tools.set(t.name, t); },
	registerCommand() {},
	on(event, handler) { handlers.set(event, handler); },
	sendMessage() {},
};
ext(realPi);
const onStart = handlers.get("session_start");
const onBefore = handlers.get("before_agent_start");
const explore = tools.get("codegraph_explore");
const ctx = { cwd: root, hasUI: false, ui: { notify() {} } };
const prompt = async () => (await onBefore({ systemPrompt: "BASE" }, ctx))?.systemPrompt ?? "";
const runExplore = async () => {
	const result = await explore.execute("call", { query: "_ready" }, undefined, undefined, ctx);
	return result?.content?.[0]?.text ?? "";
};
const waitForHint = async (needle, label) => {
	for (let i = 0; i < 200; i++) {
		const text = await prompt();
		if (text.includes(needle)) return text;
		await new Promise((r) => setTimeout(r, 50));
	}
	fail(label + ": timed out waiting for hint containing " + needle);
};
let releaseSync;
syncGate = new Promise((r) => { releaseSync = r; });
await onStart({ reason: "start" }, ctx);
for (let i = 0; i < 100 && gatedSyncs < 1; i++) await new Promise((r) => setTimeout(r, 10));
if (gatedSyncs !== 1) fail("expected gated real sync start, got " + gatedSyncs);
writeFileSync(file, "extends Node\\nvar state\\nfunc _ready():\\n\\tprint(\\"rewritten externally\\")\\n");
const pendingHint = await prompt();
if (pendingHint.includes("safe to edit") || !pendingHint.includes("still running")) fail("real pending hint wrong: " + pendingHint);
const pendingExplore = await runExplore();
if (pendingExplore.includes("safe to edit")) fail("real pending explore claims safety: " + pendingExplore);
if (!pendingExplore.includes("still running") || !pendingExplore.includes("main.gd")) fail("real pending explore unexpected: " + pendingExplore);
releaseSync();
syncGate = null;
const safeHint = await waitForHint("verbatim, safe to edit", "real success hint");
if (safeHint.includes("may lag")) fail("real success hint still warns: " + safeHint);
const syncedExplore = await runExplore();
if (!syncedExplore.includes("rewritten externally")) fail("real success explore missing rewritten source: " + syncedExplore);
if (syncedExplore.includes("may lag") || syncedExplore.includes("safe to edit")) fail("real success explore unexpected: " + syncedExplore);
if (process.platform !== "win32") {
	now += 60_000;
	writeFileSync(file, "extends Node\\nvar state\\nfunc _ready():\\n\\tprint(\\"second rewrite\\")\\n");
	chmodSync(dbDir, 0o500);
	await prompt();
	const failedHint = await waitForHint("Index sync failed", "real failure hint");
	if (failedHint.includes("safe to edit") || failedHint.includes("verbatim")) fail("real failed hint claims safety: " + failedHint);
	const failedExplore = await runExplore();
	if (failedExplore.includes("safe to edit")) fail("real failed explore claims safety: " + failedExplore);
	if (!failedExplore.includes("sync failed") || !failedExplore.includes("main.gd")) fail("real failed explore unexpected: " + failedExplore);
	chmodSync(dbDir, 0o700);
	now += 60_000;
	await prompt();
	await waitForHint("verbatim, safe to edit", "real recovery hint");
	const recoveredExplore = await runExplore();
	if (!recoveredExplore.includes("second rewrite")) fail("real recovered explore missing rewritten source: " + recoveredExplore);
	if (recoveredExplore.includes("may lag")) fail("real recovered explore still warns: " + recoveredExplore);
}
rmSync(root, { recursive: true, force: true });
console.log("SYNC REAL PATH OK");`;
	const syncRealResult = await exec(process.execPath, ["--input-type=module", "-e", syncRealProbe], {
		timeout: 120_000,
		cwd: repoRoot,
	});
	if (syncRealResult.code !== 0) fail(`sync real path check failed: ${syncRealResult.stderr || syncRealResult.stdout}`);
	console.log(syncRealResult.stdout.trim());
} else {
	console.log("sync real path check skipped: codegraph CLI not on PATH");
}

rmSync(".smoke-build", { recursive: true, force: true });
console.log("SMOKE PASS");
