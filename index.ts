import { type AgentPlugin, createTool } from "@cline/core";

const ENGINES = ["search_index", "google_light"] as const;
type Engine = (typeof ENGINES)[number];

const ENDPOINT = "https://serpapi.com/search.json";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;

export interface SearchInput {
	query: string;
	engine?: Engine;
	limit?: number;
	domains?: string[];
	recencyDays?: number;
	country?: string;
}

export interface SearchResult {
	title: string;
	url: string;
	snippet?: string;
	/** Google Light dates can be relative, such as "3 days ago". */
	date?: string;
}

export interface SearchOutput {
	provider: "serpapi";
	engine: Engine;
	query: string;
	results: SearchResult[];
}

interface SerpApiResponse {
	error?: string;
	search_metadata?: { status?: string };
	search_information?: { organic_results_state?: string };
	organic_results?: {
		title?: string;
		link?: string;
		snippet?: string;
		date?: string;
	}[];
}

function parseInput(input: unknown): SearchInput {
	const { query, engine, limit, domains, recencyDays, country } = (input ??
		{}) as Record<string, unknown>;
	if (typeof query !== "string" || !query.trim()) {
		throw new Error("query is required");
	}
	if (engine !== undefined && !ENGINES.includes(engine as Engine)) {
		throw new Error(`engine must be one of: ${ENGINES.join(", ")}`);
	}
	if (limit !== undefined && !Number.isFinite(limit)) {
		throw new Error("limit must be a number");
	}
	if (
		domains !== undefined &&
		!(Array.isArray(domains) && domains.every((d) => typeof d === "string"))
	) {
		throw new Error("domains must be an array of strings");
	}
	if (
		recencyDays !== undefined &&
		!(Number.isInteger(recencyDays) && (recencyDays as number) > 0)
	) {
		throw new Error("recencyDays must be a positive integer");
	}
	if (country !== undefined && typeof country !== "string") {
		throw new Error("country must be a string");
	}
	return { ...(input as SearchInput), query: query.trim() };
}

