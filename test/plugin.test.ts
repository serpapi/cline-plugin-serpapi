import assert from "node:assert/strict";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import type { AgentTool } from "@cline/core";
import plugin, { type SearchOutput } from "../index.ts";

const KEY = "k3y+/ =&secret";
const FORM_KEY = new URLSearchParams({ k: KEY }).toString().slice(2);
const LEAKS = [KEY, encodeURIComponent(KEY), FORM_KEY, "secret"];

let requests: URL[] = [];
let respond: (request: IncomingMessage, response: ServerResponse) => void;
let origin: string;
const realFetch = globalThis.fetch;

const server = createServer((request, response) => {
	requests.push(new URL(request.url ?? "/", "https://serpapi.com"));
	respond(request, response);
});

function json(body: unknown, status = 200): void {
	respond = (_request, response) => {
		response
			.writeHead(status, { "content-type": "application/json" })
			.end(JSON.stringify(body));
	};
}

let tool: AgentTool;

function run(
	input: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<SearchOutput> {
	return Promise.resolve(
		tool.execute(input, { agentId: "test", iteration: 0, signal }),
	) as Promise<SearchOutput>;
}

async function failure(promise: Promise<unknown>): Promise<string> {
	const error = await promise.then(
		() => assert.fail("expected a rejection"),
		(reason: unknown) => reason,
	);
	const rendered = inspect(error, { depth: null, showHidden: true });
	for (const leak of LEAKS) {
		assert.ok(!rendered.includes(leak), `leaked ${leak} in ${rendered}`);
	}
	return (error as Error).message;
}

before(async () => {
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	await plugin.setup?.(
		{
			registerTool: (registered: AgentTool) => {
				tool = registered;
			},
		} as never,
		{} as never,
	);
});
after(() => {
	server.close();
});

beforeEach(() => {
	requests = [];
	process.env.SERPAPI_API_KEY = KEY;
	// Requests go through real fetch to the fixture server, so redirects and aborts behave as they do in production.
	globalThis.fetch = (input, init) => {
		const url = new URL(String(input));
		assert.equal(url.origin, "https://serpapi.com");
		return realFetch(origin + url.pathname + url.search, init);
	};
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

test("searches the Search Index by default", async () => {
	json({
		search_metadata: { status: "Success" },
		organic_results: [
			{ title: "A", link: "https://a.test", snippet: "a", date: "2026-12-24" },
			{ title: "No link" },
			{ link: "https://b.test" },
		],
	});
	const output = await run({ query: " a & b " });
	assert.deepEqual(JSON.parse(JSON.stringify(output)), {
		provider: "serpapi",
		engine: "search_index",
		query: "a & b",
		results: [
			{ title: "A", url: "https://a.test", snippet: "a", date: "2026-12-24" },
			{ title: "https://b.test", url: "https://b.test" },
		],
	});
	assert.equal(requests[0]?.pathname, "/search.json");
	assert.deepEqual(Object.fromEntries(requests[0]?.searchParams ?? []), {
		engine: "search_index",
		q: "a & b",
		num: "5",
		api_key: KEY,
	});
});

test("Google Light applies the limit locally", async () => {
	json({
		organic_results: ["a", "b", "c"].map((id) => ({
			link: `https://${id}.test`,
		})),
	});
	const output = await run({
		query: "q",
		engine: "google_light",
		limit: 2,
		country: "DE",
	});
	assert.deepEqual(
		output.results.map((result) => result.url),
		["https://a.test", "https://b.test"],
	);
	assert.deepEqual(Object.fromEntries(requests[0]?.searchParams ?? []), {
		engine: "google_light",
		q: "q",
		gl: "de",
		api_key: KEY,
	});
});

test("domains and recency become query operators", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 3) });
	json({ organic_results: [] });
	await run({
		query: "q",
		domains: ["https://github.com/cline", "docs.cline.bot", "github.com", " "],
		recencyDays: 7,
	});
	await run({ query: "q", domains: ["github.com"] });
	assert.deepEqual(
		requests.map((url) => url.searchParams.get("q")),
		[
			"q (site:github.com OR site:docs.cline.bot) after:2025-12-27",
			"q site:github.com",
		],
	);
});

