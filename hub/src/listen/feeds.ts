import type { Heard } from '../../../shared/listen.ts'
import { heardMost } from '../../../shared/listen.ts'
import { asciiLower, unescape, wordsOf } from '../../../shared/markup.ts'

export { asciiLower, unescape, wordsOf }

// A feed the hub reads: RSS, Atom or JSON Feed, each item as something heard. Read by hand, as the three are small and
// a feed is words from outside: nothing in one is run, and its markup is taken out, leaving the words.

/** Whether what's at `at` in `lower` ends a name: `<item` in `<item>`, not in `<itemref>`. */
const endsName = (lower: string, at: number) => at >= lower.length || !/[a-z0-9_:.-]/.test(lower[at])

/** What each element named `name` holds, first to last, in one pass. One that isn't closed holds nothing, and ends the looking. */
function elements(xml: string, name: string, most = Number.POSITIVE_INFINITY) {
  const lower = asciiLower(xml)
  const [open, close] = [`<${asciiLower(name)}`, `</${asciiLower(name)}`]
  const found: string[] = []
  let at = 0
  while (found.length < most) {
    const start = lower.indexOf(open, at)
    if (start < 0) break
    if (!endsName(lower, start + open.length)) {
      at = start + open.length
      continue
    }
    const end = lower.indexOf('>', start + open.length)
    if (end < 0) break
    // <link href="…"/> holds nothing.
    if (lower[end - 1] === '/') {
      at = end + 1
      continue
    }
    let shut = lower.indexOf(close, end + 1)
    while (shut >= 0 && !endsName(lower, shut + close.length)) shut = lower.indexOf(close, shut + close.length)
    if (shut < 0) break
    found.push(xml.slice(end + 1, shut))
    const shutEnd = lower.indexOf('>', shut + close.length)
    at = shutEnd < 0 ? xml.length : shutEnd + 1
  }
  return found
}

const first = (xml: string, name: string): string | undefined => elements(xml, name, 1)[0]

/** An entry's address, as its <link> tags give it: the alternate one, else one with no rel, else any. Each tag read once. */
function linkHref(xml: string) {
  const lower = asciiLower(xml)
  const links: { rel?: string; href?: string }[] = []
  let at = 0
  while (links.length < 50) {
    const start = lower.indexOf('<link', at)
    if (start < 0) break
    const end = lower.indexOf('>', start + 5)
    if (end < 0) break
    at = end + 1
    if (!endsName(lower, start + 5)) continue
    const tag = xml.slice(start + 5, Math.min(end, start + 4000))
    const attribute = (name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)?.slice(1).find((value) => value !== undefined)
    links.push({ rel: attribute('rel'), href: attribute('href') || undefined })
  }
  return (links.find((one) => one.href && one.rel?.toLowerCase() === 'alternate') ?? links.find((one) => one.href && one.rel === undefined) ?? links.find((one) => one.href))?.href
}
const all = (xml: string, name: string) => elements(xml, name)

/** A date as the hub keeps it, when what a feed gave reads as one. */
function dateOf(text: string | undefined) {
  const at = text ? Date.parse(wordsOf(text)) : Number.NaN
  return Number.isNaN(at) ? undefined : new Date(at).toISOString()
}

/** Only an address on the web: a feed's links go in notes, so nothing else is taken for one. */
function linkOf(text: string | undefined) {
  const link = text ? unescape(text.trim()) : ''
  return /^https?:\/\/[^\s<>"']+$/i.test(link) ? link.slice(0, 2000) : undefined
}

export interface Feed {
  title?: string
  items: Heard[]
}

const clip = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1)}…` : text)

function item(fields: { id?: string; link?: string; title?: string; text?: string; at?: string; author?: string }): Heard | undefined {
  const title = fields.title ? clip(fields.title.replace(/\s+/g, ' ').trim(), 200) : undefined
  const text = clip(fields.text ?? '', heardMost)
  const sourceId = (fields.id || fields.link || (title && fields.at ? `${title}\u0000${fields.at}` : '')).slice(0, 1000)
  if (!sourceId || (!title && !text)) return undefined
  return { sourceId, ...(fields.at ? { at: fields.at } : {}), ...(fields.author ? { sender: { name: clip(fields.author, 120) } } : {}), ...(title ? { title } : {}), text, ...(fields.link ? { url: fields.link } : {}) }
}

function fromJson(body: string): Feed | undefined {
  let feed: { title?: unknown; items?: unknown }
  try {
    feed = JSON.parse(body) as { title?: unknown; items?: unknown }
  } catch {
    return undefined
  }
  if (!feed || !Array.isArray(feed.items)) return undefined
  const words = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const items = (feed.items as Record<string, unknown>[]).flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const authors = Array.isArray(entry.authors) ? entry.authors : entry.author ? [entry.author] : []
    const author = words((authors[0] as { name?: unknown } | undefined)?.name)
    const made = item({
      id: words(entry.id) ?? (typeof entry.id === 'number' ? String(entry.id) : undefined),
      link: linkOf(words(entry.url) ?? words(entry.external_url)),
      title: words(entry.title),
      text: words(entry.content_text) ?? wordsOf(words(entry.content_html) ?? words(entry.summary)),
      at: dateOf(words(entry.date_published) ?? words(entry.date_modified)),
      author,
    })
    return made ? [made] : []
  })
  return { ...(typeof feed.title === 'string' ? { title: clip(feed.title, 120) } : {}), items }
}

function fromXml(body: string): Feed | undefined {
  const atom = /<feed\b/i.test(body) && /<entry\b/i.test(body)
  const rss = /<(rss|rdf:RDF)\b/i.test(body) || /<channel\b/i.test(body)
  if (!atom && !rss && !/<feed\b/i.test(body)) return undefined
  const entries = all(body, atom ? 'entry' : 'item')
  // The feed's own title is the one before its first item.
  const head = body.slice(0, body.search(atom ? /<entry\b/i : /<item\b/i) >>> 0)
  const title = wordsOf(first(head, 'title'))
  const items = entries.flatMap((xml) => {
    const href = linkHref(xml)
    const author = wordsOf(first(first(xml, 'author') ?? '', 'name') ?? first(xml, 'dc:creator') ?? first(xml, 'author'))
    const made = item({
      id: wordsOf(first(xml, atom ? 'id' : 'guid')),
      link: linkOf(atom ? href : wordsOf(first(xml, 'link')) || href),
      title: wordsOf(first(xml, 'title')),
      text: wordsOf(first(xml, 'content:encoded') ?? first(xml, 'content') ?? first(xml, 'description') ?? first(xml, 'summary')),
      at: dateOf(first(xml, atom ? 'updated' : 'pubDate') ?? first(xml, 'published') ?? first(xml, 'dc:date')),
      author: author || undefined,
    })
    return made ? [made] : []
  })
  return { ...(title ? { title: clip(title, 120) } : {}), items }
}

/** A feed's items, newest as the feed gives them. Undefined when what was read isn't a feed the hub knows. */
export function readFeed(body: string): Feed | undefined {
  const text = body.replace(/^﻿/, '').trimStart()
  return text.startsWith('{') ? fromJson(text) : fromXml(text)
}
