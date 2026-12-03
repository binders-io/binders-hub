import { execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { demoIds, demoPeople } from './data.ts'
import { realWords } from './shoot.ts'
import { proposeWork } from '../hub/src/proposals.ts'

// The tour: one continuous film of the hub at work, with captions, for showing someone what it is in two minutes.
// `npm run tour -- <folder> [light|dark]` writes tour-light.mp4 (or tour-dark.mp4), from the browser's own screencast put together by ffmpeg (on the path). Agents take cards, report steps
// and ask questions while it records, driven through the demo hub's own actions as their runners would. Everything on
// screen is invented (data.ts), and the page is refused if it holds anything real or asks for anything elsewhere.

const size = { width: 1440, height: 900 }
/** What's asked for on Home, in Spec mode: the spec's title, and what an agent takes on camera. */
const task = 'Show annual plans on the invoice emails'
/** The spec's Why, typed into it on camera. */
const why = 'Annual customers get invoices that read like monthly ones, and write in to ask what they paid for.'
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

const freePort = () => new Promise<number>((done, fail) => {
  const probe = createServer()
  probe.once('error', fail)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number }
    probe.close(() => done(port))
  })
})

/** The caption at the foot of the film, and the title cards: drawn over the page, never part of the app. */
async function caption(page: Page, text: string, kicker = '') {
  await page.evaluate(({ text, kicker }) => {
    let box = document.getElementById('tour-caption')
    if (!box) {
      box = document.createElement('div')
      box.id = 'tour-caption'
      box.setAttribute('aria-hidden', 'true')
      Object.assign(box.style, { position: 'fixed', left: '50%', bottom: '28px', transform: 'translateX(-50%)', zIndex: '99999', padding: '12px 22px', borderRadius: '14px',
        background: 'rgba(10,10,14,0.86)', color: '#fff', font: '600 19px/1.35 -apple-system, BlinkMacSystemFont, system-ui, sans-serif', letterSpacing: '-0.01em', boxShadow: '0 18px 50px -12px rgba(0,0,0,0.7), 0 0 0 1px rgba(255,255,255,0.12)',
        backdropFilter: 'blur(12px)', transition: 'opacity 300ms ease, transform 300ms ease', pointerEvents: 'none', maxWidth: '80vw', textAlign: 'center' })
      document.body.appendChild(box)
    }
    box.style.opacity = '0'
    box.style.transform = 'translateX(-50%) translateY(8px)'
    setTimeout(() => {
      box!.innerHTML = `${kicker ? `<div style="font:700 11px/1 -apple-system,system-ui;letter-spacing:.12em;text-transform:uppercase;color:#8ab4ff;margin-bottom:6px">${kicker}</div>` : ''}${text}`
      box!.style.opacity = '1'
      box!.style.transform = 'translateX(-50%) translateY(0)'
    }, 260)
  }, { text, kicker })
  await wait(320)
}

async function titleCard(page: Page, title: string, line: string, ms: number) {
  await page.evaluate(({ title, line }) => {
    const card = document.createElement('div')
    card.id = 'tour-title'
    Object.assign(card.style, { position: 'fixed', inset: '0', zIndex: '100000', display: 'grid', placeItems: 'center', background: 'radial-gradient(ellipse at 50% 40%, rgba(67,56,202,0.55), rgba(5,5,8,0.97) 62%)', color: '#fff', textAlign: 'center', transition: 'opacity 600ms ease', opacity: '0' })
    card.innerHTML = `<div><div style="font:700 64px/1.05 -apple-system,BlinkMacSystemFont,system-ui;letter-spacing:-0.035em">${title}</div><div style="margin-top:16px;font:500 22px/1.4 -apple-system,system-ui;color:rgba(255,255,255,.78)">${line}</div></div>`
    document.body.appendChild(card)
    requestAnimationFrame(() => { card.style.opacity = '1' })
  }, { title, line })
  await wait(ms)
  await page.evaluate(() => {
    const card = document.getElementById('tour-title')
    if (!card) return
    card.style.opacity = '0'
    setTimeout(() => card.remove(), 650)
  })
  await wait(650)
}

