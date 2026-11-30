// Records what real tools and real models say to each other, for the gateway's translation tests
// (hub/test/fixtures/inference): a recorder on this machine that a tool is pointed at, which passes each request on to
// the real provider as it came (its headers too, so the tool's own sign-in works) and keeps only the bodies, never a
// header. Then `scrub` makes them fit to commit: system prompts and tool descriptions cut short, home folders and
// names taken out.
//
//   node hub/scripts/capture-inference.ts record <upstream> <out-dir> [port]
//     e.g. record https://api.anthropic.com /tmp/raw/claude 8901, then in another shell, in an empty folder:
//          ANTHROPIC_BASE_URL=http://127.0.0.1:8901 claude -p "Read notes.txt and say the number in it."
//   node hub/scripts/capture-inference.ts scrub <raw-dir> <fixture-dir> [name ...]
//     names are words to take out besides the home folder (people's and companies').

import { createServer } from 'node:http'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const [command, ...rest] = process.argv.slice(2)

if (command === 'record') {
  const [upstream, out, port = '8901'] = rest
  if (!upstream || !out) throw new Error('record <upstream> <out-dir> [port]')
  mkdirSync(out, { recursive: true })
  let n = 0
  createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', async () => {
      const body = Buffer.concat(chunks)
      const at = String(++n).padStart(3, '0')
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string' && !['host', 'content-length', 'connection', 'accept-encoding'].includes(name)) headers[name] = value
      const url = `${upstream.replace(/\/+$/, '')}${request.url}`
      try {
        const answer = await fetch(url, { method: request.method, headers, body: request.method === 'GET' ? undefined : body })
        const out_: Record<string, string> = {}
        for (const name of ['content-type', 'request-id', 'x-request-id']) {
          const value = answer.headers.get(name)
          if (value) out_[name] = value
        }
        response.writeHead(answer.status, out_)
        const kept: Buffer[] = []
        if (answer.body) {
          for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) {
            kept.push(Buffer.from(chunk))
            response.write(chunk)
          }
        }
        response.end()
        // Bodies only: never a header, so no key or token is kept.
        writeFileSync(join(out, `${at}-request.json`), JSON.stringify({ method: request.method, path: (request.url ?? '').split('?')[0], body: body.length ? JSON.parse(body.toString()) : undefined }, null, 2))
        writeFileSync(join(out, `${at}-response.txt`), `${answer.status} ${out_['content-type'] ?? ''}\n${Buffer.concat(kept).toString()}`)
        console.log(`${at} ${request.method} ${request.url} ${answer.status}`)
      } catch (error) {
        response.writeHead(502).end(String(error))
      }
    })
  }).listen(Number(port), '127.0.0.1', () => console.log(`recording to ${out}, passing on to ${upstream}, on http://127.0.0.1:${port}`))
} else if (command === 'scrub') {
  const [raw, fixtures, ...names] = rest
  if (!raw || !fixtures) throw new Error('scrub <raw-dir> <fixture-dir> [name ...]')
  mkdirSync(fixtures, { recursive: true })
  const words = [homedir(), ...names].filter(Boolean)
  const clean = (text: string) => {
    let out = text
    for (const word of words) out = out.split(word).join(word.startsWith('/') ? '/home/someone' : 'someone')
    return out
  }
  const short = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)}…` : text)
  // A system prompt is the tool's own words about this machine: kept as its shape, a line of it.
  const system = (value: unknown): unknown => (typeof value === 'string' ? short(value, 160)
    : Array.isArray(value) ? value.map((block) => (block && typeof block === 'object' && 'text' in block ? { ...block, text: short(String((block as { text: unknown }).text), 160) } : block)) : value)
  for (const file of readdirSync(raw).sort()) {
    const text = readFileSync(join(raw, file), 'utf8')
    if (file.endsWith('-request.json')) {
      const kept = JSON.parse(text) as { body?: Record<string, unknown> }
      const body = kept.body
      if (body) {
        if ('system' in body) body.system = system(body.system)
        if (Array.isArray(body.tools)) body.tools = body.tools.map((tool: Record<string, unknown>) => {
          const fn = tool.function as Record<string, unknown> | undefined
          return fn ? { ...tool, function: { ...fn, description: short(String(fn.description ?? ''), 200) } } : { ...tool, description: short(String(tool.description ?? ''), 200) }
        })
        // What a tool adds to a conversation about this machine and its person (reminders, hooks' output, its memory
        // files) is replaced whole by a line saying it was there; what the person asked, the model said and the tools
        // gave back stays.
        const added = (text: string) => /^\s*<system-reminder>/.test(text)
        const blocks = (role: unknown, content: unknown): unknown => {
          if (typeof content === 'string') return role === 'system' || role === 'developer' || added(content) ? (role === 'system' || role === 'developer' ? short(content, 160) : '<system-reminder>context the tool added</system-reminder>') : content
          if (!Array.isArray(content)) return content
          return content.map((block: Record<string, unknown>) => {
            if (block.type === 'text' && typeof block.text === 'string' && (role === 'system' || added(block.text))) return { ...block, text: role === 'system' ? 'Context the tool added.' : '<system-reminder>context the tool added</system-reminder>' }
            if (block.type === 'tool_addition') {
              const tool = block.tool as { definition?: Record<string, unknown> } | undefined
              return tool?.definition ? { ...block, tool: { ...tool, definition: { ...tool.definition, description: short(String(tool.definition.description ?? ''), 120) } } } : block
            }
            return block
          })
        }
        if (Array.isArray(body.messages)) body.messages = body.messages.map((m: Record<string, unknown>) => ({ ...m, content: blocks(m.role, m.content) }))
        delete body.metadata
      }
      writeFileSync(join(fixtures, file), clean(JSON.stringify(kept, null, 2)))
    } else writeFileSync(join(fixtures, file), clean(text))
  }
  console.log(`scrubbed into ${fixtures}`)
} else {
  throw new Error('record <upstream> <out-dir> [port] | scrub <raw-dir> <fixture-dir> [name ...]')
}
