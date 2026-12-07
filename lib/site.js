/**
 * Site archaeology for the deep-research tools: one entry point discovers how a
 * site publishes itself (robots, sitemaps, feeds, link graph), and one bounded
 * same-site crawler turns a site into searchable text.
 *
 * Both operations are read-only and capped: a fixed request budget, a page cap,
 * a depth cap, and robots.txt rules are honored before any page is fetched.
 */

import { budgetSignal, fetchDocument } from './http.js'
import {
  extractLinks,
  extractMainHtml,
  extractMetadata,
  findFeedLinks,
  htmlToMarkdown,
  parseFeed,
  parseRobots,
  parseSitemap,
  plainText,
  robotsAllows,
  truncateAtBoundary,
} from './html.js'
import { queryTokens, termCoverage } from './search.js'

/** Normalize a user-supplied address into an absolute URL. */
export function normalizeSeed(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') throw new Error('a URL is required')
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`not a usable URL: ${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('only http and https URLs are supported')
  parsed.hash = ''
  return parsed
}

/** Host of one URL without a leading `www.`. */
function bareHost(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** Whether a link stays on the seed site, including its subdomains. */
export function sameSiteUrl(candidate, seedHost) {
  const host = bareHost(candidate)
  return host === seedHost || host.endsWith(`.${seedHost}`)
}

/** Compile a substring or `/regex/flags` filter. */
export function compileMatcher(pattern) {
  if (pattern === undefined || pattern === null || String(pattern).trim() === '') return undefined
  const value = String(pattern).trim()
  if (value.startsWith('/') && value.lastIndexOf('/') > 0) {
    const end = value.lastIndexOf('/')
    try {
      const expression = new RegExp(value.slice(1, end), value.slice(end + 1) || 'i')
      return candidate => expression.test(candidate)
    } catch {
      // A malformed expression falls back to substring matching.
    }
  }
  return candidate => candidate.includes(value)
}

/** Read robots.txt for one origin. */
async function readRobots(origin, signal, timeoutMs) {
  try {
    const document = await fetchDocument(`${origin}/robots.txt`, {
      signal,
      timeoutMs,
      maxBytes: 256 * 1024,
      accept: 'text/plain,*/*',
    })
    if (!/text\/plain|text\//i.test(document.contentType) && document.text.trim().startsWith('<')) {
      return { found: false, text: '', parsed: { sitemaps: [], rules: [] } }
    }
    return { found: true, text: document.text, parsed: parseRobots(document.text, origin) }
  } catch {
    return { found: false, text: '', parsed: { sitemaps: [], rules: [] } }
  }
}

/**
 * Read up to `budget` sitemap documents from robots declarations and defaults.
 * @returns one report per sitemap with URL counts and samples.
 */
async function readSitemaps(origin, declared, signal, timeoutMs, budget = 3) {
  const candidates = []
  const seen = new Set()
  for (const url of declared) {
    if (!seen.has(url)) {
      seen.add(url)
      candidates.push(url)
    }
  }
  for (const path of ['/sitemap.xml', '/sitemap_index.xml']) {
    const url = `${origin}${path}`
    if (!seen.has(url)) {
      seen.add(url)
      candidates.push(url)
    }
  }
  const reports = []
  let fetches = 0
  let childFetches = 0
  for (const candidate of candidates) {
    if (reports.length >= budget || fetches >= 5) break
    try {
      const document = await fetchDocument(candidate, {
        signal,
        timeoutMs: Math.min(timeoutMs, 9000),
        maxBytes: 1_500_000,
        accept: 'application/xml,text/xml,*/*',
      })
      fetches += 1
      const parsed = parseSitemap(document.text)
      if (parsed.urls.length === 0 && parsed.sitemaps.length === 0) continue
      const report = {
        url: candidate,
        kind: parsed.isIndex ? 'sitemap index' : 'url list',
        urls: parsed.urls.length,
        children: parsed.sitemaps.length,
        samples: parsed.urls.slice(0, 5).map(entry => entry.url),
        latest: parsed.urls.map(entry => entry.lastmod).filter(Boolean).sort().at(-1),
        ...document.truncated ? { truncated: true } : {},
      }
      if (parsed.isIndex && parsed.sitemaps.length > 0 && childFetches < 2 && fetches < 6) {
        try {
          const child = await fetchDocument(parsed.sitemaps[0].url, {
            signal,
            timeoutMs,
            maxBytes: 4 * 1024 * 1024,
            accept: 'application/xml,text/xml,*/*',
          })
          fetches += 1
          childFetches += 1
          const childParsed = parseSitemap(child.text)
          report.firstChild = parsed.sitemaps[0].url
          report.firstChildUrls = childParsed.urls.length
          report.samples = childParsed.urls.slice(0, 5).map(entry => entry.url)
        } catch {
          // The index itself is still useful.
        }
      }
      reports.push(report)
    } catch {
      // A missing sitemap is expected on many sites.
    }
  }
  return reports
}

/** Read the newest items from up to two declared feeds. */
async function readFeeds(feeds, signal, timeoutMs, feedBudget = 2, itemBudget = 4) {
  const reports = []
  for (const feed of feeds.slice(0, feedBudget)) {
    try {
      const document = await fetchDocument(feed.url, {
        signal,
        timeoutMs,
        maxBytes: 2 * 1024 * 1024,
        accept: 'application/rss+xml,application/atom+xml,application/xml,text/xml,*/*',
      })
      const parsed = parseFeed(document.text, document.finalUrl, itemBudget)
      reports.push({
        url: feed.url,
        title: parsed.title === '' ? feed.title : parsed.title,
        type: feed.type,
        items: parsed.items,
      })
    } catch {
      reports.push({ url: feed.url, title: feed.title, type: feed.type, items: [], error: 'feed could not be read' })
    }
  }
  return reports
}

/**
 * Report how one site is organized: metadata, robots rules, sitemaps, feeds,
 * and the shape of its link graph.
 * @param options - seed URL, cancellation, and per-request budget.
 * @returns the discovery report.
 */
export async function discoverSite(options) {
  const { url, signal, timeoutMs = 15_000 } = options
  const seed = normalizeSeed(url)
  const origin = seed.origin
  const seedHost = bareHost(seed.toString())
  const [page, robots] = await Promise.all([
    fetchDocument(seed.toString(), { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 }),
    readRobots(origin, signal, timeoutMs),
  ])
  const metadata = extractMetadata(page.text, page.finalUrl)
  const links = extractLinks(page.text, page.finalUrl)
  const internal = links.filter(link => sameSiteUrl(link.url, seedHost))
  const external = links.filter(link => !sameSiteUrl(link.url, seedHost))
  const feeds = findFeedLinks(page.text, page.finalUrl)
  // Sitemaps and feeds are supporting detail: cap their share of the call so one
  // slow host cannot turn discovery into a timeout.
  const detailSignal = budgetSignal(signal, 8000)
  const [sitemaps, feedReports] = await Promise.all([
    readSitemaps(origin, robots.parsed.sitemaps, detailSignal, timeoutMs),
    readFeeds(feeds, detailSignal, timeoutMs),
  ])
  return {
    url: seed.toString(),
    finalUrl: page.finalUrl,
    origin,
    title: metadata.title,
    description: metadata.description,
    siteName: metadata.siteName,
    lang: metadata.lang,
    robots: {
      found: robots.found,
      sitemapDeclarations: robots.parsed.sitemaps,
      disallowRules: robots.parsed.rules.filter(rule => !rule.allow).length,
      allowRules: robots.parsed.rules.filter(rule => rule.allow).length,
    },
    sitemaps,
    feeds: feedReports,
    links: {
      internal: internal.length,
      external: external.length,
      samples: internal.slice(0, 8),
    },
  }
}

/** Build a short excerpt around the first matching query term. */
function excerptFor(text, terms, radius = 220) {
  const haystack = text.toLowerCase()
  let at = -1
  for (const term of terms) {
    const index = haystack.indexOf(term.toLowerCase())
    if (index >= 0 && (at < 0 || index < at)) at = index
  }
  if (at < 0) return truncateAtBoundary(text.slice(0, radius * 2).trim(), radius * 2)
  const start = Math.max(0, at - radius)
  const end = Math.min(text.length, at + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).trim()}${suffix}`
}

