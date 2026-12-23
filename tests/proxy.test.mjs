// Runs the proxy between a fake editor, a fake language server and a fake actionlint.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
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
	notify("initialize", { initializationOptions: options });
	return {
		published,
		open: (text, uri = WORKFLOW) => notify("textDocument/didOpen", { textDocument: { uri, text } }),
		change: (text) =>
			notify("textDocument/didChange", { textDocument: { uri: WORKFLOW }, contentChanges: [{ text }] }),
		request: async (method) => {
			const response = receive(1);
			send({ id: 1, method, params: { textDocument: { uri: WORKFLOW } } });
			return (await response).result;
		},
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

	test("other responses are passed through", async (context) => {
		const hover = { contents: "é" };
		const editor = start(context, { responses: { "textDocument/hover": hover } });
		assert.deepEqual(await editor.request("textDocument/hover"), hover);
	});
});
