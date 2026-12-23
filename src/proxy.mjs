// Sits between Zed and the language server and works around differences
// between Zed and VS Code, the editor the server is written for:
// - It answers the server's custom `actions/readFile` request, which Zed doesn't
//   implement. The server uses it to read local reusable workflows
//   (`uses: ./...` and `uses: $/...`).
// - It clips completion edits that reach past the end of the line. On a blank
//   line the server completes a placeholder key it inserted into its own copy of
//   the document, so the edit covers text that doesn't exist. VS Code clips such
//   edits; Zed drops the completion.
// - It fixes links to `uses: $/...` workflows. The server joins the raw `$/...`
//   reference onto the workspace URI, so the link points into a `$` directory.
// - It drops the hovers on `run:` scripts. They only list the available contexts,
//   and cover the script while it's being edited.
//
// It also adds two features:
// - It runs actionlint on workflows, if the `ACTIONLINT_PATH` environment variable
//   is set, and adds the findings to the server's diagnostics.
// - It offers a code action that pins the actions in `uses:` to commit SHAs.
//
// Usage: node proxy.mjs <server> [args...]
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const server = spawn(process.execPath, process.argv.slice(2), {
	stdio: ["pipe", "pipe", "inherit"],
});
server.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
server.on("error", (error) => {
	console.error(`Failed to start language server: ${error.message}`);
	process.exit(1);
});

// The server uses full document sync, so every change carries the whole text.
const documents = new Map();
// URI -> version of that text.
const versions = new Map();
// `workspaceUri`s from the `repos` initialization option.
let workspaces = [];
// Id -> request, for the requests whose responses need fixing.
const requests = new Map();
// Where to look up commits, from the server's initialization options.
let github = {};

// Off if actionlint isn't installed, or with `"actionlint": false` in the
// initialization options.
let actionlint = process.env.ACTIONLINT_PATH;
const LINT_DELAY_MS = 200;
const LOOKUP_TIMEOUT_MS = 10_000;
// URI -> { abort } of the scheduled or running actionlint process.
const lintRuns = new Map();
// URI -> diagnostics. LSP diagnostics replace all earlier ones of the document, so
// the last ones from both sources are kept and always sent together.
const serverDiagnostics = new Map();
const lintDiagnostics = new Map();

// Zed -> server: forward each message whole, so responses written by the
// proxy are never spliced into the middle of one.
readMessages(process.stdin, (frame, body) => {
	const { id, method, params } = JSON.parse(body);
	if (method === "initialize") {
		workspaces = (params.initializationOptions?.repos ?? []).map((repo) => repo.workspaceUri);
		if (params.initializationOptions?.actionlint === false) actionlint = undefined;
		github = {
			url: (params.initializationOptions?.gitHubApiUrl || "https://api.github.com").replace(/\/+$/, ""),
			token: params.initializationOptions?.sessionToken,
		};
		requests.set(id, { method, params });
	} else if (method === "textDocument/didOpen") {
		documents.set(params.textDocument.uri, params.textDocument.text);
		versions.set(params.textDocument.uri, params.textDocument.version);
		scheduleLint(params.textDocument.uri);
	} else if (method === "textDocument/didChange") {
		const text = params.contentChanges.at(-1)?.text;
		if (text !== undefined) {
			documents.set(params.textDocument.uri, text);
			versions.set(params.textDocument.uri, params.textDocument.version);
			scheduleLint(params.textDocument.uri);
		}
	} else if (method === "textDocument/didClose") {
		const { uri } = params.textDocument;
		lintRuns.get(uri)?.abort();
		for (const map of [documents, versions, lintRuns, serverDiagnostics, lintDiagnostics]) map.delete(uri);
	} else if (method === "codeAction/resolve") {
		// The server doesn't implement this request.
		resolveCodeAction(id, params);
		return;
	} else if (method in responseFixes) {
		requests.set(id, { method, params });
	}
	server.stdin.write(frame);
});
process.stdin.on("end", () => server.stdin.end());

