// A subagent tool shaped like Claude Code's `Agent` and Codex's `spawn_agent`: the child is a fresh
// conversation in the same harness (the user's packages and settings, so mypi's guard and rules,
// AGENTS.md, skills, MCP, and the parent's model and thinking level), and the call returns only its
// final answer. The child runs in this process through Pi's SDK, as Claude Code's and Codex's do:
// it starts in tens of milliseconds and costs little memory, where a separate `pi` costs ~150 MB.
// Children cannot start children, and several calls in one message run in parallel (Pi runs sibling
// tool calls concurrently).
//
// The model-facing text was reviewed in two rounds by Claude Sonnet, Claude Fable, GPT and Gemini
// against Codex's, Claude Code's and DeepSeek Harness's own wording. Change it with the same care.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	getAgentDir,
	parseArgs,
	resolveCliModel,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { cliPath, slots } from "./agent-helpers.ts";

const TOOL = "agent";
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
// Children past this many wait for a slot.
const MAX_RUNNING = 4;

export const DESCRIPTION = `Start a subagent: a fresh agent with your instructions (AGENTS.md, skills), working directory and tools, but it cannot start subagents. It sees none of this conversation. The call blocks until the subagent finishes and returns only its final answer, which the user does not see: relay what matters.

Use it only when the user, AGENTS.md or a skill explicitly asks for subagents, delegation or parallel agents. A request for thoroughness or research is not such a request.

To run subagents in parallel, put the calls in one message. Subagents share your working tree with no isolation: give parallel subagents separate files to edit, and while they run, neither you nor they should stash, check out, reset or commit. Do not delegate anything you may not do yourself, and say the user asked for something only if the user did. Before relying on an answer, verify what matters (for example, read the diff or run the tests); repeat the work only to settle a doubt.`;

// Appended to the child's system prompt guidelines.
export const CHILD_NOTE =
	"You are a subagent: another agent, not the user, gave you this task, and your final answer goes back to it. Where your rules require that the user asked (for example, before deleting or discarding work), act only if the task says the user asked; otherwise skip that step and report it. Other agents may be editing this working tree: do not revert, stash, discard or overwrite changes you did not make. You cannot ask questions: decide minor points yourself and state them; if the way forward is destructive, irreversible or unclear, stop and report. Background tasks you start stop when you finish. End with a self-contained report: what you did, what you found, which files you changed, and anything left undone or uncertain.";

const Params = Type.Object({
	description: Type.String({ description: "A short (3-5 word) label for the task, shown to the user." }),
	prompt: Type.String({
		description:
			"The complete task. State the goal, the relevant files and facts, whether it may change files, what the user explicitly asked for or ruled out, and what its answer should contain.",
	}),
	model: Type.Optional(
		Type.String({
			description:
				"Model as provider/model. Omit to use your own; set it only when the user, AGENTS.md or a skill asks for a specific model.",
		}),
	),
	thinking: Type.Optional(
		StringEnum(THINKING, {
			description: "Thinking level. Omit to use your own; set it only when the user, AGENTS.md or a skill asks for one.",
		}),
	),
});