/** Reduces domains or URLs to unique hostnames, in the form `URL.hostname` returns. */
function normalizeDomains(domains: string[] = []): string[] {
	const hostnames = new Set<string>();
	for (const domain of domains) {
		const bare = domain
			.trim()
			.replace(/^https?:\/\//i, "")
			.replace(/^\*\./, "");
		if (!bare) continue;
		const hostname = URL.parse(`https://${bare}`)?.hostname;
		if (!hostname) throw new Error(`invalid domain: ${domain}`);
		hostnames.add(hostname);
	}
	return [...hostnames];
}

function isOnDomain(url: string, domains: string[]): boolean {
	const hostname = URL.parse(url)?.hostname;
	return domains.some(
		(domain) => hostname === domain || hostname?.endsWith(`.${domain}`),
	);
}

function buildQuery(
	query: string,
	domains: string[],
	recencyDays: number | undefined,
): string {
	const sites = domains.map((domain) => `site:${domain}`);
	let q = query;
	if (sites.length === 1) q += ` ${sites[0]}`;
	if (sites.length > 1) q += ` (${sites.join(" OR ")})`;
	if (recencyDays) {
		const since = new Date();
		since.setUTCDate(since.getUTCDate() - recencyDays);
		q += ` after:${since.toISOString().slice(0, 10)}`;
	}
	return q;
}

/** Replaces the key in `text`, with each character matched either literally or percent-encoded. */
function redact(text: string, apiKey: string): string {
	const pattern = Array.from(apiKey, (char) => {
		const literal = char.replace(/[\\^$.*+?()[\]{}|]/, "\\$&");
		const encoded = Array.from(
			Buffer.from(char),
			(byte) => `%${byte.toString(16).padStart(2, "0")}`,
		).join("");
		return `(?:${literal}|${encoded}${char === " " ? "|\\+" : ""})`;
	}).join("");
	return text.replace(new RegExp(pattern, "gi"), "[REDACTED]");
}

function parseObject(body: string): SerpApiResponse | undefined {
	try {
		const value: unknown = JSON.parse(body);
		return value && typeof value === "object" && !Array.isArray(value)
			? value
			: undefined;
	} catch {
		return undefined;
	}
}

export async function search(
	input: SearchInput,
	signal?: AbortSignal,
): Promise<SearchOutput> {
	const apiKey = process.env.SERPAPI_API_KEY?.trim();
	if (!apiKey) {
		throw new Error("Set SERPAPI_API_KEY to use serpapi_search");
	}

	const engine = input.engine ?? "search_index";
	const limit = Math.min(
		Math.max(Math.trunc(input.limit ?? DEFAULT_LIMIT), 1),
		MAX_LIMIT,
	);
	const domains = normalizeDomains(input.domains);
	const url = new URL(ENDPOINT);
	url.searchParams.set("engine", engine);
	url.searchParams.set(
		"q",
		buildQuery(input.query, domains, input.recencyDays),
	);
	if (input.country) {
		url.searchParams.set("gl", input.country.toLowerCase());
	}
	// Google Light has no result-count parameter.
	if (engine === "search_index") url.searchParams.set("num", String(limit));
	url.searchParams.set("api_key", apiKey);

	let response: Response;
	let body: string;
	try {
		response = await fetch(url, { redirect: "error", signal });
		body = await response.text();
	} catch (error) {
		// Fetch errors can quote the URL, which contains the key, so the original error is not attached.
		if (signal?.aborted) throw new Error("SerpApi search aborted");
		const reason =
			error instanceof Error && error.cause instanceof Error
				? error.cause
				: error;
		const message = reason instanceof Error ? reason.message : String(reason);
		throw new Error(redact(`SerpApi request failed: ${message}`, apiKey));
	}

	const payload = parseObject(body);
	if (!response.ok) {
		const detail = payload?.error ? `: ${payload.error}` : "";
		throw new Error(
			redact(`SerpApi error (HTTP ${response.status})${detail}`, apiKey),
		);
	}
	if (!payload) {
		throw new Error("SerpApi returned a response that is not a JSON object");
	}

	const failed = payload.search_metadata?.status === "Error";
	// Google engines report "no results" as an `error` string on a successful search.
	const empty =
		!failed &&
		payload.search_information?.organic_results_state === "Fully empty";
	if (!empty && (failed || payload.error)) {
		throw new Error(
			redact(
				`SerpApi search failed: ${payload.error ?? "unknown error"}`,
				apiKey,
			),
		);
	}

	const results: SearchResult[] = [];
	for (const { title, link, snippet, date } of payload.organic_results ?? []) {
		if (results.length === limit) break;
		if (!link) continue;
		// Search engines can return other sites despite `site:`.
		if (domains.length > 0 && !isOnDomain(link, domains)) continue;
		results.push({ title: title || link, url: link, snippet, date });
	}
	return { provider: "serpapi", engine, query: input.query, results };
}

const plugin: AgentPlugin = {
	name: "serpapi-web-search",
	manifest: {
		capabilities: ["tools"],
	},

	setup(api) {
		api.registerTool(
			createTool({
				// `web_search` is taken by Cline's provider-side search and by the Exa plugin.
				name: "serpapi_search",
				description:
					"Search the web for current public information using SerpApi. " +
					"Returns titles, URLs, snippets, and dates; fetch a result's URL when the snippet is not enough. " +
					"Requires SERPAPI_API_KEY in the plugin host environment.",
				inputSchema: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description:
								"Search query. Supports quoted phrases, OR, and exclusions such as -term or -site:example.com.",
						},
						engine: {
							type: "string",
							enum: ENGINES,
							description:
								"search_index (default) searches SerpApi's own web index. google_light returns Google results.",
						},
						limit: {
							type: "integer",
							minimum: 1,
							maximum: MAX_LIMIT,
							description: `Number of results to return. Defaults to ${DEFAULT_LIMIT}.`,
						},
						domains: {
							type: "array",
							items: { type: "string" },
							description:
								"Only return results from these domains and their subdomains, such as github.com.",
						},
						recencyDays: {
							type: "integer",
							minimum: 1,
							description:
								"Prefer pages from the last N days, by adding an after:YYYY-MM-DD operator to the query. Check result dates when recency matters.",
						},
						country: {
							type: "string",
							description:
								"Two-letter country code for localized results, such as us.",
						},
					},
					required: ["query"],
					additionalProperties: false,
				},
				timeoutMs: 30_000,
				maxRetries: 1,
				execute: async (input: unknown, context) =>
					search(parseInput(input), context.signal),
			}),
		);
	},
};

export default plugin;
