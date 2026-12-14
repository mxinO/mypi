// mypi's web tools, as Claude Code's WebSearch and WebFetch: `web_search` asks an OpenAI Responses
// endpoint with its hosted `web_search` tool (one call per query), and `web_fetch` reads a public page
// or PDF as markdown, optionally answering a question from it. Pi-free work is in web-core.ts and
// web-net.ts.
//
// Settings (`mypi.web` in Pi's global settings.json, never a project's: a cloned repository must not
// choose where the key goes): `endpoint` (the Responses base URL), `model`, `answerModel` (web_fetch's
// prompt answers; default `model`), `authProvider` (the Pi provider whose API key is sent), and
// `allowedDomains` / `blockedDomains` for web_fetch. mypi ships no endpoint or model: the user sets
// them. The key is read through Pi at each call and sent only to `endpoint`.
//
// The model-facing text was reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with
// the same care.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { outputDir } from "./shell.ts";
import {
	answerOf,
	answerRequest,
	answerResult,
	decode,
	FETCH_DESCRIPTION,
	formatSearch,
	SEARCH_HEADER,
	htmlToMarkdown,
	MAX_QUERIES,
	PREVIEW_CHARS,
	pageKind,
	pageResult,
	pdfToMarkdown,
	SEARCH_DESCRIPTION,
	type SearchResult,
	searchRequest,
	searchResultOf,
	strings,
	webParams,
	webService,
	webSettings,
} from "./web-core.ts";
import { fetchPage, postResponses, reasonOf } from "./web-net.ts";

const PARALLEL = 3;

/** The API key and headers of the configured provider, through Pi (auth.json, environment, a key command, models.json). */
async function keyOf(ctx: ExtensionContext, provider: string): Promise<{ key: string; headers?: Record<string, string> }> {
	const model = ctx.modelRegistry.getAll().find((each) => each.provider === provider);
	if (!model) throw new Error(`Web tools need an API key for the "${provider}" provider, but Pi has no model of that provider. Tell the user; do not look for a key.`);
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok || !auth.apiKey) throw new Error(`Web tools need an API key for the "${provider}" provider, and Pi has none. Tell the user; do not look for a key.`);
	// A null value removes a header in Pi's own requests; here there is nothing to remove.
	const headers = Object.fromEntries(Object.entries(auth.headers ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
	return { key: auth.apiKey, headers };
}

/** Runs `work` on each item, at most `limit` at a time, keeping the order. */
async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await work(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

const SearchParams = Type.Object({
	queries: Type.Array(Type.String(), { minItems: 1, maxItems: MAX_QUERIES, description: webParams.queries }),
	allowed_domains: Type.Optional(Type.Array(Type.String(), { description: webParams.allowed })),
	blocked_domains: Type.Optional(Type.Array(Type.String(), { description: webParams.blocked })),
});
const FetchParams = Type.Object({
	url: Type.String({ description: webParams.url }),
	prompt: Type.Optional(Type.String({ description: webParams.prompt })),
});

export default function (pi: ExtensionAPI) {
	let saved = 0;
	const text = (body: string, details: object = {}) => ({ content: [{ type: "text" as const, text: body }], details });

	pi.registerTool({
		name: "web_search",
		label: "Web search",
		description: SEARCH_DESCRIPTION,
		parameters: SearchParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const settings = webService(webSettings(join(getAgentDir(), "settings.json")), "search");
			const queries = [...new Set(params.queries.map((query) => query.trim()).filter(Boolean))].slice(0, MAX_QUERIES);
			if (queries.length === 0) throw new Error("Give at least one non-empty query.");
			const { key, headers } = await keyOf(ctx, settings.authProvider);
			const results = await pool(queries, PARALLEL, async (query): Promise<SearchResult | { error: string }> => {
				try {
					const body = searchRequest(settings.model, query, strings(params.allowed_domains), strings(params.blocked_domains));
					return searchResultOf(await postResponses(body, { endpoint: settings.endpoint, key, headers, signal }));
				} catch (error) {
					return { error: reasonOf(error) };
				}
			});
			if (signal?.aborted) throw new Error("The search was stopped.");
			if (results.every((result) => "error" in result)) {
				throw new Error(queries.map((query, index) => formatSearch(query, results[index])).join("\n\n"));
			}
			return text(`${SEARCH_HEADER}\n\n${queries.map((query, index) => formatSearch(query, results[index])).join("\n\n")}`, {
				sources: results.flatMap((result) => ("error" in result ? [] : result.sources.map((source) => source.url))),
			});
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web fetch",
		description: FETCH_DESCRIPTION,
		parameters: FetchParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const settings = webSettings(join(getAgentDir(), "settings.json"));
			const question = params.prompt?.trim();
			// Read the key first, so a missing one fails before the page is fetched.
			// Only an answer needs the service; a plain fetch works without any setup.
			const service = question ? webService(settings, "answer") : undefined;
			const auth = service ? await keyOf(ctx, service.authProvider) : undefined;
			const page = await fetchPage(params.url.trim(), { signal, allowedDomains: settings.allowedDomains, blockedDomains: settings.blockedDomains });
			const kind = pageKind(page.contentType, page.bytes);
			if (!kind) throw new Error(`${page.url} is ${page.contentType ?? "of an unknown type"}, which cannot be read as text.`);
			let title: string | undefined;
			let markdown: string;
			try {
				if (kind === "pdf") markdown = await pdfToMarkdown(page.bytes, signal);
				else if (kind === "html") ({ title, markdown } = htmlToMarkdown(decode(page.bytes, page.contentType), page.url));
				else markdown = decode(page.bytes, page.contentType, false).trim();
			} catch (error) {
				throw new Error(`Reading ${page.url} as ${kind} failed: ${reasonOf(error)}`);
			}
			if (question) {
				const response = await postResponses(answerRequest(service!.answerModel, question, page.url, markdown), { endpoint: service!.endpoint, key: auth!.key, headers: auth!.headers, signal });
				const answer = answerOf(response);
				if (!answer) throw new Error(`The answer model returned no text for ${page.url}.`);
				return text(answerResult(page.url, answer, markdown.length), { url: page.url });
			}
			let file: string | undefined;
			let unsaved: string | undefined;
			if (markdown.length > PREVIEW_CHARS) {
				// A page already fetched is returned even when its file cannot be written.
				try {
					const dir = join(outputDir(ctx), "web");
					mkdirSync(dir, { recursive: true, mode: 0o700 });
					file = join(dir, `${Date.now()}-${++saved}.md`);
					writeFileSync(file, `Source: ${page.url}\n\n${markdown}\n`, { mode: 0o600 });
				} catch (error) {
					file = undefined;
					unsaved = reasonOf(error);
				}
			}
			return text(pageResult(page.url, title, markdown, file, unsaved), { url: page.url, ...(file ? { file } : {}) });
		},
	});
}