test("results outside the requested domains are dropped", async () => {
	json({
		organic_results: [
			"https://notgithub.com/a",
			"https://github.com.evil.test/b",
			"https://evil.test/?u=github.com",
			"not a url",
			"https://GitHub.com/c",
			"https://docs.github.com/d",
			"https://github.com/e",
		].map((link) => ({ link })),
	});
	for (const domain of ["GitHub.com", "*.github.com"]) {
		const output = await run({ query: "q", domains: [domain], limit: 2 });
		assert.deepEqual(
			output.results.map((result) => result.url),
			["https://GitHub.com/c", "https://docs.github.com/d"],
		);
	}
});

test("a search without results is empty", async () => {
	json({
		search_metadata: { status: "Success" },
		search_information: { organic_results_state: "Fully empty" },
		error: "Google hasn't returned any results for this query.",
	});
	assert.deepEqual(
		(await run({ query: "q", engine: "google_light" })).results,
		[],
	);
	json({ search_metadata: { status: "Success" }, organic_results: [] });
	assert.deepEqual(
		(await run({ query: "q", engine: "search_index" })).results,
		[],
	);
});

test("errors reported with HTTP 200 fail the search", async () => {
	json({
		search_metadata: { status: "Success" },
		error: `Unsupported value for ${KEY}`,
	});
	assert.equal(
		await failure(run({ query: "q" })),
		"SerpApi search failed: Unsupported value for [REDACTED]",
	);
	json({
		search_metadata: { status: "Error" },
		search_information: { organic_results_state: "Fully empty" },
		error: "We could not process this search.",
	});
	assert.match(await failure(run({ query: "q" })), /could not process/);
});

test("HTTP and body errors do not expose the key", async () => {
	json(
		{ error: `Invalid API key: ${encodeURIComponent(KEY)} ${FORM_KEY}` },
		401,
	);
	assert.equal(
		await failure(run({ query: "q" })),
		"SerpApi error (HTTP 401): Invalid API key: [REDACTED] [REDACTED]",
	);
	respond = (_request, response) => {
		response.writeHead(502).end("<html></html>");
	};
	assert.equal(await failure(run({ query: "q" })), "SerpApi error (HTTP 502)");
	respond = (_request, response) => {
		response.end("<html></html>");
	};
	assert.match(await failure(run({ query: "q" })), /not a JSON object/);
});

test("transport errors do not expose the request URL", async () => {
	globalThis.fetch = (input) =>
		Promise.reject(
			new TypeError(`fetch failed: ${input}`, {
				cause: new Error(`connect failed for ${input}`),
			}),
		);
	assert.match(await failure(run({ query: "q" })), /^SerpApi request failed/);
});

for (const status of [301, 302, 303, 307, 308]) {
	test(`HTTP ${status} fails without contacting Location`, async () => {
		respond = (request, response) => {
			response.writeHead(status, { location: `/moved${request.url}` }).end();
		};
		await failure(run({ query: "q" }));
		assert.deepEqual(
			requests.map((url) => url.pathname),
			["/search.json"],
		);
	});
}

test("aborting stops the request", async () => {
	const controller = new AbortController();
	respond = () => controller.abort();
	assert.equal(
		await failure(run({ query: "q" }, controller.signal)),
		"SerpApi search aborted",
	);
});

test("a missing key or invalid input fails before any request", async () => {
	await assert.rejects(run({ query: " " }), /query is required/);
	await assert.rejects(run({ query: "q", engine: "bing" }), /engine must be/);
	await assert.rejects(run({ query: "q", limit: "5" }), /limit must be/);
	await assert.rejects(run({ query: "q", domains: "a.test" }), /domains must/);
	await assert.rejects(run({ query: "q", domains: ["a b"] }), /invalid domain/);
	await assert.rejects(run({ query: "q", recencyDays: 0 }), /recencyDays must/);
	delete process.env.SERPAPI_API_KEY;
	await assert.rejects(run({ query: "q" }), /Set SERPAPI_API_KEY/);
	assert.equal(requests.length, 0);
});
