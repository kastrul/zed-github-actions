// Runs the proxy between a fake editor, a fake language server and a fake actionlint.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const WORKFLOW = "file:///repo/.github/workflows/ci.yml";
// Longer than the proxy waits for more changes, plus the time to start actionlint.
const SETTLE_MS = 1500;

function start(context, { server = [], findings = [], responses = {}, options = {}, env = {} }) {
	const proxy = spawn(process.execPath, [path("../src/proxy.mjs"), path("fixtures/server.mjs")], {
		stdio: ["pipe", "pipe", "inherit"],
		env: {
			...process.env,
			ACTIONLINT_PATH: path("fixtures/actionlint.mjs"),
			SERVER_DIAGNOSTICS: JSON.stringify(server),
			FINDINGS: JSON.stringify(findings),
			RESPONSES: JSON.stringify(responses),
			...env,
		},
	});
	context.after(() => proxy.kill());

	const published = [];
	// Id or method -> function that receives the next message with it.
	const waiting = new Map();
	let lastId = 0;
	let buffer = Buffer.alloc(0);
	proxy.stdout.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const headerEnd = buffer.indexOf("\r\n\r\n");
			if (headerEnd === -1) return;
			const end = headerEnd + 4 + Number(/\d+/.exec(buffer.subarray(0, headerEnd))[0]);
			if (buffer.length < end) return;
			const message = JSON.parse(buffer.subarray(headerEnd + 4, end));
			buffer = buffer.subarray(end);
			if (message.method === "textDocument/publishDiagnostics") published.push(message.params.diagnostics);
			else waiting.get(message.id ?? message.method)?.(message);
		}
	});

	const send = (message) => {
		const body = JSON.stringify({ jsonrpc: "2.0", ...message });
		proxy.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	};
	const notify = (method, params) => send({ method, params });
	const receive = (key) => new Promise((resolve) => waiting.set(key, resolve));
	const request = async (method, params) => {
		const id = ++lastId;
		const response = receive(id);
		send({ id, method, params: { textDocument: { uri: WORKFLOW }, ...params } });
		return response;
	};
	const initialized = request("initialize", { initializationOptions: options });
	return {
		published,
		initialized,
		open: (text, uri = WORKFLOW) => notify("textDocument/didOpen", { textDocument: { uri, text, version: 0 } }),
		change: (text, version) =>
			notify("textDocument/didChange", { textDocument: { uri: WORKFLOW, version }, contentChanges: [{ text }] }),
		respond: request,
		request: async (method, params) => (await request(method, params)).result,
		readFile: async (path) => {
			const file = receive("test/file");
			notify("test/readFile", { path });
			return (await file).params.result;
		},
		close: () => notify("textDocument/didClose", { textDocument: { uri: WORKFLOW } }),
	};
}

async function diagnose(context, text, setup, uri) {
	const editor = start(context, setup);
	editor.open(text, uri);
	await sleep(SETTLE_MS);
	return editor.published.at(-1);
}

const range = (line, start, end, endLine = line) => ({
	start: { line, character: start },
	end: { line: endLine, character: end },
});
const finding = (message, line, column, end_column, kind = "expression") => ({
	message,
	kind,
	line,
	column,
	end_column,
});
const shellcheck = (position, line = 1, column = 1) =>
	finding(`shellcheck reported issue in this script: SC2086:info:${position}: Quote`, line, column, column + 3, "shellcheck");

