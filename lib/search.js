/**
 * Web search over the engines reachable from a host without an API key:
 * Bing's desktop results, 360 Search's desktop results, and Marginalia's
 * small-web index (which answers a short anti-bot challenge first).
 *
 * Bing owns broad every-day coverage, 360 owns the Chinese web, and Marginalia
 * reaches the independent, technical, long-form part of the web that the large
 * engines under-rank. Results from several queries and engines are merged with
 * reciprocal-rank fusion so agreement between engines wins while a hit only one
 * engine found still appears.
 */

import { fetchDocument } from './http.js'
import { findDate, normalizeDate, plainText, resolveUrl, truncateAtBoundary } from './html.js'

/** Query freshness windows expressed in minutes, as Bing expects them. */
export const FRESHNESS_AGE_MINUTES = {
  day: 1440,
  week: 10080,
  month: 43200,
  year: 525600,
}

/** Hosts that belong to the search frontends themselves, never to results. */
const ENGINE_HOSTS = [
  'bing.com', 'bing.net', 'microsoft.com', 'msn.com', 'microsofttranslator.com',
  'so.com', '360.cn', '360tres.com', '360kan.com', 'qhimg.com', 'hao.360.com',
  'marginalia.nu', 'marginalia-search.com',
  'baidu.com', 'bdstatic.com', 'sogou.com', 'sogoucdn.com', 'go.microsoft.com', 'aka.ms',
]

/** Whether a URL belongs to a search frontend or its CDNs. */
export function isEngineHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return ENGINE_HOSTS.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  } catch {
    return true
  }
}

/** Canonical dedupe key for a result URL. */
export function canonicalKey(url) {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    for (const name of [
      'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
      'spm', 'from', 'src', 'ref', 'ref_src', 'share_source', 'share_medium', 'scene',
      'fbclid', 'gclid', 'msclkid', 'yclid', 'vd_source',
    ]) {
      parsed.searchParams.delete(name)
    }
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) parsed.pathname = parsed.pathname.slice(0, -1)
    return parsed.toString()
  } catch {
    return url
  }
}

/** Split a search page into per-result blocks on one repeating marker. */
function splitBlocks(html, marker) {
  const scanner = new RegExp(marker.source, marker.flags.includes('g') ? marker.flags : `${marker.flags}g`)
  const blocks = []
  let start = -1
  for (let match = scanner.exec(html); match !== null; match = scanner.exec(html)) {
    if (start >= 0) blocks.push(html.slice(start, match.index))
    start = match.index
  }
  if (start >= 0) blocks.push(html.slice(start))
  return blocks
}

