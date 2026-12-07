/**
 * HTML understanding for the deep-research tools: entity decoding, main-content
 * isolation, Markdown rendering with links, page metadata, link and feed
 * discovery, plus RSS/Atom and sitemap/robots parsing.
 *
 * The renderer is deliberately tolerant: real pages nest malformed markup, so
 * unknown tags pass through as text while the block-level tags that carry
 * meaning become Markdown structure.
 */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  middot: '·', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷', laquo: '«', raquo: '»',
  bull: '•', deg: '°', euro: '€', pound: '£', yen: '¥', sect: '§', para: '¶', dagger: '†',
  permil: '‰', prime: '′', Prime: '″', frac12: '½', frac14: '¼', frac34: '¾', sup2: '²', sup3: '³',
  micro: 'µ', shy: '', zwj: '', zwnj: '', lrm: '', rlm: '',
}

/** Elements whose entire content never belongs in extracted text. */
const DROP_ELEMENTS = [
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed',
  'video', 'audio', 'map', 'math', 'head',
]

/** Elements whose content is chrome rather than document text. */
const BOILERPLATE_ELEMENTS = ['nav', 'aside', 'footer', 'header', 'form', 'dialog', 'menu']

/** Class or id hints for boilerplate containers. */
const BOILERPLATE_HINT = /(?:^|[\s"'_@-])(?:nav|navbar|navigation|menu|footer|header|sidebar|side-bar|comment|comments|share|social|related|recommend|advert|ad-slot|adsbygoogle|banner|cookie|consent|subscribe|newsletter|breadcrumb|toolbar|pagination|pager|popup|modal|login|signin|promo|sponsor|widget|masthead|topbar|skip-link|screen-reader|visually-hidden)(?:$|[\s"'_@-])/i

/** Block tags that force a paragraph break. */
const BLOCK_TAGS = new Set([
  'address', 'article', 'blockquote', 'body', 'caption', 'center', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'hgroup', 'hr', 'html', 'legend', 'main',
  'nav', 'p', 'section', 'summary', 'table', 'tbody', 'tfoot', 'thead',
])

/** Inline tags whose content is suppressed entirely. */
const SKIP_INLINE = new Set(['button', 'select', 'option', 'textarea', 'input', 'datalist'])

/** Escape one HTML entity body. */
function decodeEntityBody(body) {
  if (body.startsWith('#')) {
    const hex = body[1] === 'x' || body[1] === 'X'
    const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return undefined
    try {
      return String.fromCodePoint(code)
    } catch {
      return undefined
    }
  }
  const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()]
  return named
}

/**
 * Decode HTML character references, including numeric code points.
 * @param value - text containing entities.
 * @returns the decoded text; unknown entities are preserved verbatim.
 */
export function decodeEntities(value) {
  if (value === undefined || value === null) return ''
  return String(value).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body) => decodeEntityBody(body) ?? match)
}

