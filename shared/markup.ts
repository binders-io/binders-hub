// Markup's words: HTML (a feed item, a mail, a Teams message, a web page) with its tags taken out, the words left.
// What's read here comes from anyone, so it's taken apart in one pass: nothing in it may make a reader look to its end
// again and again (a thousand <script with no end, a thousand < with no >).

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', '#39': '\'' }

/** Words as they read: character entities turned back, numeric ones too. */
export function unescape(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all: string, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    return entities[name.toLowerCase()] ?? all
  })
}

/** Lower-cased, A to Z only, so every place in it is the same place in what it was made from. */
export const asciiLower = (text: string) => text.replace(/[A-Z]+/g, (upper) => upper.toLowerCase())


/** CDATA's words as they are: the wrapper taken off. One never closed holds the rest. */
function cdataOpened(text: string) {
  const lower = asciiLower(text)
  const kept: string[] = []
  let at = 0
  for (;;) {
    const open = lower.indexOf('<![cdata[', at)
    if (open < 0) break
    kept.push(text.slice(at, open))
    const close = text.indexOf(']]>', open + 9)
    kept.push(text.slice(open + 9, close < 0 ? text.length : close))
    at = close < 0 ? text.length : close + 3
  }
  kept.push(text.slice(at))
  return kept.join('')
}

/** A tag that ends a line: a break, or the end of a paragraph, a block, an item, a heading or a row. */
const lineTag = /^<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)(?![a-z0-9])/

/** Markup taken out: scripts and styles left out (one never closed, to the end), a tag that ends a line a new line, any other a space. */
function tagsOut(html: string) {
  const lower = asciiLower(html)
  const kept: string[] = []
  let at = 0
  while (at < html.length) {
    const open = lower.indexOf('<', at)
    if (open < 0) break
    const end = lower.indexOf('>', open + 1)
    // A < with no > after it starts no tag, and nor does any after it.
    if (end < 0) break
    kept.push(html.slice(at, open))
    const left = /^<(script|style)(?![a-z0-9])/.exec(lower.slice(open, open + 8))?.[1]
    if (left) {
      const close = lower.indexOf(`</${left}`, end + 1)
      const closeEnd = close < 0 ? -1 : lower.indexOf('>', close)
      kept.push(' ')
      at = closeEnd < 0 ? html.length : closeEnd + 1
      continue
    }
    kept.push(lineTag.test(lower.slice(open, open + 5)) ? '\n' : ' ')
    at = end + 1
  }
  kept.push(html.slice(at))
  return kept.join('')
}

/** What an element holds, whether it's wrapped as CDATA or escaped: markup taken out, the words left. */
export function wordsOf(raw: string | undefined) {
  if (!raw) return ''
  const inner = cdataOpened(raw)
  // Escaped markup (the usual way a description carries HTML) is markup once unescaped: taken out the same way.
  const once = /<[a-z!/]/i.test(inner) ? inner : unescape(inner)
  return unescape(tagsOut(once))
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Script, style, template and noscript elements and comments taken out, each one never closed to the end: what's left is what a page shows. */
function hiddenOut(html: string) {
  const lower = asciiLower(html)
  const found = /<(script|style|template|noscript)(?![a-z0-9-])|<!--/g
  const kept: string[] = []
  let at = 0
  for (let hit = found.exec(lower); hit; hit = found.exec(lower)) {
    kept.push(html.slice(at, hit.index), ' ')
    if (hit[0] === '<!--') {
      const close = lower.indexOf('-->', hit.index + 4)
      at = close < 0 ? html.length : close + 3
    } else {
      const close = lower.indexOf(`</${hit[1]}`, hit.index + hit[0].length)
      const closeEnd = close < 0 ? -1 : lower.indexOf('>', close)
      at = closeEnd < 0 ? html.length : closeEnd + 1
    }
    found.lastIndex = at
  }
  kept.push(html.slice(at))
  return kept.join('')
}

/** Preformatted text (code) as it's laid out: its tags taken out with nothing in their place, a break a new line. */
function codeOf(html: string) {
  const kept: string[] = []
  let at = 0
  for (;;) {
    const open = html.indexOf('<', at)
    if (open < 0) break
    const end = html.indexOf('>', open + 1)
    if (end < 0) break
    kept.push(html.slice(at, open))
    if (/^<br(?![a-z0-9-])/i.test(html.slice(open, open + 4))) kept.push('\n')
    at = end + 1
  }
  kept.push(html.slice(at))
  return unescape(kept.join(''))
}

/** Where a link goes, as a whole http(s) address: none for one within the page, a script or mail. */
function linkOf(tag: string, base: string | undefined) {
  if (tag.length > 2000) return undefined
  const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
  const written = href ? unescape(href[1] ?? href[2] ?? href[3] ?? '').trim() : ''
  if (!written || written.startsWith('#')) return undefined
  try {
    const url = new URL(written, base)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

/** Tags inside a line of words, which a page shows nothing for: `<code>`, `<a>`. */
const inline = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr'])
/** Tags that end a line on a page, beside those wordsOf already ends one at. */
const pageLine = new Set(['/title', '/section', '/article', '/header', '/footer', '/nav', '/aside', '/main', '/ul', '/ol', '/dl', '/dt', '/dd', '/table', '/blockquote', '/figcaption', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

/**
 * A web page's words, for an agent to read: as wordsOf takes them out, with what's preformatted (code) kept as it's laid
 * out and fenced, and each link's address after its words, made whole from the page's own (`base`), so it can be
 * followed. In one pass, as wordsOf: a page is from anyone.
 */
export function pageWords(html: string, base?: string): string {
  const page = hiddenOut(html)
  const lower = asciiLower(page)
  const out: string[] = []
  const pending: string[] = []
  const flush = () => {
    const words = wordsOf(`<div>${pending.join('')}</div>`)
    pending.length = 0
    if (words) out.push(words)
  }
  let link: string | undefined
  let linkWords = 0
  let at = 0
  while (at < page.length) {
    const open = lower.indexOf('<', at)
    if (open < 0) break
    const end = lower.indexOf('>', open + 1)
    if (end < 0) break
    // Its line breaks are spaces, as a page shows them: only its tags end a line.
    pending.push(page.slice(at, open).replace(/\s+/g, ' '))
    const name = /^<(\/?[a-z][a-z0-9-]*)/.exec(lower.slice(open, open + 16))?.[1]
    if (name === 'pre') {
      flush()
      const close = lower.indexOf('</pre', end + 1)
      const code = codeOf(page.slice(end + 1, close < 0 ? page.length : close)).replace(/^\n+|\s+$/g, '')
      if (code) out.push(`\`\`\`\n${code}\n\`\`\``)
      const closeEnd = close < 0 ? -1 : lower.indexOf('>', close)
      at = closeEnd < 0 ? page.length : closeEnd + 1
      continue
    }
    const opensLink = name === 'a'
    if (opensLink) link = linkOf(page.slice(open, end + 1), base)
    else if (name === '/a' && link) {
      // Its address, unless its words are the address.
      const words = pending.slice(linkWords).join('').replace(/<[^>]*>/g, '').trim()
      if (words && words !== link) pending.push(` (${link})`)
      link = undefined
    }
    if (name && inline.has(name.replace('/', ''))) {
      // Nothing in its place: `<code>retry()</code>,` reads "retry(),".
    } else pending.push(name && pageLine.has(name) ? '<br>' : page.slice(open, end + 1))
    if (opensLink) linkWords = pending.length
    at = end + 1
  }
  pending.push(page.slice(at).replace(/\s+/g, ' '))
  flush()
  return out.join('\n\n')
}