describe("actionlint", { concurrency: true }, () => {
	test("adds findings to the server's diagnostics", async (context) => {
		const server = [{ range: range(0, 0, 2), message: "server" }];
		const diagnostics = await diagnose(context, "on: push\njobs: x\n", {
			server,
			findings: [finding("lint", 2, 1, 4)],
		});
		assert.deepEqual(diagnostics, [
			...server,
			{ range: range(1, 0, 4), severity: 1, code: "expression", source: "actionlint", message: "lint" },
		]);
	});

	const scripts = [
		["literal block", "run: |\n\n  cd x\n  echo $y\n", "3:6", range(3, 7, 9)],
		["literal block with chomping", "run: |-\n  echo $y\n", "1:6", range(1, 7, 9)],
		["plain scalar", "run: echo $y\n", "1:6", range(0, 10, 12)],
		["folded block", "run: >\n  echo $y\n", "1:6", range(0, 0, 4)],
		["quoted scalar", 'run: "echo $y"\n', "1:6", range(0, 0, 4)],
		["position past the end", "run: |\n  echo\n", "9:99", range(2, 0, 0)],
	];
	for (const [name, text, position, expected] of scripts) {
		test(`finds script positions: ${name}`, async (context) => {
			const [diagnostic] = await diagnose(context, text, { findings: [shellcheck(position)] });
			assert.deepEqual(diagnostic.range, expected);
			assert.equal(diagnostic.message, "Quote");
			assert.equal(diagnostic.source, "shellcheck");
			assert.equal(diagnostic.code, "SC2086");
			assert.equal(diagnostic.severity, 3);
		});
	}

	// Lines and columns as reported by actionlint 1.7.12.
	const expressions = [
		["first line", "run: |\n  echo ${{ a.b }}\n", 1, 15, range(1, 11, 14)],
		["later line", "run: |-\n\n  é\n    f ${{ a.b }}\n", 1, 18, range(3, 10, 13)],
		["folded block", "run: >-\n  echo ${{ a.b }}\n", 1, 15, range(0, 5, 7)],
		["plain scalar", "run: echo ${{ a.b }}\n", 1, 15, range(0, 14, 17)],
	];
	for (const [name, text, line, column, expected] of expressions) {
		test(`finds expression positions: ${name}`, async (context) => {
			const [diagnostic] = await diagnose(context, text, { findings: [finding("lint", line, column, column + 2)] });
			assert.deepEqual(diagnostic.range, expected);
		});
	}

	test("reads pyflakes findings", async (context) => {
		const message = "pyflakes reported issue in this script: 1:7: undefined name 'x'";
		const [diagnostic] = await diagnose(context, "run: |\n  print(x)\n", {
			findings: [finding(message, 1, 1, 4, "pyflakes")],
		});
		assert.deepEqual(diagnostic.range, range(1, 8, 10));
		assert.equal(diagnostic.message, "undefined name 'x'");
		assert.equal(diagnostic.source, "pyflakes");
	});

	test("drops findings the server also reports", async (context) => {
		const untrusted = '"github.event.issue.title" is potentially untrusted.';
		const diagnostics = await diagnose(context, "a: bcd\ne: fgh\n", {
			// Covers the document, but only its first line counts.
			server: [{ range: range(0, 0, 6, 1), message: "server" }],
			findings: [finding("duplicate", 1, 4, 6), finding(untrusted, 1, 4, 6), finding("other", 2, 4, 6)],
		});
		assert.deepEqual(
			diagnostics.map(({ message }) => message),
			["server", untrusted, "other"],
		);
	});

	test("reports broken YAML once", async (context) => {
		const findings = [finding("could not parse as YAML: oops", 1, 0, 0, "syntax-check")];
		const server = [{ range: range(1, 0, 1), message: "server" }];
		assert.deepEqual(await diagnose(context, "a: [\n\n", { server, findings }), server);
	});

	test("only checks workflows", async (context) => {
		const findings = [finding("lint", 1, 1, 1)];
		assert.deepEqual(await diagnose(context, "a: b\n", { findings }, "file:///repo/action.yml"), []);
	});

	test("can be turned off", async (context) => {
		const findings = [finding("lint", 1, 1, 1)];
		assert.deepEqual(await diagnose(context, "a: b\n", { findings, options: { actionlint: false } }), []);
	});

	test("keeps the server's diagnostics if actionlint is missing", async (context) => {
		const server = [{ range: range(0, 0, 1), message: "server" }];
		const env = { ACTIONLINT_PATH: "/does/not/exist" };
		assert.deepEqual(await diagnose(context, "a: b\n", { server, env }), server);
	});

	test("checks the latest text once after several changes", async (context) => {
		const editor = start(context, { env: { ECHO_TEXT: "1" } });
		editor.open("a: 1\n");
		editor.change("a: 2\n");
		editor.change("a: 3\n");
		await sleep(SETTLE_MS);
		const messages = editor.published.flat().map(({ message }) => message);
		assert.deepEqual(messages, ["a: 3\n"]);
	});

	test("sends nothing for closed documents", async (context) => {
		const editor = start(context, { findings: [finding("lint", 1, 1, 1)] });
		editor.open("a: b\n");
		editor.close();
		await sleep(SETTLE_MS);
		assert.deepEqual(editor.published.flat(), []);
	});
});

