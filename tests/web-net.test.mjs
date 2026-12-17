// web_fetch's network guard against a local server. The server is on 127.0.0.1, which the real
// check refuses, so these tests allow that one address and keep every other check.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { blockedAddress } from "../extensions/web-core.ts";
import { checkedLookup, fetchPage, postResponses, SERVICE_CHARS } from "../extensions/web-net.ts";

let server;
let base;
const routes = new Map();
before(async () => {
	server = createServer((request, response) => {
		const route = routes.get(new URL(request.url, "http://x").pathname);
		if (!route) {
			response.writeHead(404).end();
			return;
		}
		route(request, response);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const allowLocal = (address) => (address === "127.0.0.1" ? undefined : blockedAddress(address));

test("the real check refuses the local server itself", async () => {
	routes.set("/page", (_request, response) => response.writeHead(200, { "content-type": "text/plain" }).end("hi"));
	await assert.rejects(fetchPage(`${base}/page`), /127\.0\.0\.1 is a private, local or reserved address/);
});

test("a page is fetched with its type", async () => {
	routes.set("/page", (_request, response) => response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("HERON"));
	const page = await fetchPage(`${base}/page`, { isBlocked: allowLocal });
	assert.equal(new TextDecoder().decode(page.bytes), "HERON");
	assert.equal(page.contentType, "text/plain; charset=utf-8");
});

test("a redirect is followed, and every hop is checked again", async () => {
	routes.set("/hop", (_request, response) => response.writeHead(302, { location: "/page" }).end());
	routes.set("/page", (_request, response) => response.writeHead(200, { "content-type": "text/plain" }).end("OK"));
	assert.equal((await fetchPage(`${base}/hop`, { isBlocked: allowLocal })).url, `${base}/page`);
	for (const target of ["http://10.0.0.1/", "http://localhost/", "http://[::1]/", "file:///etc/passwd", "http://u:p@example.com/"]) {
		routes.set("/bad", (_request, response) => response.writeHead(301, { location: target }).end());
		await assert.rejects(fetchPage(`${base}/bad`, { isBlocked: allowLocal }), (error) => !/OK/.test(error.message), target);
	}
	routes.set("/loop", (_request, response) => response.writeHead(302, { location: "/loop" }).end());
	await assert.rejects(fetchPage(`${base}/loop`, { isBlocked: allowLocal }), /redirected more than 5 times/);
});

test("domain lists apply to every hop", async () => {
	routes.set("/page", (_request, response) => response.writeHead(200, { "content-type": "text/plain" }).end("OK"));
	await assert.rejects(fetchPage(`${base}/page`, { isBlocked: allowLocal, blockedDomains: ["127.0.0.1"] }), /blocked domain list/);
	await assert.rejects(fetchPage(`${base}/page`, { isBlocked: allowLocal, allowedDomains: ["example.com"] }), /not on the allowed domain list/);
});

test("errors carry the status; 404 suggests searching for the new URL", async () => {
	routes.set("/gone", (_request, response) => response.writeHead(410).end());
	routes.set("/fail", (_request, response) => response.writeHead(500).end());
	await assert.rejects(fetchPage(`${base}/gone`, { isBlocked: allowLocal }), /HTTP 410\. The page may have moved/);
	await assert.rejects(fetchPage(`${base}/fail`, { isBlocked: allowLocal }), /HTTP 500\.$/);
});

test("a body over the cap is refused, declared or streamed", async () => {
	const big = Buffer.alloc(6 * 1024 * 1024, 97);
	routes.set("/declared", (_request, response) => response.writeHead(200, { "content-type": "text/html", "content-length": big.length }).end(big));
	routes.set("/streamed", (_request, response) => {
		response.writeHead(200, { "content-type": "text/html" });
		response.end(big);
	});
	await assert.rejects(fetchPage(`${base}/declared`, { isBlocked: allowLocal }), /larger than 5 MB/);
	await assert.rejects(fetchPage(`${base}/streamed`, { isBlocked: allowLocal }), /larger than 5 MB/);
});

test("a slow server times out", async () => {
	routes.set("/slow", () => {});
	await assert.rejects(fetchPage(`${base}/slow`, { isBlocked: allowLocal, timeoutMs: 300 }), /timed out/);
});

test("the lookup refuses a name if any of its addresses is private, and passes public ones", async () => {
	const fake = (addresses) => (_host, _options, done) => done(null, addresses);
	const run = (lookup, options) => new Promise((done) => lookup("h.example", options, (error, address, family) => done({ error, address, family })));
	const mixed = checkedLookup(blockedAddress, fake([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }]));
	assert.match((await run(mixed, {})).error.message, /^h\.example resolves to a private, local or reserved address and cannot be fetched\.$/);
	const rebind = checkedLookup(blockedAddress, fake([{ address: "::ffff:169.254.169.254", family: 6 }]));
	assert.ok((await run(rebind, { all: true })).error);
	const good = checkedLookup(blockedAddress, fake([{ address: "8.8.8.8", family: 4 }, { address: "2606:4700::1", family: 6 }]));
	assert.deepEqual(await run(good, {}), { error: null, address: "8.8.8.8", family: 4 });
	assert.equal((await run(good, { all: true })).address.length, 2);
});

test("a Responses stream stays alive while bytes arrive, and times out when they stop", async () => {
	const done = `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`;
	routes.set("/v1/responses", (_request, response) => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		let count = 0;
		const timer = setInterval(() => {
			if (++count < 8) return response.write(": keep-alive\n\n");
			clearInterval(timer);
			response.end(done);
		}, 100);
	});
	assert.deepEqual((await postResponses({}, { endpoint: `${base}/v1`, key: "k", idleMs: 400 })).output, []);
	routes.set("/v1/responses", (_request, response) => response.writeHead(200, { "content-type": "text/event-stream" }).write(": hello\n\n"));
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "k", idleMs: 300 }), /timed out/);
	routes.set("/v1/responses", () => {});
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "k", idleMs: 300 }), /timed out/);
});

