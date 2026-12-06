import { chromium, type CDPSession, type Page } from 'playwright'
import { demoIds, demoPeople } from './data.ts'

// How the web app feels, measured on the demo hub: `node perf.ts [address] [--cpu 4] [--runs 3]`.
// Opens the binder cold, then goes to each screen in turn the way a person would (the hash changes, nothing reloads),
// and says for each: how long until the screen stops changing, the main thread's work on the way, its longest task,
// how many elements it is, and what it costs to sit on it doing nothing. The CPU is slowed (4× by default) so a fast
// machine shows what a laptop would feel.

const args = process.argv.slice(2)
const flag = (name: string, fallback: number) => { const at = args.indexOf(name); return at >= 0 ? Number(args[at + 1]) : fallback }
const base = args.find((a) => a.startsWith('http')) ?? 'http://127.0.0.1:4480'
const cpu = flag('--cpu', 4)
const runs = flag('--runs', 3)
const idleMs = flag('--idle', 5000)
const binder = `${base}/wrenfield/`

const screens: [string, string][] = [
  ['Home', '#/'],
  ['Brain', '#/brain'],
  ['Board', '#/flow'],
  ['Card', `#/work/${demoIds.card}`],
  ['Big card', '#/work/big-card-0'],
  ['Note', `#/notes/${demoIds.note}`],
  ['Change sets', '#/changes'],
  ['Change set', `#/changes/${demoIds.set}`],
  ['Timeline', '#/timeline'],
  ['Delivery', '#/delivery'],
  ['Network', '#/network'],
  ['Agents', '#/agents'],
  ['Settings', '#/settings'],
  ['Home again', '#/'],
]

type Metrics = Record<string, number>
async function metrics(cdp: CDPSession): Promise<Metrics> {
  const { metrics } = await cdp.send('Performance.getMetrics')
  return Object.fromEntries(metrics.map((m) => [m.name, m.value]))
}
const ms = (a: Metrics, b: Metrics, name: string) => Math.round((b[name] - a[name]) * 1000)

/** Waits until the page has made no change for `quietMs`, and says when its last change was, from `since`. */
async function settled(page: Page, quietMs = 400, mostMs = 15000): Promise<number> {
  return page.evaluate(([quiet, most]) => new Promise<number>((done) => {
    const since = (window as unknown as { __since: number }).__since
    let last = performance.now()
    const observer = new MutationObserver(() => { last = performance.now() })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    const check = () => {
      const now = performance.now()
      if (now - last >= quiet || now - since > most) { observer.disconnect(); done(Math.round(last - since)) } else setTimeout(check, 50)
    }
    setTimeout(check, 50)
  }), [quietMs, mostMs] as const)
}

async function once(run: number) {
  const browser = await chromium.launch(process.env.SOFT ? {} : { channel: 'chromium' })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
  const signedIn = await context.request.post(`${base}/auth/dev`, { headers: { 'x-binders': '1' }, data: { login: demoPeople[0] } })
  if (!signedIn.ok()) throw new Error(`Couldn’t sign in: ${signedIn.status()}`)
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })
  let bytes = 0
  let requests = 0
  page.on('response', async (response) => {
    requests++
    const size = Number(response.headers()['content-length'] ?? 0)
    bytes += size
  })
  await page.addInitScript(() => {
    const w = window as unknown as { __long: number[]; __since: number }
    w.__long = []
    w.__since = 0
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) w.__long.push(entry.duration) }).observe({ type: 'longtask', buffered: true })
  })

  // Cold: the binder opened from nothing.
  let before = await metrics(cdp)
  const start = Date.now()
  await page.goto(binder)
  await page.evaluate(() => { (window as unknown as { __since: number }).__since = 0 })
  const cold = await settled(page, 600)
  let after = await metrics(cdp)
  const paints = await page.evaluate(() => {
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0
    return { fcp: Math.round(fcp) }
  })
  const longCold = await page.evaluate(() => (window as unknown as { __long: number[] }).__long.splice(0))
  const rows: Record<string, unknown>[] = []
  rows.push({ screen: 'Open (cold)', settledMs: cold, wallMs: Date.now() - start, fcpMs: paints.fcp, scriptMs: ms(before, after, 'ScriptDuration'), layoutMs: ms(before, after, 'LayoutDuration') + ms(before, after, 'RecalcStyleDuration'), longest: Math.round(Math.max(0, ...longCold)), long: longCold.length, nodes: after.Nodes, heapMB: +(after.JSHeapUsedSize / 2 ** 20).toFixed(1), requests, KB: Math.round(bytes / 1000) })

  for (const [name, hash] of screens) {
    before = await metrics(cdp)
    await page.evaluate((h) => { (window as unknown as { __since: number }).__since = performance.now(); location.hash = h }, hash)
    const settledMs = await settled(page)
    after = await metrics(cdp)
    const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long.splice(0))
    // Sitting on it: what the page does on its own.
    const idleBefore = await metrics(cdp)
    await page.waitForTimeout(idleMs)
    const idleAfter = await metrics(cdp)
    const idleLong = await page.evaluate(() => (window as unknown as { __long: number[] }).__long.splice(0))
    rows.push({
      screen: name, settledMs, scriptMs: ms(before, after, 'ScriptDuration'), layoutMs: ms(before, after, 'LayoutDuration') + ms(before, after, 'RecalcStyleDuration'),
      longest: Math.round(Math.max(0, ...long)), long: long.length, nodes: after.Nodes, heapMB: +(after.JSHeapUsedSize / 2 ** 20).toFixed(1),
      idleCpuPct: +((ms(idleBefore, idleAfter, 'TaskDuration') / idleMs) * 100).toFixed(1), idleLong: idleLong.length,
    })
  }
  await browser.close()
  console.log(`\nRun ${run + 1} (CPU ${cpu}× slower)`)
  console.table(rows)
  return rows
}

const all: Record<string, unknown>[][] = []
for (let run = 0; run < runs; run++) all.push(await once(run))
if (runs > 1) {
  const names = all[0].map((r) => r.screen as string)
  const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]
  const keys = ['settledMs', 'scriptMs', 'layoutMs', 'longest', 'nodes', 'idleCpuPct'] as const
  console.log(`\nMedian of ${runs} runs`)
  console.table(names.map((screen, i) => Object.fromEntries([['screen', screen], ...keys.map((k) => [k, median(all.map((rows) => Number(rows[i][k] ?? 0)))])])))
}