describe("language server", { concurrency: true, timeout: 10_000 }, () => {
	test("gets the files it asks for", async (context) => {
		const editor = start(context, {});
		const file = path("fixtures/server.mjs");
		assert.equal(await editor.readFile(pathToFileURL(file).href), await readFile(file, "utf8"));
	});

	for (const uri of ["file:///does/not/exist.yml", "https://example.com/ci.yml", undefined]) {
		test(`gets null instead of ${uri}`, async (context) => {
			assert.equal(await start(context, {}).readFile(uri), null);
		});
	}

	test("completion edits end at the end of the line", async (context) => {
		const item = (textEdit) => ({ label: "x", textEdit });
		const response = [
			item({ newText: "x", range: range(1, 2, 7) }),
			item({ newText: "x", insert: range(0, 0, 9), replace: range(0, 0, 2) }),
			{ label: "no edit" },
		];
		const expected = [
			item({ newText: "x", range: range(1, 2, 2) }),
			item({ newText: "x", insert: range(0, 0, 3), replace: range(0, 0, 2) }),
			{ label: "no edit" },
		];
		for (const [result, clipped] of [
			[response, expected],
			[{ isIncomplete: false, items: response }, { isIncomplete: false, items: expected }],
		]) {
			const editor = start(context, { responses: { "textDocument/completion": result } });
			editor.open("on:\n  \n");
			assert.deepEqual(await editor.request("textDocument/completion"), clipped);
		}
	});

	test("links to $/ workflows point at the file", async (context) => {
		const links = [
			"file:///my%20repo/%24/.github/workflows/a.yml",
			"file:///other/%24/.github/workflows/a.yml",
			"https://github.com/actions/checkout",
		].map((target) => ({ target }));
		const editor = start(context, {
			responses: { "textDocument/documentLink": links },
			options: { repos: [{ workspaceUri: "file:///my%20repo/" }] },
		});
		const fixed = await editor.request("textDocument/documentLink");
		assert.deepEqual(fixed, [{ target: "file:///my%20repo/.github/workflows/a.yml" }, ...links.slice(1)]);
	});

	const contexts = "Available expression contexts: `github`";
	// Ranges as reported by @actions/languageserver 0.3.62.
	const hovers = [
		["a plain script", "- run: echo x\n", contexts, range(0, 7, 13), false],
		["a block script", "  run: |\n    echo x\n", contexts, range(0, 7, 0, 2), false],
		["a quoted script", '- "run": "echo x"\n', contexts, range(0, 9, 17), false],
		["a script with markup contents", "- run: x\n", { kind: "markdown", value: contexts }, range(0, 7, 8), false],
		["the run key", "- run: echo x\n", "Runs programs", range(0, 2, 5), true],
		["an expression in a script", "- run: ${{ github.sha }}\n", "The commit", range(0, 11, 21), true],
		["an input named run", "    run: x\n", `An input\n\n${contexts}`, range(0, 9, 10), true],
		["another value", "- name: x\n", contexts, range(0, 8, 9), true],
	];
	for (const [name, text, contents, position, kept] of hovers) {
		test(`${kept ? "keeps" : "drops"} the hover on ${name}`, async (context) => {
			const hover = { contents, range: position };
			const editor = start(context, { responses: { "textDocument/hover": hover } });
			editor.open(text);
			assert.deepEqual(await editor.request("textDocument/hover"), kept ? hover : null);
		});
	}

	test("other responses are passed through", async (context) => {
		const symbols = [{ name: "é" }];
		const editor = start(context, { responses: { "textDocument/documentSymbol": symbols } });
		assert.deepEqual(await editor.request("textDocument/documentSymbol"), symbols);
	});
});