// Pi's CLI adds these built-in extensions itself; SDK sessions do not. As `builtin` entries they
// follow the user's settings, which can disable each one. (Pi's llama.cpp provider extension is not
// exported, so a parent on a llama.cpp model cannot pass it to a child.)
const BUILTINS = [
	{ name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
	{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
	{ name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true },
];

// The resource options Pi's CLI derives from its flags (main.js), so a child of `pi -e x --no-mcp`
// loads what its parent loaded. A child runs in the parent's process, so these are the parent's flags.
function cliResourceOptions() {
	const args = parseArgs(process.argv.slice(2));
	const paths = (values?: string[]) => values?.map((value) => cliPath(value));
	return {
		flagValues: args.unknownFlags,
		loader: {
			additionalExtensionPaths: paths(args.extensions),
			additionalSkillPaths: paths(args.skills),
			additionalPromptTemplatePaths: paths(args.promptTemplates),
			additionalThemePaths: paths(args.themes),
			noExtensions: args.noExtensions,
			disabledBuiltinExtensions: args.noMcp ? ["mcp"] : undefined,
			noSkills: args.noSkills,
			noPromptTemplates: args.noPromptTemplates,
			noContextFiles: args.noContextFiles,
			systemPrompt: args.systemPrompt,
			appendSystemPrompt: args.appendSystemPrompt,
		},
	};
}

function text(message: any): string {
	return message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("").trim();
}

const STOPPED = "Subagent stopped: the run was interrupted. It may have changed files.";
const stopped = (): never => {
	throw new Error(STOPPED);
};

export default function (pi: ExtensionAPI) {
	const queue = slots(MAX_RUNNING);

	pi.registerTool({
		name: TOOL,
		label: "Agent",
		description: DESCRIPTION,
		parameters: Params,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const status = (line: string) => onUpdate?.({ content: [{ type: "text", text: `${params.description}: ${line}` }], details: {} });
			status("waiting");
			// MCP tools are left out: one `mcp__` name in an allowlist makes Pi drop every other MCP tool,
			// so the child's MCP follows the settings and `--no-mcp` instead.
			const tools = pi.getActiveTools().filter((name) => name !== TOOL && !name.startsWith("mcp__"));
			return queue(signal, () => run(params, tools, signal, status, ctx), stopped);
		},
	});
}

async function run(params: any, tools: string[], signal: AbortSignal | undefined, status: (line: string) => void, ctx: any) {
	let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
	let abort: (() => void) | undefined;
	let started = false;
	try {
		if (signal?.aborted) stopped();
		const cwd = ctx.cwd;
		const agentDir = getAgentDir();
		const cli = cliResourceOptions();
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() }),
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: cli.flagValues,
			resourceLoaderOptions: {
				...cli.loader,
				extensionFactories: [
					...BUILTINS,
					(child: ExtensionAPI) => {
						child.on("before_agent_start", (event) => {
							event.systemPromptOptions.promptGuidelines.push(CHILD_NOTE);
						});
					},
				],
			},
		});
		let model = ctx.model;
		let thinkingLevel = params.thinking ?? ctx.thinkingLevel;
		if (params.model) {
			const resolved = resolveCliModel({ cliModel: params.model, modelRuntime: services.modelRuntime });
			if (resolved.error || !resolved.model) throw new Error(resolved.error ?? `unknown model ${params.model}`);
			model = resolved.model;
			thinkingLevel = params.thinking ?? resolved.thinkingLevel ?? thinkingLevel;
		}
		// The runtime gives the child the CLI's lifecycle: dispose() aborts it, emits session_shutdown
		// (so MCP servers, timers and background tasks stop) and waits for credential writes.
		runtime = await createAgentSessionRuntime(
			async (options) => ({
				...(await createAgentSessionFromServices({
					services,
					sessionManager: options.sessionManager,
					sessionStartEvent: options.sessionStartEvent,
					model,
					thinkingLevel,
					// The parent's active tools, so `--tools` and runtime narrowing carry over.
					tools,
					excludeTools: [TOOL],
				})),
				services,
				diagnostics: services.diagnostics,
			}),
			{ cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
		);
		const session = runtime.session;
		abort = () => void session.abort();
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) stopped();
		await session.bindExtensions({ mode: "print" });
		session.subscribe((event: any) => {
			if (event.type === "tool_execution_start") status(event.toolName);
		});
		if (signal?.aborted) stopped();
		status("running");
		started = true;
		await session.prompt(params.prompt);
		const last = [...session.messages].reverse().find((message: any) => message.role === "assistant") as any;
		if (signal?.aborted || last?.stopReason === "aborted") stopped();
		if (last?.stopReason === "error") throw new Error(last.errorMessage ?? "the model request failed");
		const answer = last ? text(last) : "";
		return {
			content: [{ type: "text" as const, text: answer || "The subagent ended without a final answer. It may have changed files." }],
			details: {},
		};
	} catch (error) {
		if (signal?.aborted || (error instanceof Error && error.message === STOPPED)) stopped();
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(started ? `Subagent failed: ${message}. It may have changed files.` : `Subagent could not start: ${message}.`);
	} finally {
		if (abort) signal?.removeEventListener("abort", abort);
		// A failing shutdown must not replace the child's result or error.
		await runtime?.dispose().catch(() => {});
	}
}
