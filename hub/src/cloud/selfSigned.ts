import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

// A certificate of the hub's own for one run's machine, which the hub makes, hands the machine with its start (through
// the cloud's API, as a secret), and then trusts alone: a machine on a public address (Azure Container Instances) serves
// HTTPS with it, and the hub, pinning it, knows it's that machine and nobody between. Node signs but doesn't make
// certificates, so this writes the few DER structures of a self-signed X.509 certificate (an EC P-256 key, ECDSA with
// SHA-256): no extensions, a version 1 certificate, as a trust anchor of its own.

const der = (tag: number, body: Buffer) => {
  const n = body.length
  const length = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : n < 0x10000 ? Buffer.from([0x82, n >> 8, n & 0xff]) : Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, body])
}
const sequence = (...items: Buffer[]) => der(0x30, Buffer.concat(items))
const set = (...items: Buffer[]) => der(0x31, Buffer.concat(items))
const integer = (bytes: Buffer) => der(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes)
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number)
  const out = [a! * 40 + b!]
  for (const n of rest) {
    const parts: number[] = []
    let v = n
    do {
      parts.unshift(v & 0x7f)
      v >>= 7
    } while (v > 0)
    for (let i = 0; i < parts.length - 1; i++) parts[i]! |= 0x80
    out.push(...parts)
  }
  return der(0x06, Buffer.from(out))
}
const utf8 = (text: string) => der(0x0c, Buffer.from(text, 'utf8'))
const utcTime = (at: Date) => der(0x17, Buffer.from(at.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'))
const bitString = (bytes: Buffer) => der(0x03, Buffer.concat([Buffer.from([0]), bytes]))
const pem = (label: string, body: Buffer) => `-----BEGIN ${label}-----\n${body.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`

export interface RunCertificate {
  cert: string
  key: string
  /** Its SHA-256 fingerprint, as Node's peer certificate gives it (AB:CD:…). */
  fingerprint: string
}

/** A certificate and its key for one run's machine, good for `days` (a run lasts eight hours at most). */
export function runCertificate(name = 'binders-run', days = 2): RunCertificate {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const ecdsaSha256 = sequence(oid('1.2.840.10045.4.3.2'))
  const subject = sequence(set(sequence(oid('2.5.4.3'), utf8(name))))
  const now = new Date(Date.now() - 5 * 60_000)
  const tbs = sequence(
    integer(Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    ecdsaSha256,
    subject,
    sequence(utcTime(now), utcTime(new Date(now.getTime() + days * 86_400_000))),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
  )
  const certificate = sequence(tbs, ecdsaSha256, bitString(sign('sha256', tbs, privateKey)))
  const fingerprint = createHash('sha256').update(certificate).digest('hex').toUpperCase().match(/.{2}/g)!.join(':')
  return { cert: pem('CERTIFICATE', certificate), key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), fingerprint }
}