describe("pinning actions", { concurrency: true, timeout: 10_000 }, () => {
	const SHA = "0123456789abcdef0123456789abcdef01234567";

	/** Starts a fake GitHub API that knows some refs. A token of "blocked" gets a 403. */
	async function startGitHub(context, onRequest = () => {}) {
		const requests = [];
		const api = createServer(async (request, response) => {
			const { authorization } = request.headers;
			requests.push([request.url, authorization]);
			await onRequest();
			const found = /^\/repos\/(o\/r|o\/r2)\/commits\/(v1|release\/v1|a%23b)$/.test(request.url);
			response.statusCode = authorization === "Bearer blocked" ? 403 : found ? 200 : 422;
			response.end(response.statusCode === 200 ? SHA : "{}");
		});
		await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
		context.after(() => api.close());
		return { requests, url: `http://127.0.0.1:${api.address().port}` };
	}

	function open(context, text, { url, token = "", actions = null } = {}) {
		const editor = start(context, {
			responses: { "textDocument/codeAction": actions },
			options: { gitHubApiUrl: url, sessionToken: token },
		});
		editor.open(text);
		const list = (range, only) => editor.request("textDocument/codeAction", { range, context: { diagnostics: [], only } });
		return { editor, list };
	}

	function apply(text, { documentChanges: [{ edits }] }) {
		const lines = text.split("\n");
		for (const { range, newText } of edits) {
			const line = lines[range.start.line];
			lines[range.start.line] = line.slice(0, range.start.character) + newText + line.slice(range.end.character);
		}
		return lines.join("\n");
	}

	const pinned = [
		["step", "- uses: o/r@v1", `- uses: o/r@${SHA} # v1`],
		["key after others", "  uses: o/r@v1", `  uses: o/r@${SHA} # v1`],
		["path", "- uses: o/r/.github/workflows/x.yml@v1", `- uses: o/r/.github/workflows/x.yml@${SHA} # v1`],
		["quotes", '- uses: "o/r@v1"', `- uses: "o/r@${SHA}" # v1`],
		["comment", "- uses: o/r@v1 # why", `- uses: o/r@${SHA} # v1 # why`],
		["ref with a slash", "- uses: o/r@release/v1", `- uses: o/r@${SHA} # release/v1`],
		["ref with a special character", "- uses: o/r@a#b", `- uses: o/r@${SHA} # a#b`],
		["CRLF", "- uses: o/r@v1\r", `- uses: o/r@${SHA} # v1\r`],
	];
	for (const [name, text, expected] of pinned) {
		test(`pins ${name}`, async (context) => {
			const { editor, list } = open(context, `${text}\n`, await startGitHub(context));
			const [action] = await list(range(0, 3, 3));
			assert.equal(action.edit, undefined);
			const { edit } = await editor.request("codeAction/resolve", action);
			assert.equal(apply(`${text}\n`, edit), `${expected}\n`);
		});
	}

	for (const uses of [`o/r@${SHA}`, "./.github/actions/x", "./x/y@v1", "$/x/y@v1", "docker://alpine:3", "docker://o/r@v1", "o/r", ""]) {
		test(`offers nothing for "${uses}"`, async (context) => {
			const { list } = open(context, `- uses: ${uses}\n`);
			assert.deepEqual(await list(range(0, 3, 3)), []);
		});
	}

	test("offers nothing where a comment would break the line", async (context) => {
		const { list } = open(context, "- { uses: o/r@v1, with: { a: b } }\n# uses: o/r@v1\n");
		assert.deepEqual(await list(range(0, 0, 0, 2)), []);
	});

	test("pins all selected actions and looks up each ref once", async (context) => {
		const github = await startGitHub(context);
		const text = "- uses: o/r@v1\n- run: x\n- uses: o/r/sub@v1\n- uses: o/r2@v1\n- uses: o/r@other\n";
		const { editor, list } = open(context, text, { ...github, token: "secret" });
		// The selection ends at the start of the last line, so it isn't included.
		const [action] = await list(range(0, 0, 0, 4));
		assert.equal(action.title, "Pin 3 actions to their commit SHAs");
		const { edit } = await editor.request("codeAction/resolve", action);
		assert.equal(
			apply(text, edit),
			`- uses: o/r@${SHA} # v1\n- run: x\n- uses: o/r/sub@${SHA} # v1\n- uses: o/r2@${SHA} # v1\n- uses: o/r@other\n`,
		);
		assert.deepEqual(github.requests.sort(), [
			["/repos/o/r/commits/v1", "Bearer secret"],
			["/repos/o/r2/commits/v1", "Bearer secret"],
		]);
	});

	test("looks nothing up before the action is picked", async (context) => {
		const github = await startGitHub(context);
		const { list } = open(context, "- uses: o/r@v1\n", github);
		await list(range(0, 3, 3));
		await sleep(200);
		assert.deepEqual(github.requests, []);
	});

	test("tries without the token if GitHub rejects it", async (context) => {
		const github = await startGitHub(context);
		const { editor, list } = open(context, "- uses: o/r@v1\n", { ...github, token: "blocked" });
		const { edit } = await editor.request("codeAction/resolve", (await list(range(0, 3, 3)))[0]);
		assert.equal(edit.documentChanges[0].edits.length, 1);
		assert.deepEqual(
			github.requests.map(([, authorization]) => authorization),
			["Bearer blocked", undefined],
		);
	});

	test("reports refs that don't exist", async (context) => {
		const { editor, list } = open(context, "- uses: o/r@nope\n", await startGitHub(context));
		const { result, error } = await editor.respond("codeAction/resolve", (await list(range(0, 3, 3)))[0]);
		assert.equal(result, undefined);
		assert.equal(error.message, "Couldn't find o/r@nope on GitHub");
	});

	test("reports that GitHub can't be reached", async (context) => {
		const { editor, list } = open(context, "- uses: o/r@v1\n", { url: "http://127.0.0.1:1" });
		const { error } = await editor.respond("codeAction/resolve", (await list(range(0, 3, 3)))[0]);
		assert.match(error.message, /^Couldn't reach GitHub to look up o\/r@v1: /);
	});

	test("edits the version of the document that it read", async (context) => {
		let editor;
		const github = await startGitHub(context, async () => {
			editor.change("# new\n- uses: o/r@v1\n", 8);
			await sleep(100);
		});
		const opened = open(context, "", github);
		editor = opened.editor;
		editor.change("- uses: o/r@v1\n", 7);
		const [action] = await opened.list(range(0, 3, 3));
		const { edit } = await editor.request("codeAction/resolve", action);
		assert.equal(edit.documentChanges[0].textDocument.version, 7);
		assert.equal(edit.documentChanges[0].edits[0].range.start.line, 0);
	});

	test("keeps the server's actions", async (context) => {
		const actions = [{ title: "Add missing input", kind: "quickfix", edit: {} }];
		const { editor, list } = open(context, "- uses: o/r@v1\n", { actions });
		assert.deepEqual(
			(await list(range(0, 3, 3))).map(({ title }) => title),
			["Add missing input", "Pin o/r@v1 to its commit SHA"],
		);
		const { title, edit } = await editor.request("codeAction/resolve", actions[0]);
		assert.deepEqual({ title, edit }, { title: "Add missing input", edit: {} });
	});

	test("only offers the requested kinds", async (context) => {
		const { list } = open(context, "- uses: o/r@v1\n");
		assert.deepEqual(await list(range(0, 3, 3), ["source.fixAll"]), []);
		assert.equal((await list(range(0, 3, 3), ["quickfix"])).length, 1);
	});

	test("tells the editor that actions can be resolved", async (context) => {
		const capabilities = { hoverProvider: true, codeActionProvider: { codeActionKinds: ["quickfix"] } };
		const editor = start(context, { responses: { initialize: { capabilities } } });
		assert.deepEqual((await editor.initialized).result.capabilities, {
			hoverProvider: true,
			codeActionProvider: { codeActionKinds: ["quickfix"], resolveProvider: true },
		});
	});
});
