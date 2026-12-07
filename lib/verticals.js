/**
 * Vertical indexes for the deep-research tools. Each provider is a public JSON
 * or Atom endpoint that needs no key, so the tools reach scientific literature,
 * programmer discussions, package metadata, and Q&A threads that a general web
 * search returns only indirectly.
 */

import { fetchDocument, fetchJson } from './http.js'
import { decodeEntities, normalizeDate, plainText, truncateAtBoundary } from './html.js'
import { queryTokens, termCoverage } from './search.js'

/** Trim a snippet to a readable length without leaving a trailing line marker. */
function clip(value, maxChars = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text
  return truncateAtBoundary(text, maxChars).replace(/\s*…$/, '…')
}

/** Drop duplicates by URL and by normalized title, keeping the first. */
function dedupe(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const url = String(item.url ?? '').replace(/#.*$/, '').toLowerCase()
    const title = String(item.title ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} ]/gu, '')
    if (url === '' || seen.has(url) || (title !== '' && seen.has(`t:${title}`))) continue
    seen.add(url)
    if (title !== '') seen.add(`t:${title}`)
    out.push(item)
  }
  return out
}

/** Unix seconds to ISO. */
function fromUnix(seconds) {
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : undefined
}

/** Interleave several ranked lists, skipping duplicates. */
function interleave(lists, limit) {
  const seen = new Set()
  const out = []
  const depth = Math.max(0, ...lists.map(list => list.length))
  for (let rank = 0; rank < depth; rank++) {
    for (const list of lists) {
      const item = list[rank]
      if (item === undefined) continue
      const key = item.url.replace(/#.*$/, '')
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
      if (out.length >= limit) return out
    }
  }
  return out
}

/** First XML tag text from an entry. */
function xmlTag(xml, name) {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, 'i').exec(xml)
  if (match === null) return undefined
  return decodeEntities(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim()
}

/**
 * Build an arXiv query that requires every term, quoted so hyphenated phrases
 * stay intact. A single long phrase match is too strict and arXiv then answers
 * with unrelated papers, so the AND form is both stricter and more precise.
 */
function arxivExpression(query) {
  const terms = query.split(/\s+/).map(term => term.trim()).filter(term => term !== '').slice(0, 8)
  if (terms.length === 0) return 'all:""'
  return terms.map(term => `all:"${term.replace(/"/g, '')}"`).join(' AND ')
}

/**
 * Search arXiv's Atom API.
 * @returns normalized results.
 */
async function searchArxiv(query, limit, offset, signal, timeoutMs) {
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(arxivExpression(query))}&start=${offset}&max_results=${Math.max(1, Math.min(50, limit))}&sortBy=relevance`
  const document = await fetchDocument(url, { signal, timeoutMs, maxBytes: 2 * 1024 * 1024, accept: 'application/atom+xml,application/xml,*/*' })
  return parseArxiv(document.text)
}

/** Parse an arXiv Atom response. */
export function parseArxiv(xml) {
  const results = []
  for (const match of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const entry = match[1]
    const title = plainText(xmlTag(entry, 'title') ?? '')
    const absLink = /<id>([\s\S]*?)<\/id>/i.exec(entry)?.[1]?.trim()
    const link = /<link\b[^>]*rel="alternate"[^>]*href="([^"]+)"/i.exec(entry)?.[1]
      ?? /<link\b[^>]*href="([^"]+)"/i.exec(entry)?.[1]
      ?? absLink
    if (title === '' || link === undefined) continue
    const url = link.replace(/^http:/, 'https:')
    const summary = plainText(xmlTag(entry, 'summary') ?? '')
    const authors = [...entry.matchAll(/<author\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/gi)].map(m => plainText(m[1]))
    const published = xmlTag(entry, 'published')
    results.push({
      title,
      url,
      snippet: clip(`${authors.length > 0 ? `${authors.slice(0, 3).join(', ')}${authors.length > 3 ? ' et al.' : ''} — ` : ''}${summary}`),
      publishedAt: normalizeDate(published),
      extra: 'arXiv',
    })
  }
  return results
}

/**
 * Search Crossref's works API.
 * @returns normalized results.
 */
async function searchCrossref(query, limit, signal, timeoutMs) {
  const url = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(query)}&rows=${Math.max(1, Math.min(50, limit))}&select=DOI,title,author,issued,URL,container-title,abstract,type&mailto=deep-research@localhost.invalid`
  const { json } = await fetchJson(url, { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 })
  return parseCrossref(json)
}

