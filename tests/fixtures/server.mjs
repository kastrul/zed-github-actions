// A language server that reports the diagnostics in `SERVER_DIAGNOSTICS` whenever
// a document changes.
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd === -1) return;
		const end = headerEnd + 4 + Number(/\d+/.exec(buffer.subarray(0, headerEnd))[0]);
		if (buffer.length < end) return;
		const { method, params } = JSON.parse(buffer.subarray(headerEnd + 4, end));
		buffer = buffer.subarray(end);
		if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
			const body = JSON.stringify({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: params.textDocument.uri,
					diagnostics: JSON.parse(process.env.SERVER_DIAGNOSTICS),
				},
			});
			process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
		}
	}
});
process.stdin.on("end", () => process.exit());
