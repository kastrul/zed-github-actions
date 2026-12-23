// A language server that reports the diagnostics in `SERVER_DIAGNOSTICS` whenever
// a document changes, and answers requests with the results in `RESPONSES`. On
// `test/readFile` it requests the file from the editor and sends the answer back as
// `test/file`.
const responses = JSON.parse(process.env.RESPONSES);
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd === -1) return;
		const end = headerEnd + 4 + Number(/\d+/.exec(buffer.subarray(0, headerEnd))[0]);
		if (buffer.length < end) return;
		const { id, method, params, result } = JSON.parse(buffer.subarray(headerEnd + 4, end));
		buffer = buffer.subarray(end);
		if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
			const diagnostics = JSON.parse(process.env.SERVER_DIAGNOSTICS);
			send({ method: "textDocument/publishDiagnostics", params: { uri: params.textDocument.uri, diagnostics } });
		} else if (method === "test/readFile") {
			send({ id: "read", method: "actions/readFile", params });
		} else if (id === "read") {
			send({ method: "test/file", params: { result } });
		} else if (method in responses) {
			send({ id, result: responses[method] });
		}
	}
});
process.stdin.on("end", () => process.exit());

function send(message) {
	const body = JSON.stringify({ jsonrpc: "2.0", ...message });
	process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
