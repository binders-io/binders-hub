import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { addresses, decodeWords, htmlWords, looksLikeMail, parameters, parseFormData, parseMail, sizeWords, trimQuoted } from '../src/listen/mime.ts'

/** A mail as it's sent: lines joined with CRLF. */
const mail = (...lines: (string | Buffer)[]) => Buffer.concat(lines.flatMap((line, i) => [typeof line === 'string' ? Buffer.from(line, 'utf8') : line, ...(i < lines.length - 1 ? [Buffer.from('\r\n')] : [])]))
const b64 = (text: string | Buffer) => (typeof text === 'string' ? Buffer.from(text, 'utf8') : text).toString('base64')

describe('a mail’s headers', () => {
  it('are unfolded, with encoded words decoded in B and Q and any charset', () => {
    assert.equal(decodeWords(`=?UTF-8?B?${b64('Café order')}?= =?UTF-8?Q?_is_late_=E2=80=94_again?=`), 'Café order is late — again')
    assert.equal(decodeWords('Hello =?iso-8859-1?q?Andr=E9?= and =?windows-1252?Q?=80_5?='), 'Hello André and € 5')
    // A character split between two words.
    assert.equal(decodeWords(`=?utf-8?B?${b64(Buffer.from([0x43, 0x61, 0x66, 0xc3]))}?=\r\n =?utf-8?B?${b64(Buffer.from([0xa9]))}?=`.replace(/\r\n/g, '')), 'Café')
    assert.equal(decodeWords(`=?koi8-r?B?${b64(Buffer.from([0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]))}?=`), 'Привет')
    assert.equal(decodeWords('=?x-unknown?Q?Hello?= there'), 'Hello there', 'an unknown charset is read as UTF-8')
    assert.equal(decodeWords('Plain words, =? not encoded'), 'Plain words, =? not encoded')
    const read = parseMail(mail('Subject: Re: the quarterly', '  report is =?utf-8?Q?ready_=F0=9F=93=8A?=', 'From: x@example.com', '', 'Body'))
    assert.equal(read.subject, 'Re: the quarterly report is ready 📊')
  })

  it('read address lists with names, quoted strings, comments and groups', () => {
    assert.deepEqual(addresses('"Lima, Ana" <ana@example.com>'), [{ name: 'Lima, Ana', address: 'ana@example.com' }])
    assert.deepEqual(addresses('Support <support@example.com>, bo@example.com (Bo Silva), "=?utf-8?Q?Jos=C3=A9?=" <jose@example.com>, Team: cy@example.com, di@example.com;, undisclosed-recipients:;'), [
      { name: 'Support', address: 'support@example.com' },
      { name: 'Bo Silva', address: 'bo@example.com' },
      { name: 'José', address: 'jose@example.com' },
      { address: 'cy@example.com' },
      { address: 'di@example.com' },
    ])
    assert.deepEqual(addresses('=?utf-8?B?' + b64('Zoë Ng') + '?= <zoe@example.com>'), [{ name: 'Zoë Ng', address: 'zoe@example.com' }])
    assert.deepEqual(addresses('"Ana \\"the fixer\\" Lima" <ana@example.com>'), [{ name: 'Ana "the fixer" Lima', address: 'ana@example.com' }])
  })

  it('say which mail it is and answers, when it was sent, and whether a machine sent it', () => {
    const read = parseMail(mail(
      'Message-ID: <reply-2@mail.example.com>',
      'In-Reply-To: <first-1@mail.example.com>',
      'References: <first-1@mail.example.com>',
      '  <reply-1@mail.example.com>',
      'Date: Fri, 5 Dec 2026 09:30:00 +0100 (CET)',
      'From: Ana Lima <ana@example.com>',
      'To: Acme Support <support@example.com>',
      '',
      'Thanks.',
    ))
    assert.deepEqual([read.messageId, read.inReplyTo, read.references, read.date, read.auto], ['reply-2@mail.example.com', 'first-1@mail.example.com', ['first-1@mail.example.com', 'reply-1@mail.example.com'], '2026-12-05T08:30:00.000Z', false])
    const auto = (header: string) => parseMail(mail('From: robot@example.com', header, '', 'Hi')).auto
    assert.equal(auto('Auto-Submitted: auto-replied'), true)
    assert.equal(auto('Auto-Submitted: no'), false)
    assert.equal(auto('Precedence: bulk'), true)
    assert.equal(auto('Precedence: list'), true)
    assert.equal(auto('List-Id: Acme news <news.example.com>'), true)
    assert.equal(auto('X-Mailer: Acme'), false)
  })
})