test("Responses calls send the provider's headers, the key last, and stop reading a huge response", async () => {
	let seen;
	routes.set("/v1/responses", (request, response) => {
		seen = request.headers;
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ status: "completed", output: [] }));
	});
	await postResponses({}, { endpoint: `${base}/v1`, key: "k1", headers: { "x-org": "team", authorization: "Bearer other" } });
	assert.equal(seen["x-org"], "team");
	assert.equal(seen.authorization, "Bearer k1");
	const chunk = "x".repeat(1 << 20);
	routes.set("/v1/responses", (_request, response) => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		let sent = 0;
		const more = () => {
			while (sent < 30 && !response.destroyed) {
				sent++;
				if (!response.write(chunk)) return response.once("drain", more);
			}
			response.end();
		};
		more();
	});
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "k1" }), new RegExp(`passed ${SERVICE_CHARS} characters`));
});

test("Responses calls send the key, parse the stream and keep the key out of errors", async () => {
	let auth;
	routes.set("/v1/responses", (request, response) => {
		auth = request.headers.authorization;
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }] } })}\n\n`);
	});
	const result = await postResponses({ model: "m" }, { endpoint: `${base}/v1/`, key: "test-key-ABCDEF-1" });
	assert.equal(auth, "Bearer test-key-ABCDEF-1");
	assert.equal(result.output[0].content[0].text, "hi");
	routes.set("/v1/responses", (request, response) => response.writeHead(401).end(`invalid key ${request.headers.authorization}`));
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "test-key-ABCDEF-1" }), (error) => {
		assert.match(error.message, /HTTP 401: invalid key Bearer \[key\]/);
		return true;
	});
});

test("Responses calls follow no redirect, and hide the key and provider header values past the error cut", async () => {
	let reached = false;
	routes.set("/elsewhere", (_request, response) => {
		reached = true;
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "completed", output: [] }));
	});
	routes.set("/v1/responses", (_request, response) => response.writeHead(307, { location: `${base}/elsewhere` }).end());
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "test-key-ABCDEF-1" }));
	assert.equal(reached, false);
	// The key starts just before the 300-character cut, so cutting first would leave its head behind.
	routes.set("/v1/responses", (request, response) => response.writeHead(400).end(`${"e".repeat(295)}${request.headers.authorization.slice(7)}`));
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "test-key-ABCDEF-1" }), (error) => {
		assert.doesNotMatch(error.message, /test-k/);
		return true;
	});
	routes.set("/v1/responses", (request, response) => response.writeHead(400).end(`bad header ${request.headers["x-api-key"]}`));
	await assert.rejects(postResponses({}, { endpoint: `${base}/v1`, key: "test-key-ABCDEF-1", headers: { "x-api-key": "header-secret-XYZ" } }), (error) => {
		assert.match(error.message, /HTTP 400: bad header \[key\]$/);
		return true;
	});
});
