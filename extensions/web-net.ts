// The network half of mypi's web tools: Hub Responses calls and guarded page fetches. Pi-free, so the
// tests can drive it against a local server (tests/web-net.test.mjs).
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { Agent, EnvHttpProxyAgent, fetch } from "undici";
import { blockedAddress, checkUrl, domainListed, MAX_REDIRECTS, PAGE_BYTES, PDF_BYTES, responseOf, scrub } from "./web-core.ts";

export type AddressCheck = (address: string) => string | undefined;
type LookupCallback = (error: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
type Resolver = (hostname: string, options: { all: true; family?: number; hints?: number }, done: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

const refused = (message: string) => Object.assign(new Error(message), { code: "EMYPIBLOCKED" });

/**
 * A `lookup` for socket connections that resolves every address of a host and refuses the host if any
 * is private, local or reserved. Connections go to the addresses it checked, so a name that resolves
 * differently on a second lookup (DNS rebinding) cannot reach an internal address.
 */
export function checkedLookup(isBlocked: AddressCheck = blockedAddress, resolve: Resolver = dnsLookup as unknown as Resolver) {
	return (hostname: string, options: { all?: boolean; family?: number; hints?: number } | undefined, callback: LookupCallback) => {
		resolve(hostname, { all: true, family: options?.family || undefined, hints: options?.hints }, (error, addresses) => {
			if (error) return callback(error);
			if (!addresses?.length) return callback(refused(`${hostname} has no address.`));
			const bad = addresses.find((each) => isBlocked(each.address));
			if (bad) return callback(refused(`${hostname} resolves to ${isBlocked(bad.address)} and cannot be fetched.`));
			if (options?.all) return callback(null, addresses);
			callback(null, addresses[0].address, addresses[0].family);
		});
	};
}

/** The innermost message of a fetch error (undici wraps the real one as `cause`). */
export function reasonOf(error: unknown): string {
	let current: any = error;
	while (current?.cause instanceof Error) current = current.cause;
	if (current?.name === "TimeoutError") return "it timed out";
	if (current?.name === "AbortError") return "it was stopped";
	return current instanceof Error ? current.message : String(current);
}

/** Reads a body to the end, refusing it once it passes `limit` bytes (decoded, so after decompression). */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
	if (!body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) throw new Error(`the response is larger than ${Math.round(limit / 1024 / 1024)} MB`);
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
		body.cancel().catch(() => {});
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

export interface FetchOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	allowedDomains?: string[];
	blockedDomains?: string[];
	/** Tests only: which resolved addresses to refuse. */
	isBlocked?: AddressCheck;
}
export interface Fetched {
	url: string;
	contentType: string | null;
	bytes: Uint8Array;
}

const ACCEPT = "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, application/pdf;q=0.8, text/plain;q=0.7, */*;q=0.1";
const USER_AGENT = "Mozilla/5.0 (compatible; mypi-web-fetch/1.0)";

/**
 * Fetches a public http(s) URL. Every hop of a redirect is checked again (URL, domain lists and
 * resolved addresses); proxies from the environment are not used, since a proxy would resolve
 * internal names for us.
 */
export async function fetchPage(raw: string, options: FetchOptions = {}): Promise<Fetched> {
	const isBlocked = options.isBlocked ?? blockedAddress;
	const dispatcher = new Agent({ connect: { lookup: checkedLookup(isBlocked) as any }, connections: 4 });
	const signals = [AbortSignal.timeout(options.timeoutMs ?? 30_000), ...(options.signal ? [options.signal] : [])];
	const signal = AbortSignal.any(signals);
	try {
		let current = raw;
		for (let hop = 0; ; hop++) {
			// Literal addresses never reach the lookup, so checkUrl checks them.
			const checked = checkUrl(current, isBlocked);
			if ("error" in checked) throw new Error(checked.error);
			const url = checked.url;
			const host = url.hostname.replace(/^\[|\]$/g, "");
			if (options.blockedDomains?.length && domainListed(host, options.blockedDomains)) throw new Error(`${host} is on the blocked domain list.`);
			if (options.allowedDomains?.length && !domainListed(host, options.allowedDomains)) throw new Error(`${host} is not on the allowed domain list.`);
			let response;
			try {
				response = await fetch(url, { dispatcher, redirect: "manual", signal, headers: { accept: ACCEPT, "user-agent": USER_AGENT } });
			} catch (error) {
				throw new Error(`Fetching ${url} failed: ${reasonOf(error)}`);
			}
			if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
				await response.body?.cancel().catch(() => {});
				if (hop >= MAX_REDIRECTS) throw new Error(`${raw} redirected more than ${MAX_REDIRECTS} times.`);
				current = new URL(response.headers.get("location")!, url).toString();
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				const hint = response.status === 404 || response.status === 410 ? " The page may have moved: search for its current URL." : "";
				throw new Error(`${url} returned HTTP ${response.status}.${hint}`);
			}
			const contentType = response.headers.get("content-type");
			const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
			const limit = type === "application/pdf" || type === "application/octet-stream" || type === "" ? PDF_BYTES : PAGE_BYTES;
			const declared = Number(response.headers.get("content-length"));
			if (declared > limit) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`${url} is larger than ${Math.round(limit / 1024 / 1024)} MB.`);
			}
			let bytes: Uint8Array;
			try {
				bytes = await readCapped(response.body as ReadableStream<Uint8Array> | null, limit);
			} catch (error) {
				throw new Error(`Reading ${url} failed: ${reasonOf(error)}`);
			}
			return { url: url.toString(), contentType, bytes };
		}
	} finally {
		dispatcher.close().catch(() => {});
	}
}