// Method -> function that returns the fixed result of a request.
const responseFixes = {
	initialize(result) {
		const provider = result?.capabilities?.codeActionProvider;
		if (provider) result.capabilities.codeActionProvider = { ...provider, resolveProvider: true };
		return result;
	},
	"textDocument/completion"(result, { textDocument }) {
		clipCompletionEdits(result, documents.get(textDocument.uri));
		return result;
	},
	"textDocument/documentLink"(result) {
		fixDocumentLinks(result);
		return result;
	},
	"textDocument/hover"(result, { textDocument }) {
		return isScriptHover(result, documents.get(textDocument.uri)) ? null : result;
	},
	"textDocument/codeAction"(result, params) {
		return [...(result ?? []), ...pinActions(params)];
	},
};

// Server -> Zed: answer `actions/readFile`, fix the responses above, forward
// everything else.
readMessages(server.stdout, (frame, body) => {
	const message = JSON.parse(body);
	const request = message.method === undefined && requests.get(message.id);
	if (message.method === "actions/readFile" && message.id !== undefined) {
		respond(message.id, message.params?.path);
	} else if (message.method === "textDocument/publishDiagnostics" && documents.has(message.params.uri)) {
		serverDiagnostics.set(message.params.uri, message.params.diagnostics);
		publishDiagnostics(message.params.uri);
	} else if (request) {
		requests.delete(message.id);
		if (!message.error) message.result = responseFixes[request.method](message.result, request.params);
		send(process.stdout, message);
	} else {
		process.stdout.write(frame);
	}
});

function clipCompletionEdits(result, text) {
	const lines = text?.split(/\r?\n/);
	const items = Array.isArray(result) ? result : result?.items;
	if (!lines || !items) return;
	for (const { textEdit } of items) {
		for (const range of [textEdit?.range, textEdit?.insert, textEdit?.replace]) {
			for (const position of range ? [range.start, range.end] : []) {
				const length = lines[position.line]?.length;
				if (length !== undefined) position.character = Math.min(position.character, length);
			}
		}
	}
}

function fixDocumentLinks(links) {
	const decode = (uri) => {
		try {
			return decodeURIComponent(uri);
		} catch {
			return uri;
		}
	};
	const roots = workspaces.map(decode);
	for (const link of links ?? []) {
		// `$` is encoded as `%24`. Compare decoded URIs, because the server's
		// vscode-uri may encode other characters differently from Zed.
		for (let index = link.target?.indexOf("/%24/") ?? -1; index !== -1; index = link.target.indexOf("/%24/", index + 1)) {
			if (roots.includes(decode(link.target.slice(0, index + 1)))) {
				link.target = link.target.slice(0, index + 1) + link.target.slice(index + "/%24/".length);
				break;
			}
		}
	}
}

/**
 * Checks if a hover covers a whole `run:` script. Hovers on expressions in a script
 * have a smaller range. Values of other keys named `run`, such as an action's input,
 * may have a description, which comes before the list of contexts.
 */