/** Resolve possibly protocol-less result hrefs. */
function normalizeHref(href) {
  const raw = String(href ?? '').trim()
  if (raw === '' || raw.startsWith('#') || /^(?:javascript|mailto|tel|data):/i.test(raw)) return undefined
  if (/^\/\//.test(raw)) return `https:${raw}`
  if (!/^https?:\/\//i.test(raw)) return undefined
  return raw
}

/** Unwrap a Bing click-tracking URL into the destination URL. */
function unwrapBingUrl(href, baseUrl) {
  const absolute = resolveUrl(href, baseUrl) ?? normalizeHref(href)
  if (absolute === undefined) return undefined
  try {
    const parsed = new URL(absolute)
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u')
      if (encoded !== null && encoded !== '') {
        const payload = encoded.startsWith('a1') ? encoded.slice(2) : encoded
        const decoded = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
      return undefined
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

/** Trim engine decorations from a snippet: leading dates and trailing chrome. */
export function tidySnippet(value) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim()
  text = text.replace(/^(?:\d{4}年\d{1,2}月\d{1,2}日|\d{4}[-/]\d{1,2}[-/]\d{1,2}|[A-Za-z]{3,9}\.? \d{1,2}, \d{4}|\d{1,2}\s*小时前|\d{1,2}\s*天前|昨天)\s*[·•｜|\-–]\s*/, '')
  text = text.replace(/\s*(?:Read more|阅读更多|展开全部|查看更多)\s*$/i, '')
  text = text.replace(/[·•]\s*$/, '')
  return text.trim()
}

/** Convert a relative Chinese timestamp ("3小时前") into an ISO date. */
export function parseRelativeDate(value) {
  const text = String(value ?? '')
  const now = Date.now()
  const minutes = /(\d+)\s*分钟前/.exec(text)
  if (minutes !== null) return new Date(now - Number(minutes[1]) * 60_000).toISOString()
  const hours = /(\d+)\s*(?:小时|个小时)前/.exec(text)
  if (hours !== null) return new Date(now - Number(hours[1]) * 3_600_000).toISOString()
  const days = /(\d+)\s*天前/.exec(text)
  if (days !== null) return new Date(now - Number(days[1]) * 86_400_000).toISOString()
  if (/昨天/.test(text)) return new Date(now - 86_400_000).toISOString()
  if (/刚刚|今天/.test(text)) return new Date(now).toISOString()
  const monthDay = /(\d{1,2})月(\d{1,2})日/.exec(text)
  if (monthDay !== null) {
    const year = new Date().getFullYear()
    return new Date(`${year}-${monthDay[1].padStart(2, '0')}-${monthDay[2].padStart(2, '0')}T00:00:00Z`).toISOString()
  }
  return undefined
}

/** Parse Bing's desktop result page. */
function parseBing(html, pageUrl) {
  const results = []
  for (const block of splitBlocks(html, /<li class="b_algo"/gi)) {
    if (/class="b_ad"/.test(block)) continue
    const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(block)
    const anchor = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(heading?.[1] ?? '')
    if (anchor === null) continue
    const url = unwrapBingUrl(anchor[1], pageUrl)
    if (url === undefined || isEngineHost(url)) continue
    const title = plainText(anchor[2])
    if (title.length < 2) continue
    const caption = /<p\b[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      ?? /<div\b[^>]*class="b_caption"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
      ?? /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    results.push({
      title,
      url,
      snippet: caption === null ? '' : tidySnippet(plainText(caption[1])),
      publishedAt: findDate(block),
    })
  }
  return results
}

/** Parse 360 Search's desktop result page, which publishes each real URL in `data-mdurl`. */
function parseSo(html) {
  const results = []
  for (const block of splitBlocks(html, /<li class="res-list"/gi)) {
    const heading = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block)
    const anchor = /<a\b[^>]*data-mdurl="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(heading?.[1] ?? block)
    if (anchor === null) continue
    const url = normalizeHref(anchor[1])
    if (url === undefined || isEngineHost(url)) continue
    const title = plainText(anchor[2]).replace(/^反馈\s*/, '')
    if (title.length < 2) continue
    const summary = /<span\b[^>]*class="[^"]*res-list-summary[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block)
      ?? /<p\b[^>]*class="[^"]*(?:res-desc|res-comm-con)[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      ?? /<div\b[^>]*class="[^"]*res-desc[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const recency = /(\d{1,2}\s*小时前|\d{1,2}\s*天前|昨天|\d{1,2}月\d{1,2}日)/.exec(plainText(block.slice(0, 1200)))
    results.push({
      title,
      url,
      snippet: summary === null ? '' : tidySnippet(plainText(summary[1])),
      publishedAt: recency === null ? findDate(block) : parseRelativeDate(recency[1]),
    })
  }
  return results
}

/** Marginalia challenge token cache; the token survives several searches. */
let marginaliaToken
let marginaliaTokenExpiry = 0

/** Parse Marginalia's classic result page. */
function parseMarginalia(html) {
  const results = []
  for (const block of splitBlocks(html, /<section[^>]*class="[^"]*search-result[^"]*"/gi)) {
    const titleAnchor = /<h2[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (titleAnchor === null) continue
    const url = normalizeHref(titleAnchor[1])
    if (url === undefined || isEngineHost(url)) continue
    const description = /<p\b[^>]*class="description"[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    results.push({
      title: plainText(titleAnchor[2]),
      url,
      snippet: description === null ? '' : tidySnippet(plainText(description[1])),
    })
  }
  return results
}

/** Last-resort extraction for an engine whose layout changed. */
function parseGeneric(html, pageUrl) {
  const results = []
  const seen = new Set()
  for (const match of html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]{0,400}?)<\/a>/gi)) {
    const url = unwrapBingUrl(match[1], pageUrl)
    if (url === undefined || isEngineHost(url)) continue
    const title = plainText(match[2])
    if (title.length < 8 || title.length > 220) continue
    const key = canonicalKey(url)
    if (seen.has(key)) continue
    seen.add(key)
    const context = plainText(html.slice(match.index + match[0].length, match.index + match[0].length + 700))
    results.push({ title, url, snippet: tidySnippet(context.slice(0, 280)) })
    if (results.length >= 30) break
  }
  return results
}

/** Blocked-page signatures that mean the engine refused to answer. */
const BLOCKED_PATTERNS = [
  /百度安全验证|wappass\.baidu\.com|bioc-static\.cdn\.bcebos\.com/,
  /antispider|请输入验证码|请完成下方验证/,
  /captcha|challenge-platform|Just a moment|Checking your browser/i,
]

/** Whether a search response is an anti-bot page rather than results. */
export function looksBlocked(html) {
  return BLOCKED_PATTERNS.some(pattern => pattern.test(html.slice(0, 6000)))
}

/** Engine adapters: URL building, request shape, and markup parsing. */
export const ENGINES = {
  bing: {
    id: 'bing',
    label: 'Bing',
    mobile: false,
    /** Bing ignores every term it cannot match, so a very rare English phrase can drift. */
    buildUrl({ query, limit, page, freshness, market }) {
      const params = new URLSearchParams()
      params.set('q', query)
      params.set('count', String(Math.min(30, Math.max(10, limit + 8))))
      params.set('mkt', market)
      params.set('setlang', market === 'zh-CN' ? 'zh-hans' : 'en')
      if (page > 1) params.set('first', String(1 + (page - 1) * 10))
      if (freshness !== 'any') params.set('qft', `+filterui:age-lt${FRESHNESS_AGE_MINUTES[freshness]}`)
      return `https://www.bing.com/search?${params.toString()}`
    },
    parse: parseBing,
  },
  so: {
    id: 'so',
    label: '360 Search',
    mobile: false,
    buildUrl({ query, page }) {
      const params = new URLSearchParams()
      params.set('q', query)
      if (page > 1) params.set('pn', String(page))
      return `https://www.so.com/s?${params.toString()}`
    },
    parse: parseSo,
  },
  marginalia: {
    id: 'marginalia',
    label: 'Marginalia',
    mobile: false,
    base: 'https://old-search.marginalia.nu/search',
    /** Marginalia indexes Latin-script small-web pages, so CJK queries skip it. */
    supports: query => !/[\u3400-\u9fff]/.test(query),
    async fetch(query, { signal, timeoutMs }) {
      const target = `${ENGINES.marginalia.base}?query=${encodeURIComponent(query)}`
      let token = Date.now() < marginaliaTokenExpiry ? marginaliaToken : undefined
      let document = await fetchDocument(token === undefined ? target : `${target}&sst=${token}`, { signal, timeoutMs, maxBytes: 2 * 1024 * 1024 })
      let parsed = parseMarginalia(document.text)
      if (parsed.length > 0) return { text: document.text, finalUrl: document.finalUrl, results: parsed }
      const challenge = /sst=([A-Za-z0-9-]+)/.exec(document.text)
      if (challenge === null) return { text: document.text, finalUrl: document.finalUrl, results: [] }
      marginaliaToken = challenge[1]
      marginaliaTokenExpiry = Date.now() + 10 * 60_000
      document = await fetchDocument(`${target}&sst=${marginaliaToken}`, { signal, timeoutMs, maxBytes: 2 * 1024 * 1024 })
      parsed = parseMarginalia(document.text)
      return { text: document.text, finalUrl: document.finalUrl, results: parsed }
    },
  },
}

/** Common English words that carry no topical signal. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'are', 'was', 'were', 'have',
  'has', 'had', 'into', 'about', 'over', 'under', 'than', 'then', 'they', 'their', 'them', 'there',
  'what', 'when', 'where', 'which', 'while', 'how', 'why', 'not', 'but', 'can', 'could', 'should',
  'would', 'will', 'shall', 'you', 'your', 'our', 'its', 'all', 'any', 'may', 'more', 'most', 'some',
  'such', 'only', 'also', 'use', 'using', 'used', 'does', 'did', 'get', 'got', 'new', 'one', 'two',
])

/**
 * Reduce a query to comparable terms: Latin words plus CJK character bigrams.
 * @param query - the user query.
 * @returns unique terms used for topical overlap checks.
 */
export function queryTokens(query) {
  const text = String(query ?? '').toLowerCase()
  const terms = new Set()
  for (const word of text.match(/[a-z0-9][a-z0-9+#._-]{2,}/g) ?? []) {
    const trimmed = word.replace(/[._-]+$/, '')
    if (trimmed.length >= 3 && !STOPWORDS.has(trimmed)) terms.add(trimmed)
  }
  for (const run of text.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let index = 0; index + 2 <= run.length; index++) terms.add(run.slice(index, index + 2))
  }
  return [...terms]
}

/**
 * Measure how much of a query one result title/snippet covers.
 * @param terms - terms from {@link queryTokens}.
 * @param text - the candidate text.
 * @returns the ratio of query terms present, 0–1.
 */
export function termCoverage(terms, text) {
  if (terms.length === 0) return 1
  const haystack = String(text ?? '').toLowerCase()
  let hit = 0
  for (const term of terms) if (haystack.includes(term)) hit += 1
  return hit / terms.length
}

/**
 * Judge whether an engine answered the actual question, which catches engines
 * that silently rewrite a rare query into a popular unrelated one.
 * @param results - one engine's ordered results for one query.
 * @param terms - terms from {@link queryTokens}.
 * @returns true when at least two of the first five results mention a query term.
 */
function isOnTopic(results, terms) {
  const sample = results.slice(0, 5)
  if (sample.length === 0) return false
  const hits = sample.filter(result => termCoverage(terms, `${result.title} ${result.snippet ?? ''}`) > 0).length
  return hits >= Math.min(2, sample.length)
}

/** BCP-47 Bing market for a region request and query script. */
export function marketFor(region, queries) {
  if (region === 'cn') return 'zh-CN'
  if (region === 'us') return 'en-US'
  return /[\u3400-\u9fff]/.test(queries.join(' ')) ? 'zh-CN' : 'en-US'
}

/** Run one engine for one query. */
async function runEngine(engine, request, signal, timeoutMs) {
  if (engine.supports !== undefined && !engine.supports(request.query)) {
    return { results: [], skipped: true }
  }
  if (typeof engine.fetch === 'function') {
    const outcome = await engine.fetch(request.query, { signal, timeoutMs })
    if (looksBlocked(outcome.text)) return { results: [], blocked: true }
    return {
      results: outcome.results.length > 0 ? outcome.results : parseGeneric(outcome.text, outcome.finalUrl),
      blocked: false,
    }
  }
  const url = engine.buildUrl(request)
  const document = await fetchDocument(url, {
    signal,
    timeoutMs,
    mobile: engine.mobile === true,
    maxBytes: 4 * 1024 * 1024,
    headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  })
  if (looksBlocked(document.text)) return { results: [], blocked: true }
  const results = engine.parse(document.text, document.finalUrl)
  return {
    results: results.length > 0 ? results : parseGeneric(document.text, document.finalUrl),
    blocked: false,
  }
}

/** Merge ranked result lists with reciprocal-rank fusion. */
function fuseResults(lists, limit) {
  const merged = new Map()
  for (const { provider, results } of lists) {
    results.forEach((result, rank) => {
      const key = canonicalKey(result.url)
      const weight = 1 / (60 + rank + 1)
      const existing = merged.get(key)
      if (existing === undefined) {
        merged.set(key, { ...result, url: key, provider, score: weight, providers: [provider] })
        return
      }
      existing.score += weight
      if (!existing.providers.includes(provider)) existing.providers.push(provider)
      if ((existing.snippet ?? '').length < (result.snippet ?? '').length) existing.snippet = result.snippet
      existing.publishedAt ??= result.publishedAt
      if ((existing.title ?? '').length < 3 && (result.title ?? '').length >= 3) existing.title = result.title
    })
  }
  const ranked = [...merged.values()].sort((left, right) => right.score - left.score)
  return {
    results: ranked.slice(0, limit).map(({ score, providers, ...result }) => ({ ...result, providers })),
    candidates: ranked.length,
    truncated: ranked.length > limit,
  }
}

/** Keep only results on the requested site when the filter is set. */
function filterBySite(results, site) {
  const host = String(site).replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').toLowerCase()
  if (host === '') return results
  return results.filter((result) => {
    try {
      const resultHost = new URL(result.url).hostname.toLowerCase().replace(/^www\./, '')
      return resultHost === host || resultHost.endsWith(`.${host}`)
    } catch {
      return false
    }
  })
}

/**
 * Search the web across engines for several queries.
 * @param options - queries, bounds, freshness, region, engines, and cancellation.
 * @returns fused results plus one status row per engine.
 */
export async function searchWeb(options) {
  const {
    queries,
    limit = 12,
    page = 1,
    freshness = 'any',
    region = 'auto',
    engines = ['bing', 'marginalia', 'so'],
    site,
    signal,
    timeoutMs = 20_000,
  } = options
  const market = marketFor(region, queries)
  const selected = engines.map((id) => ENGINES[id]).filter(engine => engine !== undefined)
  if (selected.length === 0) throw new Error(`unknown search engines: ${engines.join(', ')} (available: ${Object.keys(ENGINES).join(', ')})`)
  const status = new Map(selected.map(engine => [engine.id, { id: engine.id, label: engine.label, answered: 0, failed: 0, blocked: 0, skipped: 0, dropped: 0, errors: [] }]))
  const tasks = []
  for (const query of queries) {
    const scoped = site === undefined || site === '' ? query : `${query} site:${site}`
    for (const engine of selected) {
      tasks.push(runEngine(engine, { query: scoped, limit, page, freshness, market }, signal, timeoutMs)
        .then((outcome) => {
          const entry = status.get(engine.id)
          if (outcome.skipped === true) entry.skipped += 1
          else if (outcome.blocked === true) entry.blocked += 1
          else entry.answered += 1
          return {
            query,
            engine: engine.id,
            provider: engine.label,
            results: outcome.skipped === true || outcome.blocked === true ? [] : outcome.results,
          }
        })
        .catch((error) => {
          const entry = status.get(engine.id)
          entry.failed += 1
          const message = String(error?.message ?? error)
          if (entry.errors.length < 2 && !entry.errors.includes(message)) entry.errors.push(message)
          return { query, engine: engine.id, provider: engine.label, results: [] }
        }))
    }
  }
  const outcomes = await Promise.all(tasks)
  // An engine that rewrote a rare query into a popular unrelated one is worse
  // than silence: drop it for that query while any other engine stayed on topic.
  const perQuery = new Map(queries.map(query => [query, queryTokens(query)]))
  const relevant = new Map()
  for (const outcome of outcomes) {
    if (outcome.results.length === 0) continue
    const terms = perQuery.get(outcome.query) ?? []
    const group = relevant.get(outcome.query) ?? []
    group.push({ ...outcome, onTopic: isOnTopic(outcome.results, terms) })
    relevant.set(outcome.query, group)
  }
  const offTopicNotes = []
  const lists = []
  for (const [query, group] of relevant) {
    const onTopic = group.filter(outcome => outcome.onTopic)
    for (const outcome of group) {
      if (onTopic.length > 0 && !outcome.onTopic) {
        status.get(outcome.engine).dropped += 1
        if (offTopicNotes.length < 3 && !offTopicNotes.includes(outcome.provider)) {
          offTopicNotes.push(outcome.provider)
        }
        continue
      }
      lists.push({ provider: outcome.provider, results: outcome.results })
    }
  }
  const fused = fuseResults(lists, limit)
  let siteFiltered = 0
  let output = fused
  if (site !== undefined && site !== '') {
    const kept = filterBySite(fused.results, site)
    siteFiltered = fused.results.length - kept.length
    if (kept.length > 0) output = { ...fused, results: kept }
  }
  const statuses = [...status.values()]
  const notes = []
  // Long multi-term queries are the ones where an engine's fuzzy matcher can
  // attach a result on a single incidental word; drop those while keeping a
  // reasonable floor so a sparse result list is never emptied.
  const termLists = queries.map(query => queryTokens(query)).filter(terms => terms.length >= 4)
  let relevanceDropped = 0
  if (termLists.length === queries.length && termLists.length > 0) {
    const strong = output.results.filter((result) => {
      const text = `${result.title} ${result.snippet ?? ''}`.toLowerCase()
      return termLists.some((terms) => {
        let hits = 0
        for (const term of terms) if (text.includes(term)) hits += 1
        return hits >= 2
      })
    })
    if (strong.length >= Math.min(3, output.results.length)) {
      relevanceDropped = output.results.length - strong.length
      output = { ...output, results: strong }
    }
  }
  if (relevanceDropped > 0) notes.push(`${relevanceDropped} result(s) matched only one query word and were dropped.`)
  if (offTopicNotes.length > 0) {
    notes.push(`${offTopicNotes.join(', ')} returned results unrelated to a query and ${offTopicNotes.length === 1 ? 'was' : 'were'} ignored for that query.`)
  }
  for (const entry of statuses) {
    const parts = []
    if (entry.blocked > 0) parts.push(`${entry.blocked} anti-bot response${entry.blocked === 1 ? '' : 's'}`)
    if (entry.failed > 0) parts.push(`${entry.failed} request failure${entry.failed === 1 ? '' : 's'}`)
    if (entry.skipped > 0) parts.push(`skipped ${entry.skipped} (no support for this script)`)
    if (parts.length > 0) notes.push(`${entry.label}: ${parts.join(', ')}${entry.errors.length > 0 ? ` — ${entry.errors[0]}` : ''}`)
  }
  if (siteFiltered > 0) notes.push(`${siteFiltered} result(s) outside ${site} were dropped.`)
  const answered = statuses.filter(entry => entry.answered > 0).length
  if (output.results.length === 0 && answered === 0) {
    throw new Error(`every search engine failed: ${notes.join('; ') || 'no engine answered'}`)
  }
  return {
    source: 'web',
    queries,
    market,
    page,
    freshness,
    results: output.results,
    candidates: output.candidates,
    truncated: output.truncated,
    engines: statuses,
    notes,
  }
}

/** Re-export the normalizers the verticals share. */
export { normalizeDate, truncateAtBoundary }
