#!/usr/bin/env node
// Prints the findings in `FINDINGS`, plus one with the text it was given if
// `ECHO_TEXT` is set.
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => (text += chunk));
process.stdin.on("end", () => {
	const findings = JSON.parse(process.env.FINDINGS);
	if (process.env.ECHO_TEXT) findings.push({ message: text, kind: "echo", line: 1, column: 1, end_column: 1 });
	console.log(JSON.stringify(findings));
	process.exitCode = findings.length > 0 ? 1 : 0;
});