/** Remove `script`/`style`-class regions and comments. */
export function dropElements(html) {
  let out = String(html ?? '')
  for (const name of DROP_ELEMENTS) {
    out = out.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}\\s*>`, 'gi'), ' ')
    out = out.replace(new RegExp(`<${name}\\b[^>]*\\/>`, 'gi'), ' ')
  }
  return out.replace(/<!--[\s\S]*?-->/g, ' ')
}

/** Strip every tag, decode entities, and collapse whitespace. */
export function plainText(html) {
  return decodeEntities(String(html ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Resolve one href against a base URL, rejecting non-web schemes.
 * @param href - the raw attribute value.
 * @param baseUrl - the page URL used for relative resolution.
 * @returns an absolute http(s) URL, or undefined.
 */
export function resolveUrl(href, baseUrl) {
  const raw = String(href ?? '').trim()
  if (raw === '' || raw.startsWith('#')) return undefined
  if (/^(?:javascript|mailto|tel|data|blob|about|file):/i.test(raw)) return undefined
  try {
    const url = new URL(raw, baseUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

/**
 * Validate and normalize one absolute http(s) URL.
 * @param value - candidate URL.
 * @returns the normalized URL, or undefined when unusable.
 */
export function normalizeUrl(value) {
  const raw = String(value ?? '').trim()
  if (!/^https?:\/\//i.test(raw)) return undefined
  try {
    const url = new URL(raw)
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

/** First capture group of a pattern, or undefined. */
function firstMatch(value, pattern) {
  const match = pattern.exec(value)
  return match?.[1]
}

/**
 * Read every `<meta>` property/content pair plus canonical and language.
 * @param html - the page source.
 * @returns a lowercase property map.
 */
function readMetaMap(html) {
  const map = new Map()
  for (const match of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = match[1] ?? ''
    const key = /\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      ?? /\b(?:property|name|itemprop)\s*=\s*([^\s"'>]+)/i.exec(attrs)?.[1]
    if (key === undefined) continue
    const content = /\bcontent\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs)
    const value = content?.[2] ?? content?.[3] ?? content?.[4]
    if (value === undefined) continue
    const normalizedKey = key.trim().toLowerCase()
    if (!map.has(normalizedKey)) map.set(normalizedKey, decodeEntities(value).trim())
  }
  return map
}

/** Convert a date-ish string to ISO when it parses, else the trimmed original. */
export function normalizeDate(value) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (raw === '') return undefined
  const parsed = Date.parse(raw)
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  const chinese = /^(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(raw)
  if (chinese !== null) {
    const [, year, month, day] = chinese
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  }
  return raw
}

/** Find a publication date in visible text or attributes. */
export function findDate(value) {
  const text = String(value ?? '')
  const iso = /(\d{4})-(\d{2})-(\d{2})[T ]/.exec(text)?.[0]
  if (iso !== undefined) return normalizeDate(iso)
  const chinese = /(\d{4}年\d{1,2}月\d{1,2}日)/.exec(text)?.[1]
  if (chinese !== undefined) return normalizeDate(chinese)
  const english = /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},\s+\d{4})\b/i.exec(text)?.[1]
  if (english !== undefined) return normalizeDate(english)
  const short = /\b(\d{4})[./-](\d{1,2})[./-](\d{1,2})\b/.exec(text)
  if (short !== null) return `${short[1]}-${short[2].padStart(2, '0')}-${short[3].padStart(2, '0')}`
  return undefined
}

/** Walk a JSON-LD value for the first named field. */
function jsonLdField(value, field, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return undefined
  seen.add(value)
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = jsonLdField(entry, field, seen)
      if (found !== undefined) return found
    }
    return undefined
  }
  const direct = value[field]
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  if (typeof direct === 'object' && direct !== null) {
    const name = direct.name
    if (typeof name === 'string' && name.trim() !== '') return name.trim()
  }
  for (const key of ['@graph', 'mainEntity', 'article', 'blogPosting', 'newsArticle']) {
    const nested = value[key]
    if (nested !== undefined) {
      const found = jsonLdField(nested, field, seen)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** Collect the readable JSON-LD fields one page exposes. */
function readJsonLd(html) {
  const result = {}
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = match[1].replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '').trim()
    if (raw === '') continue
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    result.datePublished ??= jsonLdField(parsed, 'datePublished')
    result.author ??= jsonLdField(parsed, 'author')
    result.headline ??= jsonLdField(parsed, 'headline') ?? jsonLdField(parsed, 'name')
    result.publisher ??= jsonLdField(parsed, 'publisher')
  }
  return result
}

/**
 * Extract the page metadata the tools report: title, description, site, dates.
 * @param html - the page source.
 * @param pageUrl - the final page URL, used for the site fallback.
 * @returns the metadata record.
 */
export function extractMetadata(html, pageUrl = '') {
  const source = String(html ?? '')
  const meta = readMetaMap(source)
  const jsonLd = readJsonLd(source)
  const titleTag = plainText(firstMatch(source, /<title[^>]*>([\s\S]*?)<\/title>/i) ?? '')
  const h1 = plainText(firstMatch(source, /<h1\b[^>]*>([\s\S]*?)<\/h1>/i) ?? '')
  const title = meta.get('og:title') ?? meta.get('twitter:title') ?? jsonLd.headline ?? titleTag ?? ''
  let siteName = meta.get('og:site_name') ?? jsonLd.publisher ?? ''
  if (siteName === '' && pageUrl !== '') {
    try {
      siteName = new URL(pageUrl).hostname.replace(/^www\./i, '')
    } catch {
      siteName = ''
    }
  }
  const canonicalRaw = firstMatch(source, /<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*href\s*=\s*["']([^"']+)["']/i)
    ?? firstMatch(source, /<link\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*rel\s*=\s*["']canonical["']/i)
  const publishedRaw = meta.get('article:published_time') ?? meta.get('datepublished') ?? meta.get('date')
    ?? meta.get('pubdate') ?? meta.get('publishdate') ?? meta.get('og:published_time') ?? jsonLd.datePublished
    ?? firstMatch(source, /<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i)
  const modifiedRaw = meta.get('article:modified_time') ?? meta.get('datemodified') ?? meta.get('last-modified')
  const byline = meta.get('author') ?? meta.get('article:author') ?? jsonLd.author ?? meta.get('og:article:author')
  const lang = firstMatch(source, /<html\b[^>]*\blang\s*=\s*["']([^"']+)["']/i)
  return {
    title: title.trim(),
    description: (meta.get('description') ?? meta.get('og:description') ?? meta.get('twitter:description') ?? '').trim(),
    siteName: siteName.trim(),
    canonical: canonicalRaw === undefined ? undefined : resolveUrl(canonicalRaw, pageUrl),
    publishedAt: publishedRaw === undefined ? undefined : normalizeDate(publishedRaw),
    modifiedAt: modifiedRaw === undefined ? undefined : normalizeDate(modifiedRaw),
    byline: byline?.trim() === '' ? undefined : byline?.trim(),
    lang: lang?.trim(),
  }
}

/**
 * Slice one balanced element that starts at `startIndex`.
 * @param html - the source.
 * @param startIndex - index of the opening tag.
 * @param tagName - lowercase element name.
 * @returns the element source, or the remainder when unbalanced.
 */
function sliceBalanced(html, startIndex, tagName) {
  const scanner = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi')
  scanner.lastIndex = startIndex
  let depth = 0
  let match
  while ((match = scanner.exec(html)) !== null) {
    if (match[0][1] === '/') {
      depth -= 1
      if (depth === 0) return html.slice(startIndex, match.index + match[0].length)
    } else if (!match[0].endsWith('/>')) {
      depth += 1
    }
  }
  return html.slice(startIndex)
}

/** Remove balanced occurrences of a set of elements. */
function removeElements(html, names) {
  let out = html
  for (const name of names) {
    const open = new RegExp(`<${name}\\b[^>]*>`, 'gi')
    let result = ''
    let cursor = 0
    for (let match = open.exec(out); match !== null; match = open.exec(out)) {
      const slice = sliceBalanced(out, match.index, name)
      result += out.slice(cursor, match.index)
      cursor = match.index + slice.length
      open.lastIndex = cursor
    }
    out = result + out.slice(cursor)
  }
  return out
}

/** Remove balanced elements whose class or id names boilerplate. */
function removeHinted(html) {
  const open = /<(div|section|aside|nav|header|footer|ul|ol|figure|table)\b([^>]*)>/gi
  let result = ''
  let cursor = 0
  for (let match = open.exec(html); match !== null; match = open.exec(html)) {
    const attrs = match[2] ?? ''
    const classOrId = /\b(?:class|id)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs)
    const value = classOrId?.[2] ?? classOrId?.[3] ?? classOrId?.[4] ?? ''
    if (!BOILERPLATE_HINT.test(` ${value} `)) continue
    const tag = match[1].toLowerCase()
    const slice = sliceBalanced(html, match.index, tag)
    result += html.slice(cursor, match.index)
    cursor = match.index + slice.length
    open.lastIndex = cursor
  }
  return result + html.slice(cursor)
}

/** Text length and link density of one candidate region. */
function scoreRegion(html) {
  const text = plainText(html)
  const links = [...html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
  const linkChars = links.reduce((total, match) => total + plainText(match[1]).length, 0)
  const density = text.length === 0 ? 1 : linkChars / text.length
  return { chars: text.length, density, score: text.length * (1 - Math.min(0.95, density)) }
}

/**
 * Isolate the probable main content region of a page.
 * @param html - the page source.
 * @returns the isolated region source, falling back to the document body.
 */
export function extractMainHtml(html) {
  const source = dropElements(String(html ?? ''))
  const bodyMatch = /<body\b[^>]*>/i.exec(source)
  const body = bodyMatch === null ? source : source.slice(bodyMatch.index + bodyMatch[0].length)
  const candidates = []
  for (const tag of ['article', 'main']) {
    const open = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
    const match = open.exec(body)
    if (match !== null) candidates.push(sliceBalanced(body, match.index, tag))
  }
  const hinted = /<(?:article|main|section|div)\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:article|content|post|entry|markdown|prose|main|body|rich_media|正文|detail|document|blog)[^"']*["'][^>]*>/gi
  let hintedCount = 0
  for (let match = hinted.exec(body); match !== null && hintedCount < 6; match = hinted.exec(body)) {
    const tag = /^<([a-zA-Z]+)/.exec(match[0])?.[1]?.toLowerCase()
    if (tag === undefined) continue
    candidates.push(sliceBalanced(body, match.index, tag))
    hintedCount += 1
  }
  let best
  for (const candidate of candidates) {
    const scored = scoreRegion(candidate)
    if (scored.chars < 200) continue
    if (best === undefined || scored.score > best.score) best = { ...scored, html: candidate }
  }
  const bodyScore = scoreRegion(body)
  if (best !== undefined && best.score >= Math.max(400, bodyScore.score * 0.35)) return best.html
  return body
}

/** Strip navigation, sidebars, forms, and comment chrome from a region. */
function stripBoilerplate(html) {
  return removeHinted(removeElements(html, BOILERPLATE_ELEMENTS))
}

/** Collapse whitespace inside one collected text run. */
function cleanRun(value, preserveWhitespace) {
  let text = decodeEntities(value).replace(/[\u200b-\u200d\ufeff]/g, '')
  if (preserveWhitespace) return text.replace(/\r\n?/g, '\n')
  return text.replace(/[\t\r\n ]+/g, ' ')
}

/** Append a block separator unless one is already pending. */
function pushBlock(out) {
  if (out.endsWith('\n\n')) return out
  if (out.endsWith('\n')) return `${out}\n`
  return `${out}\n\n`
}

/**
 * Render one HTML fragment as Markdown.
 * @param html - the fragment source.
 * @param options - base URL for links, whether links stay, and the output cap.
 * @returns Markdown with links, headings, lists, quotes, and code fences.
 */
export function htmlToMarkdown(html, options = {}) {
  const { baseUrl = '', keepLinks = true, maxChars = Number.POSITIVE_INFINITY } = options
  const source = String(html ?? '')
  let out = ''
  let cursor = 0
  let skipDepth = 0
  let preDepth = 0
  const linkStack = []
  const listStack = []
  const tagPattern = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g

  const appendText = (value) => {
    if (skipDepth > 0) return
    const text = cleanRun(value, preDepth > 0)
    if (text === '') return
    out += text
  }

  for (let match = tagPattern.exec(source); match !== null; match = tagPattern.exec(source)) {
    if (match.index > cursor) appendText(source.slice(cursor, match.index))
    cursor = tagPattern.lastIndex
    const closing = match[1] === '/'
    const tag = match[2].toLowerCase()
    const attrs = match[3] ?? ''
    if (SKIP_INLINE.has(tag)) {
      if (closing) {
        skipDepth = Math.max(0, skipDepth - 1)
      } else if (!attrs.trim().endsWith('/')) {
        skipDepth += 1
      }
      continue
    }
    if (skipDepth > 0) continue
    if (closing) {
      if (tag === 'a') {
        const entry = linkStack.pop()
        if (entry?.opened === true) {
          if (out.length === entry.start) {
            // Nothing linked remained, for example an image-only anchor: drop the opener.
            out = out.slice(0, entry.start - 1)
          } else {
            out += `](${entry.url})`
          }
        }
        continue
      }
      if (tag === 'strong' || tag === 'b') {
        out += '**'
        continue
      }
      if (tag === 'em' || tag === 'i') {
        out += '*'
        continue
      }
      if (tag === 'code') {
        if (preDepth === 0) out += '`'
        continue
      }
      if (tag === 'pre') {
        preDepth = Math.max(0, preDepth - 1)
        out = `${out.replace(/\n$/, '')}\n\`\`\`\n\n`
        continue
      }
      if (/^h[1-6]$/.test(tag)) {
        out = `${out.replace(/[ \t]+$/, '')}\n\n`
        continue
      }
      if (tag === 'li') {
        continue
      }
      if (tag === 'ol' || tag === 'ul') {
        listStack.pop()
        out = `${out}\n`
        continue
      }
      if (tag === 'blockquote') {
        out = `${out}\n`
        continue
      }
      if (tag === 'td' || tag === 'th') {
        out += ' | '
        continue
      }
      if (tag === 'tr') {
        out = `${out}\n`
        continue
      }
      if (BLOCK_TAGS.has(tag) || tag === 'li') {
        out = pushBlock(out)
      }
      continue
    }
    // Opening tag.
    if (tag === 'br') {
      out += '\n'
      continue
    }
    if (tag === 'hr') {
      out = `${pushBlock(out)}---\n\n`
      continue
    }
    if (tag === 'img') {
      // Images carry no readable text for the model, and linked images would
      // otherwise leave empty Markdown link wrappers behind.
      continue
    }
    if (tag === 'a') {
      const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs)
      const url = resolveUrl(href?.[2] ?? href?.[3] ?? href?.[4] ?? '', baseUrl)
      if (url !== undefined && keepLinks) {
        out += '['
        linkStack.push({ opened: true, url, start: out.length })
      } else {
        linkStack.push({ opened: false })
      }
      continue
    }
    if (tag === 'strong' || tag === 'b') {
      out += '**'
      continue
    }
    if (tag === 'em' || tag === 'i') {
      out += '*'
      continue
    }
    if (tag === 'code') {
      if (preDepth === 0) out += '`'
      continue
    }
    if (tag === 'pre') {
      preDepth += 1
      out = `${pushBlock(out)}\`\`\`\n`
      continue
    }
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1])
      out = `${pushBlock(out)}${'#'.repeat(level)} `
      continue
    }
    if (tag === 'li') {
      const ordered = listStack[listStack.length - 1] === 'ol'
      out = `${out.endsWith('\n') ? out : `${out}\n`}${ordered ? '1. ' : '- '}`
      continue
    }
    if (tag === 'ol' || tag === 'ul') {
      listStack.push(tag)
      out = pushBlock(out)
      continue
    }
    if (tag === 'blockquote') {
      out = `${pushBlock(out)}> `
      continue
    }
    if (tag === 'td' || tag === 'th') {
      out += ' | '
      continue
    }
    if (tag === 'tr') {
      out = `${out}\n`
      continue
    }
    if (BLOCK_TAGS.has(tag)) {
      out = pushBlock(out)
    }
  }
  if (cursor < source.length) appendText(source.slice(cursor))

  let text = out
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .replace(/\[\s*\]\([^)]*\)/g, '')
    .replace(/\[([^[\]]{120,}?)\]\((https?:\/\/[^)\s]+)\)/g, (match, label, url) => `${label.replace(/\n{2,}/g, '\n').trim()}\n\n→ ${url}\n\n`)
    .replace(/\*\*\s*\*\*/g, '')
    .replace(/`{2,}/g, '`')
    .trim()
  if (text.length > maxChars) text = truncateAtBoundary(text, maxChars)
  return text
}

