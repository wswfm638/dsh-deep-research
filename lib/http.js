/**
 * HTTP plumbing for the deep-research tools: bounded downloads, charset
 * detection, cooperative cancellation, and one retry on transient failures.
 *
 * Every request identifies itself as a desktop browser because the reachable
 * search frontends serve their result markup only to browser-shaped clients.
 */

/** Desktop browser identity used for search frontends and ordinary pages. */
export const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** Mobile browser identity used for the mobile search frontends that skip captchas. */
export const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

/** Default per-request wall clock budget. */
export const DEFAULT_TIMEOUT_MS = 20_000

/** Default download cap: enough for a search page or a long article. */
export const DEFAULT_MAX_BYTES = 6 * 1024 * 1024

/** A failed request carrying the status and URL that failed. */
export class HttpError extends Error {
  /**
   * @param message - human readable failure.
   * @param options - optional status code, URL, and underlying code.
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = options.status
    this.url = options.url
    this.code = options.code
  }
}

/**
 * Combine the caller's lifetime with one request deadline.
 * @param signal - the caller's signal, when any.
 * @param timeoutMs - the request deadline in milliseconds; 0 disables it.
 * @returns a signal that aborts on either cause.
 */
export function budgetSignal(signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!(timeoutMs > 0)) return signal
  const deadline = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return deadline
  try {
    return AbortSignal.any([signal, deadline])
  } catch {
    return deadline
  }
}

/** Concatenate byte chunks into one buffer. */
function concatChunks(chunks, total) {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/**
 * Read a response body while enforcing a byte cap.
 * @param response - the streaming response.
 * @param maxBytes - the maximum bytes to retain.
 * @returns the retained bytes and whether the cap cut the body.
 */
async function readCapped(response, maxBytes) {
  if (response.body === null) {
    const whole = new Uint8Array(await response.arrayBuffer())
    return whole.length <= maxBytes
      ? { bytes: whole, truncated: false }
      : { bytes: whole.subarray(0, maxBytes), truncated: true }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (total + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total))
      total = maxBytes
      truncated = true
      try {
        await reader.cancel()
      } catch {
        // A cancelled body is already suspended; nothing else to release.
      }
      break
    }
    chunks.push(value)
    total += value.length
  }
  return { bytes: concatChunks(chunks, total), truncated }
}

/** Normalize an encoding label to one TextDecoder accepts. */
function normalizeCharset(label) {
  const value = String(label ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '')
  if (value === '') return undefined
  if (/^(gb2312|gbk|gb-2312|x-gbk|gb_2312-80|cp936|euc-cn)$/.test(value)) return 'gbk'
  if (/^(utf8|utf-8)$/.test(value)) return 'utf-8'
  if (/^(big5|big5-hkscs|cn-big5)$/.test(value)) return 'big5'
  if (/^(iso-8859-1|latin1|windows-1252|cp1252|us-ascii|ascii)$/.test(value)) return 'windows-1252'
  return value
}

/**
 * Detect the document charset from the BOM, the content type, or a meta tag.
 * @param bytes - the raw body prefix.
 * @param contentType - the response content type header.
 * @returns a TextDecoder-compatible encoding label.
 */
export function detectCharset(bytes, contentType = '') {
  const fromHeader = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)
  if (fromHeader !== null) {
    const normalized = normalizeCharset(fromHeader[1])
    if (normalized !== undefined) return normalized
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  const prefix = new TextDecoder('utf-8').decode(bytes.subarray(0, 4096))
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(prefix)
    ?? /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w.:-]+)/i.exec(prefix)
  return normalizeCharset(meta?.[1]) ?? 'utf-8'
}

/**
 * Decode body bytes using the declared or sniffed charset.
 * @param bytes - the raw body.
 * @param contentType - the response content type header.
 * @returns the decoded text and the encoding used.
 */
export function decodeBody(bytes, contentType = '') {
  const charset = detectCharset(bytes, contentType)
  try {
    return { text: new TextDecoder(charset).decode(bytes), charset }
  } catch {
    return { text: new TextDecoder('utf-8').decode(bytes), charset: 'utf-8' }
  }
}

/** Whether one attempt is worth repeating: network faults and throttle statuses. */
function isRetryable(error, status) {
  if (status !== undefined) return status === 408 || status === 425 || status === 429 || status >= 500
  if (error instanceof HttpError) return false
  const code = String(error?.cause?.code ?? error?.code ?? '')
  // A resolved-but-missing host and malformed URLs will not fix themselves.
  return !['ENOTFOUND', 'ERR_INVALID_URL', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(code)
}

/** Pause without blocking the event loop. */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Fetch one URL with a browser identity and a bounded body.
 * @param url - absolute http(s) URL.
 * @param options - timeout, cap, headers, method, body, retries, mobile UA.
 * @returns the response envelope.
 */
export async function fetchDocument(url, options = {}) {
  const {
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    headers = {},
    method = 'GET',
    body,
    retries = 1,
    mobile = false,
    accept = 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  } = options
  let lastError
  for (let attempt = 0; attempt <= retries; attempt++) {
    let status
    try {
      const response = await fetch(url, {
        method,
        body,
        redirect: 'follow',
        signal: budgetSignal(signal, timeoutMs),
        headers: {
          'user-agent': mobile ? MOBILE_UA : DESKTOP_UA,
          accept,
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          ...headers,
        },
      })
      status = response.status
      const { bytes, truncated } = await readCapped(response, maxBytes)
      const contentType = response.headers.get('content-type') ?? ''
      const { text, charset } = decodeBody(bytes, contentType)
      const document = {
        url,
        finalUrl: response.url || url,
        status,
        ok: response.ok,
        contentType,
        charset,
        text,
        bytes: bytes.length,
        truncated,
        headers: response.headers,
      }
      if (!response.ok) {
        const detail = text.replace(/\s+/g, ' ').slice(0, 200)
        throw new HttpError(`HTTP ${status} for ${url}${detail === '' ? '' : `: ${detail}`}`, { status, url })
      }
      return document
    } catch (error) {
      lastError = error
      const effectiveStatus = error instanceof HttpError ? error.status : status
      if (attempt >= retries || !isRetryable(error, effectiveStatus)) break
      await sleep(350 + attempt * 400)
    }
  }
  if (lastError instanceof HttpError) throw lastError
  const cause = lastError?.cause
  const reasonParts = []
  const code = cause?.code ?? lastError?.code
  if (code !== undefined && code !== '') reasonParts.push(String(code))
  const detail = cause?.message ?? lastError?.message
  if (detail !== undefined && detail !== '' && !reasonParts.includes(String(detail))) reasonParts.push(String(detail))
  const reason = reasonParts.length === 0 ? String(lastError) : reasonParts.join(' — ')
  throw new HttpError(`Request failed for ${url}: ${reason}`, { url, code })
}

/**
 * Fetch and parse one JSON endpoint.
 * @param url - absolute URL.
 * @param options - same request options as {@link fetchDocument}.
 * @returns the parsed value and the response envelope.
 */
export async function fetchJson(url, options = {}) {
  const document = await fetchDocument(url, {
    accept: 'application/json,text/plain,*/*',
    ...options,
  })
  try {
    return { json: JSON.parse(document.text), document }
  } catch {
    throw new HttpError(`Response from ${url} is not JSON: ${document.text.replace(/\s+/g, ' ').slice(0, 160)}`, { url, status: document.status })
  }
}