/** Parse a Crossref work list. */
export function parseCrossref(json) {
  const items = json?.message?.items
  if (!Array.isArray(items)) return []
  const results = []
  for (const item of items) {
    const title = plainText(Array.isArray(item?.title) ? item.title[0] : item?.title ?? '')
    if (title === '') continue
    const doi = typeof item.DOI === 'string' ? item.DOI : ''
    const url = typeof item.URL === 'string' ? item.URL : doi === '' ? '' : `https://doi.org/${doi}`
    if (url === '') continue
    const authors = Array.isArray(item.author)
      ? item.author.slice(0, 3).map(author => [author.given, author.family].filter(Boolean).join(' ')).filter(Boolean)
      : []
    const parts = item.issued?.['date-parts']?.[0]
    const publishedAt = Array.isArray(parts) && parts.every(value => Number.isFinite(Number(value)))
      ? normalizeDate(parts.map((value, index) => index === 0 ? String(value) : String(value).padStart(2, '0')).join('-'))
      : undefined
    const container = plainText(Array.isArray(item['container-title']) ? item['container-title'][0] : item['container-title'] ?? '')
    const abstract = plainText(String(item.abstract ?? '').replace(/<[^>]+>/g, ' '))
    const snippet = [authors.length > 0 ? `${authors.join(', ')}${authors.length === 3 ? ' et al.' : ''}` : '', container, abstract].filter(Boolean).join(' · ')
    results.push({ title, url, snippet: clip(snippet), publishedAt, extra: doi === '' ? 'Crossref' : `DOI ${doi}` })
  }
  return results
}

/** Whether a query looks biomedical enough for PubMed to add value. */
function isBiomedical(query) {
  return /gene|protein|cell|clinical|patient|cancer|disease|medical|medicine|biolog|neuro|drug|health|sars|covid|tumor|therapy|diagnos/i.test(query)
}

/**
 * Search PubMed through E-utilities.
 * @returns normalized results.
 */
async function searchPubMed(query, limit, signal, timeoutMs) {
  const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmode=json&retmax=${Math.max(1, Math.min(20, limit))}&sort=relevance`
  const { json } = await fetchJson(searchUrl, { signal, timeoutMs, maxBytes: 1024 * 1024 })
  const ids = json?.esearchresult?.idlist
  if (!Array.isArray(ids) || ids.length === 0) return []
  const summaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(',')}`
  const { json: summary } = await fetchJson(summaryUrl, { signal, timeoutMs, maxBytes: 2 * 1024 * 1024 })
  return parsePubMed(summary, ids)
}

/** Parse an E-summary response into results in the search order. */
export function parsePubMed(summary, ids) {
  const results = []
  const docsum = summary?.result
  if (docsum === undefined) return results
  for (const id of ids) {
    const item = docsum[id]
    if (item === undefined) continue
    const title = plainText(item.title ?? '')
    if (title === '') continue
    const authors = Array.isArray(item.authors) ? item.authors.slice(0, 3).map(author => author.name).filter(Boolean) : []
    const journal = item.fulljournalname ?? item.source ?? ''
    results.push({
      title,
      url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
      snippet: clip([authors.join(', '), journal, item.pubdate].filter(Boolean).join(' · ')),
      publishedAt: normalizeDate(item.pubdate),
      extra: `PMID ${id}`,
    })
  }
  return results
}

/**
 * Search academic literature across arXiv, Crossref, and PubMed.
 * @returns interleaved results plus provider notes.
 */
export async function searchAcademic({ queries, limit, page, signal, timeoutMs = 20_000 }) {
  const perQuery = Math.max(4, Math.min(30, limit))
  const offset = (Math.max(1, page) - 1) * perQuery
  const arxivLists = []
  const crossrefLists = []
  const pubmedLists = []
  const biomedical = isBiomedical(queries.join(' '))
  const jobs = []
  for (const query of queries) {
    jobs.push(searchArxiv(query, perQuery, offset, signal, timeoutMs).then(list => arxivLists.push(list), () => []))
    jobs.push(searchCrossref(query, perQuery, signal, timeoutMs).then(list => crossrefLists.push(list), () => []))
    if (biomedical) jobs.push(searchPubMed(query, perQuery, signal, timeoutMs).then(list => pubmedLists.push(list), () => []))
  }
  await Promise.all(jobs)
  // arXiv matches every query term, so it leads; PubMed and Crossref follow as
  // supporting literature. A result must mention at least two query terms (or
  // every term of a one-term query) to count as an answer rather than filler
  // from a provider's fuzzy matcher.
  const terms = queryTokens(queries.join(' '))
  const providerBoost = { arXiv: 0.03, PubMed: 0.02, Crossref: 0.01 }
  const required = Math.min(2, Math.max(1, terms.length))
  const scored = dedupe([...arxivLists.flat(), ...pubmedLists.flat(), ...crossrefLists.flat()]).map((item) => {
    const label = String(item.extra ?? '')
    const boost = label.startsWith('arXiv') ? providerBoost.arXiv : label.startsWith('PMID') ? providerBoost.PubMed : providerBoost.Crossref
    const text = `${item.title} ${item.snippet ?? ''}`.toLowerCase()
    const hits = terms.reduce((total, term) => total + (text.includes(term) ? 1 : 0), 0)
    return { item, hits, score: termCoverage(terms, text) + boost }
  })
  const relevant = scored.filter(entry => terms.length === 0 || entry.hits >= required)
  const ranked = (relevant.length > 0 ? relevant : scored).sort((left, right) => right.score - left.score)
  const results = ranked.slice(0, limit).map(entry => entry.item)
  const notes = []
  if (scored.length === 0) notes.push('arXiv, Crossref, and PubMed all failed; try again or use source "web".')
  if (!biomedical) notes.push('PubMed is added only for biomedical queries.')
  const providers = []
  for (const result of results) {
    const label = String(result.extra ?? '')
    const name = label.startsWith('arXiv') ? 'arXiv' : label.startsWith('PMID') ? 'PubMed' : 'Crossref'
    if (!providers.includes(name)) providers.push(name)
  }
  return { source: 'academic', results, notes, providers }
}