describe('a mail’s parts', () => {
  it('are read nested, each in its own encoding and charset, with what’s attached named and never kept', () => {
    const pdf = Buffer.alloc(3000, 7)
    const forwarded = mail('From: billing@example.com', 'Subject: =?utf-8?Q?Invoice_42_=E2=80=93_December?=', '', 'Pay by Friday.')
    const read = parseMail(mail(
      'From: Ana Lima <ana@example.com>',
      'To: support@example.com',
      'Subject: Export broken',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="outer"',
      '',
      'This is a multi-part message in MIME format.',
      '--outer',
      'Content-Type: multipart/alternative; boundary=inner',
      '',
      '--inner',
      'Content-Type: text/plain; charset=iso-8859-1',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Ol=E1, the export =',
      'is broken since 09:00 =3D this morning.',
      '--inner',
      'Content-Type: multipart/related; boundary="rel"',
      '',
      '--rel',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64('<p>Olá, the export is <b>broken</b>.</p><img src="cid:logo">'),
      '--rel',
      'Content-Type: image/png',
      'Content-ID: <logo>',
      'Content-Disposition: inline',
      'Content-Transfer-Encoding: base64',
      '',
      b64(Buffer.alloc(40, 1)),
      '--rel--',
      '--inner--',
      '--outer',
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      ...b64(pdf).match(/.{1,76}/g)!,
      '--outer',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename*=utf-8\'\'r%C3%A9sum%C3%A9%20final.pdf',
      '',
      'xyz',
      '--outer',
      'Content-Type: application/vnd.ms-excel',
      'Content-Disposition: attachment;',
      ' filename*0*=utf-8\'\'Quarterly%20;',
      ' filename*1="report.xlsx"',
      'Content-Transfer-Encoding: base64',
      '',
      b64('cells'),
      '--outer',
      'Content-Type: message/rfc822',
      '',
      forwarded,
      '--outer--',
      'An epilogue nobody reads.',
    ))
    assert.equal(read.text, 'Olá, the export is broken since 09:00 = this morning.', 'the plain text, decoded from quoted-printable Latin-1')
    assert.deepEqual(read.attachments, [
      { name: 'report.pdf', type: 'application/pdf', size: 3000 },
      { name: 'résumé final.pdf', type: 'application/octet-stream', size: 3 },
      { name: 'Quarterly report.xlsx', type: 'application/vnd.ms-excel', size: 5 },
      { name: 'Invoice 42 – December', type: 'message/rfc822', size: forwarded.length },
    ], 'the picture the HTML shows isn’t listed')
    assert.ok(!JSON.stringify(read).includes(pdf.toString('base64').slice(0, 40)), 'nothing attached is kept')
  })

  it('take the HTML’s words when there’s no plain text, and the plain text’s charset from its part', () => {
    const html = parseMail(mail(
      'From: news@example.com',
      'Content-Type: text/html; charset="windows-1252"',
      'Content-Transfer-Encoding: 8bit',
      '',
      Buffer.concat([Buffer.from('<html><head><title>Not this</title><style>p { color: red }</style></head><body><p>Price: 5 '), Buffer.from([0x80]), Buffer.from(' &amp; up</p><!-- a comment --><img src="https://tracker.example.com/p.gif"><script>alert(1)</script></body></html>')]),
    ))
    assert.equal(html.text, 'Price: 5 € & up')
    const empty = parseMail(mail('From: a@example.com', 'Content-Type: multipart/alternative; boundary=b', '', '--b', 'Content-Type: text/plain', '', '', '--b', 'Content-Type: text/html', '', '<div>Only here</div>', '--b--'))
    assert.equal(empty.text, 'Only here', 'an empty plain part gives way to the HTML')
    const plain8bit = parseMail(mail('From: a@example.com', '', Buffer.from('Ação rápida', 'utf8')))
    assert.equal(plain8bit.text, 'Ação rápida', 'no charset: UTF-8 when it reads as it')
    const latin = parseMail(mail('From: a@example.com', 'Content-Type: text/plain; charset=us-ascii', '', Buffer.from([0x63, 0x61, 0x66, 0xe9])))
    assert.equal(latin.text, 'café', 'ASCII that isn’t: Windows-1252 when it isn’t UTF-8')
    const unknown = parseMail(mail('From: a@example.com', 'Content-Type: text/plain; charset=x-made-up', '', 'Fine words'))
    assert.equal(unknown.text, 'Fine words')
    const binary = parseMail(mail('From: a@example.com', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: binary', '', 'Straight through'))
    assert.equal(binary.text, 'Straight through')
  })

  it('stop at a depth and a count, and read a broken mail as far as it goes', () => {
    const deep = (n: number): string[] => (n === 0 ? ['Content-Type: text/plain', '', 'Bottom'] : [`Content-Type: multipart/mixed; boundary=b${n}`, '', `--b${n}`, ...deep(n - 1), `--b${n}--`])
    assert.equal(parseMail(mail('From: a@example.com', ...deep(5))).text, 'Bottom')
    assert.equal(parseMail(mail('From: a@example.com', ...deep(30))).text, '', 'too deep is left out')
    const unclosed = parseMail(mail('From: a@example.com', 'Content-Type: multipart/mixed; boundary=x', '', '--x', 'Content-Type: text/plain', '', 'Cut short'))
    assert.equal(unclosed.text, 'Cut short')
    assert.deepEqual(parseMail(Buffer.from('')).to, [])
    assert.equal(looksLikeMail(mail('From: a@example.com', 'Subject: Hi', '', 'Body')), true)
    assert.equal(looksLikeMail(Buffer.from('Just some words: and more\n\nThen more')), false)
  })

  it('name parameters as RFC 2231 has them, and as some mailers do with encoded words', () => {
    assert.deepEqual({ ...parameters('attachment; filename="plain.txt"; filename*=UTF-8\'en\'%E2%82%AC%20rates.txt').params }, { filename: '€ rates.txt' })
    assert.deepEqual({ ...parameters('attachment; filename="=?utf-8?B?' + b64('Relatório.pdf') + '?="').params }, { filename: 'Relatório.pdf' })
    assert.deepEqual({ ...parameters('attachment; filename*0="long"; filename*1="-name"; filename*2=".txt"').params }, { filename: 'long-name.txt' })
    assert.deepEqual({ ...parameters('text/plain; charset=iso-8859-1; format=flowed').params }, { charset: 'iso-8859-1', format: 'flowed' })
    assert.equal(parameters('Text/HTML; charset=utf-8').value, 'text/html')
    assert.equal(Object.getPrototypeOf(parameters('a; __proto__=x').params), null)
  })

  it('undo quoted-printable’s soft breaks and the spaces added on the way, and keep a Q-encoded word’s last space', () => {
    const read = parseMail(mail('From: a@example.com', 'Content-Type: text/plain', 'Content-Transfer-Encoding: quoted-printable', '', 'Totals:   ', 'Line one=', ' continues=20=20', 'Price =3D 5 =E2=82=AC', 'An = sign alone'))
    assert.equal(read.text, 'Totals:\nLine one continues  \nPrice = 5 €\nAn = sign alone')
    assert.equal(decodeWords('=?utf-8?Q?a_?= =?utf-8?Q?b?='), 'a b')
  })

  it('read a mail made to be slow in no time: unclosed tags, scripts and comments, long runs of spaces', () => {
    const started = Date.now()
    // A < with no > after it is only words; an unclosed script is left out to the end.
    const words = htmlWords(`<!doctype html><?xml version="1.0"?>${'<a'.repeat(200_000)}${'<script'.repeat(50_000)}`)
    assert.ok(words.startsWith('<a<a') && !words.includes('script') && !words.includes('doctype'))
    // A tag ends after its quoted values, as a browser reads it.
    assert.equal(htmlWords(`${'<b title="<script>">x'.repeat(20_000)}${'<!--'.repeat(20_000)}`), Array(20_000).fill('x').join(' '))
    assert.equal(htmlWords('<p>Before</p><a title="never closed>After</a>'), 'Before')
    assert.equal(htmlWords(`<p>1 < 2 and 3 > 2</p>${'<'.repeat(200_000)}`).slice(0, 18), '1 < 2 and 3 > 2\n<<')
    parseMail(mail('From: a@example.com', 'Content-Type: text/plain', 'Content-Transfer-Encoding: quoted-printable', '', `${' '.repeat(500_000)}x${'= '.repeat(100_000)}`))
    trimQuoted(`On ${'x '.repeat(50_000)}\n${'>'.repeat(50_000)}\n${'-- \n\n'.repeat(10_000)}`)
    decodeWords(`${'=?utf-8?q?'.repeat(50_000)}${'a'.repeat(100_000)}`)
    addresses(`${'"'.repeat(1)}${'(<'.repeat(100_000)}`)
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`)
  })

  it('say sizes as people do', () => {
    assert.deepEqual([sizeWords(1), sizeWords(340), sizeWords(12_345), sizeWords(1_468_006)], ['1 byte', '340 bytes', '12 KB', '1.4 MB'])
  })
})

describe('a reply’s quote', () => {
  it('is cut from Gmail’s reply at “On … wrote:”, wrapped or not, with the signature before it', () => {
    const gmail = ['Thanks, that fixed it.', '', 'On Fri, Dec 5, 2026 at 9:00 AM Ana Lima <ana@example.com>', 'wrote:', '', '> The export is broken.', '>', '> Ana', '>'].join('\n')
    assert.equal(trimQuoted(gmail), 'Thanks, that fixed it.')
    const signed = ['Looking now.', '', '-- ', 'Bo Silva', 'Acme Support', '', 'On Fri, Dec 5, 2026 at 9:00 AM Ana Lima <ana@example.com> wrote:', '> The export is broken.'].join('\r\n')
    assert.equal(trimQuoted(signed), 'Looking now.')
    const html = '<div dir="ltr">Fixed now.<br></div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Fri, Dec 5, 2026 at 9:00 AM Ana Lima &lt;<a href="mailto:ana@example.com">ana@example.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex"><div dir="ltr">The export is broken.</div></blockquote></div>'
    assert.equal(trimQuoted(htmlWords(html)), 'Fixed now.')
  })

  it('is cut from Outlook’s reply at its header block or “Original Message”', () => {
    const outlook = ['I can reproduce it.', '', 'Bo', '', '________________________________', 'From: Ana Lima <ana@example.com>', 'Sent: Friday, December 5, 2026 9:00 AM', 'To: Acme Support <support@example.com>', 'Subject: Export broken', '', 'The export is broken.'].join('\r\n')
    assert.equal(trimQuoted(outlook), 'I can reproduce it.\n\nBo')
    const older = ['Will do.', '', '-----Original Message-----', 'From: Ana Lima [mailto:ana@example.com]', 'Sent: Friday, December 5, 2026 9:00 AM', 'To: Support', 'Subject: RE: Export broken', '', 'Can you look?'].join('\n')
    assert.equal(trimQuoted(older), 'Will do.')
    const web = '<div>On it.</div><hr><div id="divRplyFwdMsg"><b>From:</b> Ana Lima &lt;ana@example.com&gt;<br><b>Sent:</b> Friday, December 5, 2026 9:00 AM<br><b>To:</b> Support &lt;support@example.com&gt;<br><b>Subject:</b> Export broken</div><div>The export is broken.</div>'
    assert.equal(trimQuoted(htmlWords(web)), 'On it.')
  })

  it('is cut from Apple Mail’s reply, whose “On … wrote:” is quoted too', () => {
    const apple = ['Yes, since this morning.', '', 'Sent from my iPhone', '', '> On 5 Dec 2026, at 09:00, Bo Silva <bo@example.com> wrote:', '> ', '> Is the export still broken?', '> ', '> > On 4 Dec 2026, at 17:00, Ana Lima <ana@example.com> wrote:', '> > The export is broken.'].join('\n')
    assert.equal(trimQuoted(apple), 'Yes, since this morning.\n\nSent from my iPhone')
    const html = '<html><body><div>Yes.</div><div><br><blockquote type="cite"><div>On 5 Dec 2026, at 09:00, Bo Silva &lt;bo@example.com&gt; wrote:</div><br><div><div>Is it broken?</div></div></blockquote></div></body></html>'
    assert.equal(htmlWords(html), 'Yes.\n\n> On 5 Dec 2026, at 09:00, Bo Silva <bo@example.com> wrote:\n>\n> Is it broken?')
    assert.equal(trimQuoted(htmlWords(html)), 'Yes.')
  })

  it('isn’t cut where it would lose words: answers between quoted lines, what’s forwarded, a long “signature”, or all of it', () => {
    const between = ['On Fri, Dec 5, 2026 at 9:00 AM Ana Lima <ana@example.com> wrote:', '> Which version?', '2.4.1', '> Since when?', 'This morning.'].join('\n')
    assert.equal(trimQuoted(between), between)
    const forward = ['FYI, see below.', '', '-- ', 'Bo', '', '---------- Forwarded message ---------', 'From: Ana Lima <ana@example.com>', 'Date: Fri, Dec 5, 2026 at 9:00 AM', 'Subject: Export broken', 'To: <support@example.com>', '', 'The export is broken.'].join('\n')
    assert.equal(trimQuoted(forward), forward)
    const outlookForward = ['Passing this on.', '', 'From: Ana Lima <ana@example.com>', 'Sent: Friday, December 5, 2026 9:00 AM', 'Subject: Export broken', '', 'The export is broken.'].join('\n')
    assert.equal(trimQuoted(outlookForward, 'FW: Export broken'), outlookForward)
    assert.equal(trimQuoted(outlookForward, 'RE: Export broken'), 'Passing this on.')
    const long = ['Notes:', '--', ...Array.from({ length: 20 }, (_, i) => `Point ${i + 1}`)].join('\n')
    assert.equal(trimQuoted(long), long)
    const onlyQuote = ['On Fri, Dec 5, 2026 at 9:00 AM Ana Lima <ana@example.com> wrote:', '> Is it fixed?'].join('\n')
    assert.equal(trimQuoted(onlyQuote), onlyQuote)
    assert.equal(trimQuoted('On the whole I think it wrote:\nfine'), 'On the whole I think it wrote:\nfine')
  })
})

describe('a form a mail service posts', () => {
  it('has its fields, each in its charset and cut to what a field holds, and its files only by name and size', () => {
    const body = mail(
      '--xYzZY',
      'Content-Disposition: form-data; name="from"',
      '',
      'Ana Lima <ana@example.com>',
      '--xYzZY',
      'Content-Disposition: form-data; name="text"',
      'Content-Type: text/plain; charset=iso-8859-1',
      '',
      Buffer.from([0x4f, 0x6c, 0xe1]),
      '--xYzZY',
      'Content-Disposition: form-data; name="long"',
      '',
      'x'.repeat(50),
      '--xYzZY',
      'Content-Disposition: form-data; name="email"',
      '',
      'y'.repeat(50),
      '--xYzZY',
      'Content-Disposition: form-data; name="attachment1"; filename="photo.jpg"',
      'Content-Type: image/jpeg',
      '',
      Buffer.from([0xff, 0xd8, 0xff, 0x0d, 0x0a, 0x00]),
      '--xYzZY',
      'Content-Disposition: form-data; name="attachment2"; filename*=UTF-8\'\'%C3%BCber.txt',
      'Content-Type: text/plain',
      '',
      'abc',
      '--xYzZY--',
      '',
    )
    const parts = parseFormData(body, 'xYzZY', { bytes: 20, of: { email: 100 } })
    assert.deepEqual(parts.map((p) => [p.name, p.filename, p.type, p.size, p.bytes.length]), [
      ['from', undefined, 'text/plain', 26, 20],
      ['text', undefined, 'text/plain', 3, 3],
      ['long', undefined, 'text/plain', 50, 20],
      ['email', undefined, 'text/plain', 50, 50],
      ['attachment1', 'photo.jpg', 'image/jpeg', 6, 0],
      ['attachment2', 'über.txt', 'text/plain', 3, 0],
    ])
    assert.equal(parts[1].charset, 'iso-8859-1')
  })
})