/**
 * Cut text at a paragraph boundary near the cap.
 * @param text - the source text.
 * @param maxChars - the character cap.
 * @returns the trimmed prefix with an ellipsis marker.
 */
export function truncateAtBoundary(text, maxChars) {
  if (!(text.length > maxChars)) return text
  const window = text.slice(0, maxChars)
  const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('. '))
  const body = cut > maxChars * 0.6 ? window.slice(0, cut) : window
  return `${body.trimEnd()}\n…`
}

/**
 * Collect every absolute web link on a page, in document order.
 * @param html - the page source.
 * @param baseUrl - the page URL for relative resolution.
 * @returns unique links with their anchor text.
 */
export function extractLinks(html, baseUrl) {
  const seen = new Set()
  const links = []
  const source = dropElements(String(html ?? ''))
  for (const match of source.matchAll(/<a\b([^>]*)>([\s\S]{0,600}?)<\/a>/gi)) {
    const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(match[1] ?? '')
    const url = resolveUrl(href?.[2] ?? href?.[3] ?? href?.[4] ?? '', baseUrl)
    if (url === undefined) continue
    const text = plainText(match[2]).slice(0, 160)
    if (text === '' || text === '#' || /^https?:\/\/\S+$/.test(text)) continue
    const key = url.replace(/#.*$/, '')
    if (seen.has(key)) continue
    seen.add(key)
    links.push({ url: key, text })
  }
  return links
}

/**
 * Find declared RSS/Atom/JSON feed alternates.
 * @param html - the page source.
 * @param baseUrl - the page URL.
 * @returns feed descriptors with absolute URLs.
 */
export function findFeedLinks(html, baseUrl) {
  const feeds = []
  const seen = new Set()
  for (const match of String(html ?? '').matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = match[1] ?? ''
    if (!/\brel\s*=\s*["']?alternate/i.test(attrs)) continue
    const type = /\btype\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs)
    const typeValue = (type?.[2] ?? type?.[3] ?? type?.[4] ?? '').toLowerCase()
    if (!/(rss|atom|feed\+json|json)/.test(typeValue)) continue
    const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs)
    const url = resolveUrl(href?.[2] ?? href?.[3] ?? href?.[4] ?? '', baseUrl)
    if (url === undefined || seen.has(url)) continue
    const title = /\btitle\s*=\s*("([^"]*)"|'([^']*)')/i.exec(attrs)
    seen.add(url)
    feeds.push({ url, type: typeValue === '' ? 'application/rss+xml' : typeValue, title: decodeEntities(title?.[2] ?? title?.[3] ?? '').trim() })
  }
  return feeds
}

