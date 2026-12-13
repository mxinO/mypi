// A scripted model for offline end-to-end tests: an OpenAI-compatible chat completions server on
// 127.0.0.1 that answers each request with the next step of a script (a tool call or text), and keeps
// every request so a test can check what Pi sent.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

/**
 * Starts the server. `steps` are functions of the request body returning `{ tool, args }` or
 * `{ text }`; after the last, the model answers "done". `install(agent)` points an agent dir at it.
 */
export async function fakeModel(steps) {
	const requests = [];
	let next = 0;
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const request = JSON.parse(body || "{}");
			requests.push(request);
			const step = steps[next++]?.(request) ?? { text: "done" };
			const delta = step.tool
				? { role: "assistant", tool_calls: [{ index: 0, id: `call_${next}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
				: { role: "assistant", content: step.text };
			const chunk = (choice) => `data: ${JSON.stringify({ id: `r${next}`, object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(chunk({ delta, finish_reason: null }) + chunk({ delta: {}, finish_reason: step.tool ? "tool_calls" : "stop" }) + "data: [DONE]\n\n");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	return {
		requests,
		install(agent) {
			const models = { providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "none", models: [{ id: "fake", contextWindow: 100000, maxTokens: 1000 }] } } };
			writeFileSync(join(agent.agentDir, "models.json"), JSON.stringify(models));
			writeFileSync(join(agent.agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/** The text of the last tool result in a request. */
export function lastToolResult(request) {
	const message = request.messages.findLast((each) => each.role === "tool");
	return typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
}