export interface HubOptions {
	endpoint: string;
	key: string;
	/** The provider's own headers (models.json), sent with the key. */
	headers?: Record<string, string>;
	signal?: AbortSignal;
	/** Longest wait for the next bytes of the response. */
	idleMs?: number;
	/** Longest whole call. */
	totalMs?: number;
}

// The endpoint is the user's own configuration, so the environment's proxy is honoured for it (unlike
// for fetched pages).
let hubDispatcher: EnvHttpProxyAgent | undefined;

/** The most of a service response read: a streamed answer with its events is far smaller. */
export const SERVICE_CHARS = 20_000_000;

/** A body as text, failing when no bytes arrive for `idleMs`: a streamed search stays alive while it streams. */
async function readIdle(body: ReadableStream<Uint8Array> | null, idleMs: number, abort: AbortController): Promise<string> {
	if (!body) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let timer: NodeJS.Timeout | undefined;
	const arm = () => {
		clearTimeout(timer);
		timer = setTimeout(() => abort.abort(Object.assign(new Error("it timed out"), { name: "TimeoutError" })), idleMs);
	};
	try {
		arm();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			arm();
			text += decoder.decode(value, { stream: true });
			if (text.length > SERVICE_CHARS) {
				const error = new Error(`the service's response passed ${SERVICE_CHARS} characters`);
				// Ends the request, and with it the connection.
				abort.abort(error);
				throw error;
			}
		}
		return text + decoder.decode();
	} finally {
		clearTimeout(timer);
		reader.releaseLock();
	}
}

/** One Responses API call to the configured endpoint; returns the final response object. It follows no redirect; the key and the provider's header values never appear in errors. */
export async function postResponses(body: object, options: HubOptions): Promise<any> {
	const idle = new AbortController();
	const signals = [idle.signal, AbortSignal.timeout(options.totalMs ?? 180_000), ...(options.signal ? [options.signal] : [])];
	const url = `${options.endpoint.replace(/\/+$/, "")}/responses`;
	hubDispatcher ??= new EnvHttpProxyAgent();
	const idleMs = options.idleMs ?? 60_000;
	// The provider's header values can be secrets too (an API key header), so they are hidden like the key.
	const hide = (text: string) => [options.key, ...Object.values(options.headers ?? {})].reduce((each, secret) => scrub(each, secret), text);
	const waiting = setTimeout(() => idle.abort(Object.assign(new Error("it timed out"), { name: "TimeoutError" })), idleMs);
	try {
		const response = await fetch(url, {
			method: "POST",
			dispatcher: hubDispatcher,
			signal: AbortSignal.any(signals),
			// A redirect would resend the key and headers to wherever it points.
			redirect: "error",
			headers: { ...options.headers, authorization: `Bearer ${options.key}`, "content-type": "application/json", accept: "text/event-stream, application/json" },
			body: JSON.stringify(body),
		});
		clearTimeout(waiting);
		const text = await readIdle(response.body as ReadableStream<Uint8Array> | null, idleMs, idle);
		if (!response.ok) {
			const detail = hide(text).replace(/\s+/g, " ").trim().slice(0, 300);
			throw new Error(`the service returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
		}
		return responseOf(text);
	} catch (error) {
		throw new Error(hide(reasonOf(error)));
	} finally {
		clearTimeout(waiting);
	}
}