/** Read one XML tag's text, tolerating attributes and CDATA. */
function tagText(xml, name) {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, 'i').exec(xml)
  if (match === null) return undefined
  return decodeEntities(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim()
}

/** Read an Atom `<link rel="alternate" href>` or the first href. */
function atomLink(xml) {
  const alternate = /<link\b[^>]*\brel\s*=\s*["']alternate["'][^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(xml)
    ?? /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["']alternate["']/i.exec(xml)
  if (alternate !== null) return alternate[1]
  const href = /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(xml)
  return href?.[1]
}

/**
 * Parse an RSS or Atom document.
 * @param xml - the feed source.
 * @param baseUrl - the feed URL for relative links.
 * @param limit - maximum items to return.
 * @returns the feed title and normalized items.
 */
export function parseFeed(xml, baseUrl = '', limit = 20) {
  const source = String(xml ?? '')
  const blocks = []
  for (const match of source.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) blocks.push(match[1])
  if (blocks.length === 0) {
    for (const match of source.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) blocks.push(match[1])
  }
  const items = []
  for (const block of blocks.slice(0, Math.max(1, limit))) {
    const title = tagText(block, 'title') ?? ''
    const rawLink = atomLink(block) ?? tagText(block, 'link') ?? tagText(block, 'guid') ?? ''
    const url = resolveUrl(rawLink, baseUrl) ?? normalizeUrl(rawLink)
    if (url === undefined) continue
    const summary = plainText(
      tagText(block, 'description') ?? tagText(block, 'summary') ?? tagText(block, 'content:encoded')
        ?? tagText(block, 'content') ?? '',
    )
    const date = tagText(block, 'pubDate') ?? tagText(block, 'published') ?? tagText(block, 'updated') ?? tagText(block, 'dc:date')
    items.push({
      title: plainText(title),
      url,
      snippet: summary.slice(0, 320),
      publishedAt: normalizeDate(date),
    })
  }
  const feedTitle = plainText(tagText(source.slice(0, 3000), 'title') ?? '')
  return { title: feedTitle, items }
}

/**
 * Parse a sitemap or sitemap index.
 * @param xml - the sitemap source.
 * @returns URL entries and nested sitemap locations.
 */
export function parseSitemap(xml) {
  const source = String(xml ?? '')
  const urls = []
  const sitemaps = []
  for (const match of source.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const loc = tagText(match[1], 'loc')
    const lastmod = tagText(match[1], 'lastmod')
    if (loc === undefined) continue
    urls.push({ url: loc, lastmod: normalizeDate(lastmod) })
  }
  for (const match of source.matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi)) {
    const loc = tagText(match[1], 'loc')
    if (loc === undefined) continue
    sitemaps.push({ url: loc, lastmod: normalizeDate(tagText(match[1], 'lastmod')) })
  }
  return { urls, sitemaps, isIndex: /<sitemapindex\b/i.test(source) }
}

/**
 * Parse robots.txt into sitemap locations and path rules.
 * @param text - the robots.txt body.
 * @param baseUrl - the origin used for relative sitemap paths.
 * @returns sitemap URLs and per-user-agent path rules.
 */
export function parseRobots(text, baseUrl = '') {
  const sitemaps = []
  const rules = []
  let currentAgents = []
  let expectingAgent = false
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (line === '') continue
    const separator = line.indexOf(':')
    if (separator < 0) continue
    const field = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (field === 'sitemap') {
      const url = resolveUrl(value, baseUrl)
      if (url !== undefined && !sitemaps.includes(url)) sitemaps.push(url)
      continue
    }
    if (field === 'user-agent') {
      if (!expectingAgent) {
        currentAgents = []
        expectingAgent = true
      }
      currentAgents.push(value === '' ? '*' : value.toLowerCase())
      continue
    }
    if (field === 'allow' || field === 'disallow') {
      expectingAgent = false
      if (value === '') continue
      rules.push({ agents: currentAgents.length === 0 ? ['*'] : [...currentAgents], allow: field === 'allow', path: value })
    }
  }
  return { sitemaps, rules }
}

/**
 * Decide whether robots rules permit one path for a user agent.
 * @param rules - rules from {@link parseRobots}.
 * @param path - the absolute path with optional query.
 * @param agent - the crawler name to match.
 * @returns true when no rule forbids the path.
 */
export function robotsAllows(rules, path, agent = 'deep-research') {
  const name = agent.toLowerCase()
  const isMatch = (rule) => rule.agents.includes('*') || rule.agents.some(value => value !== '*' && name.includes(value))
  let best
  for (const rule of rules) {
    if (!isMatch(rule)) continue
    const pattern = rule.path.replace(/\*/g, '')
    if (!path.startsWith(pattern)) continue
    if (best === undefined || pattern.length >= best.length) {
      if (best !== undefined && pattern.length === best.length && best.allow) continue
      best = { length: pattern.length, allow: rule.allow }
    }
  }
  return best === undefined ? true : best.allow
}
