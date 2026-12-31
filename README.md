# serpapi-web-search

Search the web from Cline with SerpApi. This plugin is maintained by SerpApi.

## What It Does

Registers `serpapi_search`, which returns titles, URLs, snippets, and dates. It searches SerpApi's Search Index by default, or Google when `engine` is `google_light`. Search requests use your SerpApi quota.

| Input | Meaning |
| --- | --- |
| `query` | Search query. Quoted phrases, `OR`, `-term`, and `-site:example.com` work |
| `engine` | `search_index` (default) or `google_light` |
| `limit` | Number of results, 1 to 10. Defaults to 5 |
| `domains` | Only return results from these domains and their subdomains |
| `recencyDays` | Adds an `after:YYYY-MM-DD` operator to the query. Results are not filtered by date afterwards, so undated pages can still appear |
| `country` | Two-letter country code for localized results |

## Install

In the Cline CLI:

```bash
cline plugin install https://github.com/serpapi/cline-plugin-serpapi
```

Set `SERPAPI_API_KEY` in the environment where you start Cline. Get a key at https://serpapi.com/manage-api-key.

## Example Usage

After installation, ask Cline:

```text
Search GitHub and docs.python.org for asyncio changes from the last 30 days and summarize them.
```

## Security Notes

Queries are sent to SerpApi. Do not include private code, secrets, customer data, or other confidential text in search queries. The API key is removed from error messages, and redirects are refused so the key is never forwarded.

## Development

From the repository root, with Node.js 22.18 or newer:

```bash
npm install
npm run check
npm test
```

Tests run offline. To try the local checkout in Cline, run `cline plugin install . --cwd .`.