function isScriptHover(hover, text) {
	const contents = hover?.contents?.value ?? hover?.contents;
	if (!hover?.range || typeof contents !== "string" || !contents.trimStart().startsWith("Available expression")) {
		return false;
	}
	const { line, character } = hover.range.start;
	const before = text?.split(/\r?\n/)[line]?.slice(0, character);
	return /^\s*(?:-\s+)?(["']?)run\1\s*:\s+$/.test(before ?? "");
}

/** Offers to pin the actions and reusable workflows on the lines of the range. */
function pinActions({ textDocument: { uri }, range, context }) {
	const kind = "quickfix";
	if (context?.only && !context.only.some((only) => only === "" || only === kind)) return [];
	const found = findUnpinned(uri, range);
	if (found.length === 0) return [];
	const title =
		found.length === 1
			? `Pin ${found[0].name}@${found[0].ref} to its commit SHA`
			: `Pin ${found.length} actions to their commit SHAs`;
	// The commits are only looked up in `codeAction/resolve`, once the user picks the
	// action. Zed asks for code actions whenever the cursor moves.
	return [{ title, kind, data: { pin: { uri, range } } }];
}

/** Finds `uses: owner/repo/path@ref`, unless the ref is a commit SHA already. */
function findUnpinned(uri, { start, end }) {
	const lines = documents.get(uri)?.split(/\r?\n/) ?? [];
	// A selection of whole lines ends at the start of the next line.
	const last = end.line > start.line && end.character === 0 ? end.line - 1 : end.line;
	const found = [];
	for (let line = start.line; line <= Math.min(last, lines.length - 1); line++) {
		const match =
			/^\s*(?:-\s+)?uses:\s+(["']?)((\w[\w.-]*\/[\w.-]+)(?:\/[^\s@"']+)?)@([^\s"']+)\1(?=\s*$|\s+#)/.exec(lines[line]);
		if (!match || /^[0-9a-f]{40}$/i.test(match[4])) continue;
		const [{ length }, quote, name, repo, ref] = match;
		found.push({ line, start: length - quote.length - ref.length, end: length, quote, name, repo, ref });
	}
	return found;
}

async function resolveCodeAction(id, action) {
	const response = { jsonrpc: "2.0", id };
	try {
		const pin = action.data?.pin;
		response.result = pin ? { ...action, edit: await pinEdit(pin) } : action;
	} catch (error) {
		// Zed shows the message to the user.
		response.error = { code: -32803, message: error.message };
	}
	send(process.stdout, response);
}

async function pinEdit({ uri, range }) {
	// The document may change during the lookup. With the version, Zed applies the
	// edits to the text they were made for.
	const version = versions.get(uri) ?? null;
	const lookups = new Map();
	const edits = await Promise.all(
		findUnpinned(uri, range).map(async ({ line, start, end, quote, repo, ref }) => {
			const key = `${repo}@${ref}`;
			if (!lookups.has(key)) lookups.set(key, commitSha(repo, ref));
			return {
				range: { start: { line, character: start }, end: { line, character: end } },
				// Dependabot and Renovate read the version from the comment and update it.
				newText: `${await lookups.get(key)}${quote} # ${ref}`,
			};
		}),
	);
	return { documentChanges: [{ textDocument: { uri, version }, edits }] };
}

/** Asks GitHub for the commit of a tag or branch. */
async function commitSha(repo, ref) {
	const url = `${github.url}/repos/${repo}/commits/${ref.split("/").map(encodeURIComponent).join("/")}`;
	let status;
	// Organizations can block a token from their public repositories, so try again
	// without it.
	for (const token of github.token ? [github.token, undefined] : [undefined]) {
		const response = await fetch(url, {
			headers: {
				Accept: "application/vnd.github.sha",
				"User-Agent": "zed-github-actions",
				...(token && { Authorization: `Bearer ${token}` }),
			},
			signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
		}).catch((error) => {
			throw new Error(`Couldn't reach GitHub to look up ${repo}@${ref}: ${error.cause?.message ?? error.message}`);
		});
		const body = (await response.text()).trim();
		if (response.ok && /^[0-9a-f]{40}$/.test(body)) return body;
		status ??= response.status;
	}
	throw new Error(
		status === 404 || status === 422
			? `Couldn't find ${repo}@${ref} on GitHub`
			: `Couldn't look up ${repo}@${ref}: GitHub answered with status ${status}`,
	);
}

async function respond(id, uri) {
	let result = null;
	try {
		result = await readFile(filePath(uri), "utf8");
	} catch {
		// The server reports a missing file (`null`) as "Unable to find reusable workflow".
	}
	send(server.stdin, { jsonrpc: "2.0", id, result });
}

/** Converts a `file:` URI to a path, and throws on any other URI. */
function filePath(uri) {
	// vscode-uri encodes the drive colon on Windows (`file:///c%3A/...`).
	return fileURLToPath(uri.replace(/^file:\/\/\/([a-z])%3A/i, "file:///$1:"));
}

/** Runs actionlint once the document hasn't changed for a moment. */
function scheduleLint(uri) {
	// actionlint only checks workflows, not `action.yml`.
	if (!actionlint || !/^file:.*\/\.github\/workflows\/[^/]+\.ya?ml$/.test(uri)) return;
	lintRuns.get(uri)?.abort();
	let child;
	const timer = setTimeout(() => {
		child = runActionlint(uri, documents.get(uri), (diagnostics) => {
			if (lintRuns.get(uri) !== run) return;
			lintDiagnostics.set(uri, diagnostics);
			// Otherwise they're sent along with the server's first diagnostics.
			if (serverDiagnostics.has(uri)) publishDiagnostics(uri);
		});
	}, LINT_DELAY_MS);
	const run = {
		abort() {
			clearTimeout(timer);
			child?.kill();
		},
	};
	lintRuns.set(uri, run);
}

function runActionlint(uri, text, onDiagnostics) {
	// The absolute path lets actionlint find the repository's `actionlint.yaml` and
	// local reusable workflows.
	const child = spawn(actionlint, ["-format", "{{json .}}", "-stdin-filename", filePath(uri), "-"]);
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
	child.on("error", (error) => console.error(`Failed to run actionlint: ${error.message}`));
	child.on("close", (code) => {
		if (code === 0 || code === 1) {
			// 1 means that there are findings.
			const lines = text.split(/\r?\n/);
			onDiagnostics(JSON.parse(stdout || "[]").map((finding) => lintDiagnostic(finding, lines)));
		} else if (code > 1) {
			console.error(`actionlint exited with code ${code}: ${stderr.trim()}`);
		}
	});
	// actionlint may exit before it reads everything.
	child.stdin.on("error", () => {});
	child.stdin.end(text);
	return child;
}

const SEVERITIES = { error: 1, warning: 2, info: 3, style: 4 };

function lintDiagnostic({ message, kind, line, column, end_column }, lines) {
	// Lines and columns are 1-based, and `end_column` is inclusive.
	const diagnostic = {
		range:
			(kind === "expression" && blockExpressionRange(lines, line - 1, column - 1)) ||
			lintRange(lines, line - 1, column - 1, end_column),
		severity: isUntrustedInput(message) ? SEVERITIES.warning : SEVERITIES.error,
		code: kind,
		source: "actionlint",
		message,
	};
	const script =
		/^(?:shellcheck|pyflakes) reported issue in this script: (?:(SC\d+):(\w+):)?(\d+):(\d+):? (.*)$/s.exec(message);
	if (script) {
		const [, code, severity, scriptLine, scriptColumn, text] = script;
		diagnostic.message = text;
		diagnostic.severity = SEVERITIES[severity] ?? SEVERITIES.warning;
		if (code) {
			diagnostic.code = code;
			diagnostic.source = "shellcheck";
			diagnostic.codeDescription = { href: `https://www.shellcheck.net/wiki/${code}` };
		} else {
			diagnostic.source = "pyflakes";
		}
		diagnostic.range = scriptRange(lines, line - 1, column - 1, scriptLine - 1, scriptColumn - 1) ?? diagnostic.range;
	}
	return diagnostic;
}

/**
 * Finds a position of a script in the workflow. actionlint reports all findings in
 * a script at its `run:` key. Returns `undefined` if the YAML style changes the
 * script's lines or columns, as `>` and quotes do.
 */
function scriptRange(lines, runLine, runColumn, scriptLine, scriptColumn) {
	const run = lines[runLine]?.slice(runColumn) ?? "";
	if (/^run:\s*\|[+-]?\s*(?:#.*)?$/.test(run)) {
		return lintRange(lines, runLine + 1 + scriptLine, blockIndent(lines, runLine) + scriptColumn);
	}
	const plain = /^run:\s+(?=[^\s"'|>&*!#])/.exec(run);
	if (plain && scriptLine === 0) {
		return lintRange(lines, runLine, runColumn + plain[0].length + scriptColumn);
	}
}

/**
 * Finds an expression inside a block scalar. actionlint reports it on the line of
 * the `|` or `>`, at the column of that character plus the expression's offset in
 * the block's text, in bytes. Returns `undefined` outside of block scalars.
 */
function blockExpressionRange(lines, line, column) {
	const indicator = /(?<=[:-]\s+)[|>][+-]?\s*(?:#.*)?$/.exec(lines[line] ?? "");
	if (!indicator || column <= indicator.index) return;
	// Folding changes the offsets, so only point at the block.
	if (indicator[0][0] === ">") return lintRange(lines, line, indicator.index);
	const indent = blockIndent(lines, line);
	let offset = column - indicator.index;
	for (let index = line + 1; index < lines.length; index++) {
		const content = Buffer.from(lines[index].slice(indent));
		if (offset <= content.length) {
			return lintRange(lines, index, indent + content.subarray(0, offset).toString().length);
		}
		offset -= content.length + 1;
	}
}

/** Returns the indentation of the block scalar that starts on `line`. */
function blockIndent(lines, line) {
	const first = lines.slice(line + 1).find((text) => text.trim() !== "");
	return /^ */.exec(first ?? "")[0].length;
}

/** Builds a range inside the line. Without an end, it covers the word at `start`. */
function lintRange(lines, line, start, end) {
	line = Math.min(Math.max(line, 0), lines.length - 1);
	const length = lines[line].length;
	start = Math.min(Math.max(start, 0), length);
	end ??= start + (/^\S+/.exec(lines[line].slice(start))?.[0].length ?? 0);
	return {
		start: { line, character: start },
		end: { line, character: Math.min(Math.max(end, start), length) },
	};
}

function isUntrustedInput(message) {
	return message.includes("is potentially untrusted");
}

function publishDiagnostics(uri) {
	const server = serverDiagnostics.get(uri) ?? [];
	const lint = (lintDiagnostics.get(uri) ?? []).filter((diagnostic) => !isDuplicate(diagnostic, server));
	send(process.stdout, {
		jsonrpc: "2.0",
		method: "textDocument/publishDiagnostics",
		params: { uri, diagnostics: [...server, ...lint] },
	});
}

/**
 * Both tools check the workflow's structure and expressions, in different words.
 * Only actionlint checks scripts and untrusted inputs.
 */
function isDuplicate({ source, message, range }, server) {
	if (source !== "actionlint" || isUntrustedInput(message)) return false;
	// The tools may report broken YAML on different lines.
	if (message.startsWith("could not parse as YAML")) return server.length > 0;
	return server.some(({ range: { start, end } }) => {
		// Some of the server's ranges cover a whole job. Only compare their first line,
		// so they don't hide everything else in the job.
		const endCharacter = end.line === start.line ? end.character : Infinity;
		return (
			start.line === range.start.line &&
			start.character <= range.end.character &&
			range.start.character <= endCharacter
		);
	});
}

function send(stream, message) {
	const body = JSON.stringify(message);
	stream.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

/** Splits an LSP byte stream into messages and calls `onMessage(frame, body)` for each. */
function readMessages(stream, onMessage) {
	let buffer = Buffer.alloc(0);
	stream.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const headerEnd = buffer.indexOf("\r\n\r\n");
			if (headerEnd === -1) return;
			const length = Number(/content-length: *(\d+)/i.exec(buffer.subarray(0, headerEnd))?.[1]);
			const end = headerEnd + 4 + length;
			if (Number.isNaN(length) || buffer.length < end) return;
			onMessage(buffer.subarray(0, end), buffer.subarray(headerEnd + 4, end).toString("utf8"));
			buffer = buffer.subarray(end);
		}
	});
}