/** A pointer that moves like a hand, then presses. */
async function glide(page: Page, selector: string, { click = true, settle = 600 } = {}) {
  const box = await page.locator(selector).first().boundingBox()
  if (!box) throw new Error(`Nothing to point at: ${selector}`)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 22 })
  await wait(240)
  if (click) {
    await page.mouse.down()
    await wait(70)
    await page.mouse.up()
  }
  await wait(settle)
}

/** A slow scroll of an element's own scroller, as someone reading. */
async function read(page: Page, selector: string, by: number, ms = 1600) {
  await page.locator(selector).first().evaluate(async (element, { by, ms }) => {
    const from = element.scrollTop
    const start = performance.now()
    await new Promise<void>((done) => {
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / ms)
        element.scrollTop = from + by * (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2)
        if (t < 1) requestAnimationFrame(step)
        else done()
      }
      requestAnimationFrame(step)
    })
  }, { by, ms })
}

/** Goes to a screen the way a person does, by its address, and waits for it. */
async function open(page: Page, hash: string, ready: string) {
  await page.evaluate((hash) => { window.location.hash = hash }, hash)
  await page.locator(ready).first().waitFor()
}

async function main(folder = 'tour', theme: 'light' | 'dark' = 'light') {
  const out = resolve(folder)
  await mkdir(out, { recursive: true })
  const { chromium } = await import('playwright')
  const { startDemoHub } = await import('./hub.ts')
  const hub = await startDemoHub(await freePort())
  // Playwright's own Chromium when it's installed, else the Chrome on this machine, with a profile of its own.
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }))
  const words = realWords()
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, colorScheme: theme, locale: 'en-US' })
  const elsewhere: string[] = []
  await context.route('**/*', (route) => {
    const asked = route.request().url()
    if (asked.startsWith(hub.url) || asked.startsWith('data:')) return route.continue()
    elsewhere.push(asked)
    return route.abort()
  })
  await context.addInitScript((theme) => {
    localStorage.setItem('binders-note-side', 'distill')
    localStorage.setItem('binders-hub-theme', theme)
  }, theme)
  const signedIn = await context.request.post(`${hub.url}/auth/dev`, { headers: { 'x-binders': '1' }, data: { login: demoPeople[0] } })
  if (!signedIn.ok()) throw new Error(`Couldn’t sign in to the demo hub: ${signedIn.status()}`)
  const page = await context.newPage()
  const { actions } = hub
  const started = Date.now()
  // The film: every frame the browser paints, with when it painted it, written as it comes.
  const frames = resolve(out, 'frames')
  await rm(frames, { recursive: true, force: true })
  await mkdir(frames, { recursive: true })
  const painted: { file: string; at: number }[] = []
  const screen = await context.newCDPSession(page)
  screen.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = resolve(frames, `${String(painted.length).padStart(6, '0')}.jpg`)
    painted.push({ file, at: metadata.timestamp ?? Date.now() / 1000 })
    void writeFile(file, Buffer.from(data, 'base64'))
    void screen.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined)
  })

  try {
    // 1. Home, under a title.
    await page.goto(`${hub.binder}#/home`)
    await page.locator('.home-stats').waitFor()
    await screen.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 })
    await titleCard(page, 'Binders Hub', 'The agent network: from a spec to production, with your coding agents', 2600)
    await caption(page, 'Every agent, what it’s doing now, and what waits on you', 'Mission control')
    await wait(2200)
    await read(page, '.home-page', 520, 2400)
    await wait(1400)
    await read(page, '.home-page', -520, 1600)

    // 2. A spec: what to build, typed on Home, written up as a spec and opened to finish.
    await caption(page, 'Work starts from a spec: say what to build, and it’s written up', 'Spec')
    await glide(page, 'button[aria-label="Spec mode"]', { settle: 500 })
    await glide(page, '#home-ask', { settle: 200 })
    await page.keyboard.type(task, { delay: 30 })
    await wait(500)
    await page.keyboard.press('Enter')
    await page.locator('.cm-content').first().waitFor()
    await wait(1400)
    // The spec opens with its Why chosen, to be typed over.
    await page.keyboard.type(why, { delay: 22 })
    await wait(1600)

    // 3. Distill: an agent reads the spec and proposes its work; accepted, it goes on the board.
    await caption(page, 'Distill reads the spec and proposes the work, for you to accept', 'Distill')
    let spec = hub.hub.state.notes.find((n) => n.title === task)
    for (let tries = 0; !spec?.text?.includes(why) && tries < 20; tries++) {
      await wait(250)
      spec = hub.hub.state.notes.find((n) => n.title === task)
    }
    if (!spec) throw new Error('The spec didn’t reach the hub.')
    await proposeWork(hub.hub, { kind: 'agent', id: 'claude-web' }, 'claude-web', spec, [
      { title: 'Show the yearly price and the two months free on invoice emails', quote: task, brief: 'The invoice email template shows a monthly price only. Add the yearly line and the saving for customers on an annual plan.', done_when: 'An annual customer’s invoice email shows the yearly price and the two months free.', size: 'S', meant_for: 'cursor' },
      { title: 'Say on the invoice which plan it is for', quote: why, brief: 'Name the plan and its cycle at the top of the invoice email, so a yearly invoice can’t be read as a monthly one.', done_when: 'Every invoice email names its plan and whether it’s monthly or yearly.', size: 'S', meant_for: 'claude-web' },
    ])
    await page.locator('.proposals .mini-button').first().waitFor()
    await wait(2600)
    await glide(page, '.proposals .mini-button', { settle: 2000 })
    const made = hub.hub.state.cards.find((c) => c.noteId === spec.id && c.title.startsWith('Show the yearly price'))
    const id = made?.id ?? 'card-faq'

    // 4. The network, live: an idle agent takes the new card from the queue.
    await caption(page, 'The agent network, live: people, agents, and the work between them', 'Network')
    await open(page, '#/network', '.network-hub')
    await wait(3000)
    await caption(page, 'Cursor is free, so it takes the new card. Watch it leave the queue', 'Live')
    hub.hub.touch('cursor', 1)
    await wait(900)
    await actions.claim('cursor', id)
    await wait(2400)
    const steps: { doing: string; progress: number; steps?: { tool?: string; text: string; result?: string }[]; said?: string }[] = [
      { doing: 'Reading the invoice email templates', progress: 0.14, steps: [{ tool: 'Read', text: 'emails/templates/invoice.mjml', result: 'Read 112 lines' }] },
      { doing: 'Finding where the price is shown', progress: 0.32, steps: [{ tool: 'Grep', text: 'formatPrice(', result: '4 matches in 3 files' }] },
      { doing: 'Writing the yearly line', progress: 0.56, steps: [{ tool: 'Edit', text: 'emails/templates/invoice.mjml', result: '+18 −2' }], said: 'Invoices only knew monthly prices: adding the yearly line and the two months free.' },
    ]
    for (const step of steps) {
      await actions.progress('cursor', id, step)
      await wait(1500)
    }
    await caption(page, 'Press any agent to see what it holds', 'Network')
    await glide(page, '.node-agent[aria-label^="Cursor"]', { settle: 2600 })
    await glide(page, '.node-set', { settle: 2200 })
    await page.keyboard.press('Escape')

    // 5. The board, with the card now being built.
    await caption(page, 'One board from a note to production, moving on its own', 'Board')
    await open(page, '#/flow', '.columns')
    await wait(1600)
    await actions.progress('cursor', id, { doing: 'Rendering the emails to check them', progress: 0.74, steps: [{ tool: 'Bash', text: 'npm run emails:render', result: '6 rendered ✓' }] })
    await wait(2600)

    // 6. The card itself: its steps arrive as the agent reports them, then it asks.
    await caption(page, 'Every step the agent takes, as it takes it', 'Card')
    await open(page, `#/work/${id}`, '.sdlc')
    await wait(1400)
    await glide(page, '.work-jump button:has-text("What it did")', { settle: 900 })
    await actions.progress('cursor', id, { doing: 'Running the email tests', progress: 0.9, steps: [{ tool: 'Bash', text: 'npm test -- emails', result: '24 passed ✓' }] })
    await wait(2200)
    await caption(page, 'When it needs you, it asks, and waits', 'Human in the loop')
    await actions.ask('cursor', id, 'Should the beta customers’ invoices show their 20% discount on the yearly line too?')
    await page.locator('.question-card').waitFor()
    await read(page, '.work', -2000, 900)
    await wait(2200)
    await glide(page, '#card-reply', { settle: 300 })
    await page.keyboard.type('Yes, show it under the yearly price.', { delay: 30 })
    await wait(500)
    await glide(page, '.question-card .reply button.primary', { settle: 1800 })
    await actions.progress('cursor', id, { doing: 'Opening the pull request', progress: 0.97, said: 'Showing the discount under the yearly price, as asked. Opening the pull request.' })
    await wait(2000)

    // 7. A change set: three agents' pull requests, reviewed as one.
    await caption(page, 'Pull requests across repos, reviewed and merged as one change set', 'Change sets')
    await open(page, `#/changes/${demoIds.set}`, '#set-tab-debrief')
    await wait(2200)
    await glide(page, '#set-tab-debrief', { settle: 2200 })
    await caption(page, 'A second agent challenges the work before you approve it', 'Challenge')
    await glide(page, '#set-tab-review', { settle: 2600 })

    // 8. Delivery.
    await caption(page, 'Staging, then production on your word', 'Delivery')
    await open(page, '#/delivery', '.envs .env')
    await wait(3200)

    // 9. The Brain.
    await caption(page, 'Ask the Brain anything about the work, and it answers from it', 'Brain')
    await open(page, '#/brain', '#ask-question')
    await glide(page, '#ask-question', { settle: 200 })
    await page.keyboard.type('What are my agents working on?', { delay: 34 })
    await wait(400)
    await page.keyboard.press('Enter')
    await wait(4200)

    // 10. Everything one key away, and room to work.
    await caption(page, 'Everything one key away: ⌘K', 'Command palette')
    await page.keyboard.press('Meta+k')
    await wait(900)
    await page.keyboard.type('net', { delay: 90 })
    await wait(1800)
    await page.keyboard.press('Enter')
    await page.locator('.network-hub').waitFor()
    await wait(1200)
    await caption(page, 'The sidebar folds to a rail, for more room: ⌘\\', 'Focus')
    await page.keyboard.press('Meta+Backslash')
    await wait(3400)
    await page.keyboard.press('Meta+Backslash')
    await wait(800)
    await titleCard(page, 'Binders Hub', 'Self-hosted. Open source. Your agents, your code, your call.', 3000)

    await page.evaluate(() => { document.getElementById('tour-caption')?.remove() })
    const html = (await page.evaluate(() => document.documentElement.outerHTML)).toLowerCase()
    const found = words.filter((word) => html.includes(word))
    if (found.length) throw new Error(`The tour shows something real: ${found.join(', ')}`)
    if (elsewhere.length) throw new Error(`The tour asked for something elsewhere: ${elsewhere.join(', ')}`)
  } finally {
    await screen.send('Page.stopScreencast').catch(() => undefined)
    await wait(300)
    await context.close()
    await browser.close()
    await hub.stop()
    // Each frame held until the next one came, the last for a second: a film at the pace it was painted.
    if (painted.length) {
      const list = painted.map((frame, i) => `file '${frame.file}'\nduration ${Math.max(0.001, (painted[i + 1]?.at ?? frame.at + 1) - frame.at).toFixed(4)}`).join('\n')
      const concat = resolve(frames, 'frames.txt')
      await writeFile(concat, `ffconcat version 1.0\n${list}\nfile '${painted.at(-1)!.file}'\n`)
      const mp4 = resolve(out, `tour-${theme}.mp4`)
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concat, '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-movflags', '+faststart', mp4])
      await rm(frames, { recursive: true, force: true })
      console.log(`${mp4}  ${((Date.now() - started) / 1000).toFixed(1)}s, ${painted.length} frames`)
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv[2], process.argv[3] === 'dark' ? 'dark' : 'light')
