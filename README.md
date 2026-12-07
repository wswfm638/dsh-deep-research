# DSH Deep Research

<img src="icon.svg" width="72" align="right" alt="Deep research icon">

Retrieval tools for [DeepSeek Harness](https://deepseek.com/) (DSH) that reach further than one screen of search results: multi-engine search with deep paging, clean page extraction, site discovery, and four vertical indexes.

中文说明：[README.zh-CN.md](README.zh-CN.md)

> Every request goes **from your machine straight to a public endpoint**. Nothing is uploaded, nothing is routed through DeepSeek, and no API key is required.

## Tools

| Tool | What it does |
|---|---|
| **`deep_search`** | Up to 6 queries × several engines in one call, merged with reciprocal-rank fusion. Deep paging (10 pages), freshness and `site:` filters, and four vertical indexes. |
| **`deep_fetch`** | Reads up to 5 URLs per call: follows redirects, decodes GBK and other legacy charsets, strips navigation and ads, returns clean Markdown / text / HTML with title, byline and publication date. Long pages continue through `nextOffset`. |
| **`deep_crawl`** | `discover` reports how a site publishes itself (robots.txt, sitemaps with counts and samples, RSS/Atom feeds, internal vs external links). `crawl` walks up to 30 same-site pages breadth-first, filtering by URL pattern and ranking by relevance. robots.txt is honored. |

### Web engines

Fused with reciprocal-rank fusion, then deduplicated by URL and by normalized title:

- **Bing** — broad coverage in Chinese and English, deep paging, freshness and `site:` filters
- **Marginalia** — the independent long-form web: technical blogs, papers, personal sites (Latin-script only; skipped for Chinese queries)
- **360 Search** — the Chinese web

An engine that silently rewrites a query into an unrelated one is dropped **for that query** when another engine stayed on topic, so a rare phrase does not get replaced by a popular unrelated page.

### Vertical indexes

`source` switches away from the web engines:

| `source` | Index | Covers |
|---|---|---|
| `academic` | arXiv, Crossref, PubMed | Papers with authors, venue and date. PubMed is added only for biomedical queries. |
| `discussions` | Hacker News | Practitioner threads with points and comment counts |
| `packages` | npm | Libraries with version, monthly downloads and last publish date |
| `qa` | Stack Overflow | Programming answers (subject to the anonymous quota of the Stack Exchange API) |

## Install

1. Clone this repository anywhere on the machine.
2. In DSH, open **Plugins** → **Add plugin** and choose the cloned directory (the folder holding `package.json`).
3. The bundle activates immediately and the three tools become callable.

### Requirements

A DSH build that ships `@deepseek-ai/dsh-web` and the Cordis tool registry. Built and verified against `@deepseek-ai/dsh` **0.2.2-rc.5**.

## Configuration

The plugin row accepts an optional `engines` array to reorder or restrict the default web engine set:

```yaml
- insert:
    - id: deep-research
      name: '@local/deep-research'
      config:
        engines: ["bing", "so"]
```

Defaults to all three engines.

## Behavior and caps

- **Caps:** 40 results per search, 40,000 characters per fetch call, 30 pages per crawl.
- **Trust:** fetched text is external, untrusted data. The tools never execute it, and pages are treated as data rather than instructions.
- **No JavaScript:** `deep_fetch` does not run page scripts, so content rendered only in the browser is not extracted.

## Limitations

- Bing and 360 are reached through their public result pages. A markup change or an anti-bot response degrades that engine; the tool reports which engines answered.
- Stack Overflow's anonymous quota can be exhausted, which empties the `qa` index until it resets.
- JS-rendered pages and pages behind a verification wall come back thin or empty — for those, prefer the site's own API when it has one.
- `site:` filtering depends on the upstream engine honoring it; when it does not, the tool drops the off-site results and the answer can be empty.

## Development

```bash
node --check index.js
for f in lib/*.js; do node --check "$f"; done
```

After editing `index.js` or `lib/`, restart DeepSeek Harness — or switch the plugin row off and on in **Plugins** — to load the new module generation.

## License

MIT — see [LICENSE](LICENSE).
