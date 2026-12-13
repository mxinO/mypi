// goal_update through Pi itself, driven by a scripted model (tests/helpers/fake-model.mjs): the tool
// list a request carries never changes across a goal, and without a goal the tool refuses.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { goalTexts } from "../extensions/goal-core.ts";
import { fakeModel, lastToolResult } from "./helpers/fake-model.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";
import { toolCalls } from "./helpers/pi-rpc.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

const toolNames = (request) => (request.tools ?? []).map((tool) => tool.function?.name ?? tool.name).sort();

test("goal_update is offered in every request, goal or not, and refuses without a goal", async () => {
	const model = await fakeModel([
		// Before any goal: the call is refused.
		() => ({ tool: "goal_update", args: { status: "complete", summary: "nothing" } }),
		() => ({ text: "no goal yet" }),
		// The goal's first turn: mark it complete.
		() => ({ tool: "goal_update", args: { status: "complete", summary: "done, checked" } }),
		() => ({ text: "goal done" }),
		// After the goal: still offered.
		() => ({ text: "after" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);

	const first = toolCalls(await pi.prompt("hi", 60_000));
	assert.deepEqual(first.map((call) => [call.name, call.isError]), [["goal_update", true]]);
	assert.equal(lastToolResult(model.requests[1]), goalTexts.noGoal);

	// RPC: setting the goal starts no run; the next prompt carries it.
	await pi.request({ type: "prompt", message: "/goal write the report" });
	const during = toolCalls(await pi.prompt("go", 60_000));
	assert.deepEqual(during.map((call) => [call.name, call.isError]), [["goal_update", false]]);
	assert.equal(lastToolResult(model.requests[3]), goalTexts.marked("complete"), "the goal was completed");
	await pi.prompt("thanks", 60_000);

	assert.equal(model.requests.length, 5);
	const tools = model.requests.map(toolNames);
	assert.ok(tools[0].includes("goal_update"));
	for (const each of tools) assert.deepEqual(each, tools[0], "the tool list never changed");
	assert.deepEqual(
		model.requests.map((request) => JSON.stringify(request.tools)),
		Array(5).fill(JSON.stringify(model.requests[0].tools)),
		"tool declarations are byte-identical, so the cached prefix holds",
	);
});