/**
 * Crawl one site breadth-first and return per-page digests, optionally ranked by
 * keyword relevance.
 * @param options - seed, depth, page cap, filters, keyword, and cancellation.
 * @returns crawled page digests plus crawl statistics.
 */
export async function crawlSite(options) {
  const {
    url,
    depth = 1,
    maxPages = 8,
    sameSite = true,
    include,
    exclude,
    query,
    maxCharsPerPage = 2500,
    signal,
    timeoutMs = 15_000,
  } = options
  const seed = normalizeSeed(url)
  const seedHost = bareHost(seed.toString())
  const includeMatcher = compileMatcher(include)
  const excludeMatcher = compileMatcher(exclude)
  const terms = query === undefined || query.trim() === '' ? [] : queryTokens(query)
  const robots = await readRobots(seed.origin, signal, timeoutMs)

  const accepted = (candidate) => {
    let parsed
    try {
      parsed = new URL(candidate)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (sameSite && !sameSiteUrl(candidate, seedHost)) return false
    // Feeds, assets, and documents are not pages worth crawling.
    if (/\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|json|xml|rss|atom|pdf|zip|gz|tgz|tar|mp4|mp3|wav|woff2?|ttf|eot|docx?|xlsx?|pptx?)$/i.test(parsed.pathname)) return false
    if (!robotsAllows(robots.parsed.rules, `${parsed.pathname}${parsed.search}`)) return false
    const text = parsed.toString()
    if (excludeMatcher !== undefined && excludeMatcher(text)) return false
    if (includeMatcher !== undefined && !includeMatcher(text)) return false
    return true
  }

  const queue = [{ url: seed.toString(), depth: 0 }]
  const seen = new Set([normalizeKey(seed.toString())])
  const pages = []
  const errors = []
  let fetched = 0
  const budgetMs = Math.max(10_000, timeoutMs * Math.min(6, Math.max(2, maxPages)))
  const deadline = Date.now() + budgetMs

  while (queue.length > 0 && pages.length < maxPages && Date.now() < deadline) {
    const batch = queue.splice(0, Math.min(3, maxPages - pages.length))
    const settled = await Promise.all(batch.map(async (item) => {
      // The start page is fetched even when include/exclude only describe the
      // links worth following; otherwise a filtered crawl could not begin.
      if (item.depth > 0 && !accepted(item.url)) return { skipped: true, url: item.url }
      try {
        const document = await fetchDocument(item.url, { signal, timeoutMs, maxBytes: 3 * 1024 * 1024 })
        fetched += 1
        const metadata = extractMetadata(document.text, document.finalUrl)
        const main = extractMainHtml(document.text)
        const text = htmlToMarkdown(main, { baseUrl: document.finalUrl, keepLinks: false, maxChars: maxCharsPerPage * 4 })
        const plain = plainText(text)
        const score = terms.length === 0 ? 0 : termCoverage(terms, `${metadata.title}\n${plain}`)
        const excerpt = terms.length === 0
          ? truncateAtBoundary(text.slice(0, Math.max(400, maxCharsPerPage)).trim(), maxCharsPerPage)
          : excerptFor(text, terms)
        const links = extractLinks(document.text, document.finalUrl)
        return {
          page: {
            url: document.finalUrl,
            depth: item.depth,
            title: metadata.title,
            score: Number(score.toFixed(2)),
            chars: plain.length,
            publishedAt: metadata.publishedAt,
            excerpt,
          },
          links,
        }
      } catch (error) {
        errors.push({ url: item.url, error: String(error?.message ?? error).slice(0, 160) })
        return { failed: true }
      }
    }))
    for (const outcome of settled) {
      if (outcome.page !== undefined) {
        pages.push(outcome.page)
        if (outcome.page.depth >= depth) continue
        // Filter before queueing: a filtered crawl must not spend its budget
        // walking links that can never be followed.
        const candidates = (outcome.links ?? []).filter(link => accepted(link.url)).slice(0, 200)
        for (const link of candidates) {
          const key = normalizeKey(link.url)
          if (seen.has(key)) continue
          seen.add(key)
          if (queue.length + pages.length >= maxPages * 6) continue
          queue.push({ url: link.url, depth: outcome.page.depth + 1 })
        }
      }
    }
    if (fetched >= maxPages) break
  }

  pages.sort((left, right) => terms.length === 0
    ? left.depth - right.depth
    : right.score - left.score || left.depth - right.depth)
  return {
    url: seed.toString(),
    mode: 'crawl',
    depth,
    pages: pages.slice(0, maxPages),
    onTopic: terms.length === 0 ? pages.length : pages.filter(page => page.score > 0).length,
    crawled: fetched,
    discovered: seen.size,
    robots: { found: robots.found, disallowRules: robots.parsed.rules.filter(rule => !rule.allow).length },
    errors: errors.slice(0, 5),
    query: query ?? undefined,
  }
}

/** Normalized URL used as a crawl key. */
function normalizeKey(url) {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) parsed.pathname = parsed.pathname.slice(0, -1)
    return parsed.toString()
  } catch {
    return url
  }
}