/**
 * Search Hacker News stories through Algolia.
 * @returns normalized results.
 */
export async function searchDiscussions({ queries, limit, page, signal, timeoutMs = 20_000 }) {
  const hits = Math.max(4, Math.min(50, limit))
  const numeric = Math.max(0, (Math.max(1, page) - 1) * hits)
  const lists = []
  for (const query of queries) {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=${hits}&page=${Math.max(0, Math.floor(numeric / hits))}`
    try {
      const { json } = await fetchJson(url, { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 })
      const list = Array.isArray(json?.hits) ? json.hits.map((hit) => {
        const link = String(hit.url ?? `https://news.ycombinator.com/item?id=${hit.objectID}`).replace(/#.*$/, '')
        return {
          title: plainText(hit.title ?? hit.story_title ?? ''),
          url: link,
          snippet: clip([`${hit.points ?? 0} points · ${hit.num_comments ?? 0} comments`, plainText(hit.story_text ?? '')].filter(Boolean).join(' — ')),
          publishedAt: normalizeDate(hit.created_at),
          extra: 'Hacker News',
        }
      }).filter(item => item.title !== '' && /^https?:\/\//.test(item.url)) : []
      lists.push(list)
    } catch {
      // One failed query still leaves the others.
    }
  }
  const results = interleave(lists, limit)
  return {
    source: 'discussions',
    results,
    notes: results.length === 0 ? ['Hacker News returned no matching stories.'] : [],
    providers: ['Hacker News'],
  }
}

/**
 * Search the npm registry.
 * @returns normalized results.
 */
export async function searchPackages({ queries, limit, page, signal, timeoutMs = 20_000 }) {
  const size = Math.max(4, Math.min(30, limit))
  const from = (Math.max(1, page) - 1) * size
  const lists = []
  for (const query of queries) {
    const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${size}&from=${from}`
    try {
      const { json } = await fetchJson(url, { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 })
      const list = Array.isArray(json?.objects) ? json.objects.map((entry) => {
        const pkg = entry.package ?? {}
        const downloads = entry.downloads?.monthly
        return {
          title: typeof pkg.name === 'string' ? pkg.name : '',
          url: typeof pkg.links?.npm === 'string' ? pkg.links.npm : `https://www.npmjs.com/package/${pkg.name}`,
          snippet: clip([pkg.version === undefined ? '' : `v${pkg.version}`, pkg.description ?? '', downloads === undefined ? '' : `${downloads} downloads/month`].filter(Boolean).join(' · ')),
          publishedAt: normalizeDate(pkg.date),
          extra: 'npm',
        }
      }).filter(item => item.title !== '') : []
      lists.push(list)
    } catch {
      // Keep other queries.
    }
  }
  const results = interleave(lists, limit)
  return { source: 'packages', results, notes: results.length === 0 ? ['npm search returned nothing.'] : [], providers: ['npm'] }
}

/**
 * Search Stack Exchange through its public API.
 * @returns normalized results.
 */
export async function searchQa({ queries, limit, page, signal, timeoutMs = 20_000 }) {
  const size = Math.max(4, Math.min(30, limit))
  const from = Math.max(1, page)
  const lists = []
  for (const query of queries) {
    const url = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=${size}&page=${from}&filter=default`
    try {
      const { json } = await fetchJson(url, { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 })
      const list = Array.isArray(json?.items) ? json.items.map(item => ({
        title: plainText(item.title ?? ''),
        url: item.link,
        snippet: clip([item.is_answered === true ? 'answered' : 'unanswered', `${item.score ?? 0} votes`, `${item.answer_count ?? 0} answers`, Array.isArray(item.tags) ? item.tags.slice(0, 4).join(' ') : ''].filter(Boolean).join(' · ')),
        publishedAt: fromUnix(item.creation_date),
        extra: 'Stack Overflow',
      })).filter(item => item.title !== '' && typeof item.url === 'string') : []
      lists.push(list)
    } catch {
      // Keep other queries.
    }
  }
  const results = interleave(lists, limit)
  const notes = []
  if (results.length === 0) notes.push('Stack Exchange returned nothing; its anonymous quota may be exhausted.')
  return { source: 'qa', results, notes, providers: ['Stack Overflow'] }
}
