import { createHash } from 'node:crypto'

// An image copied from one registry to another over the registries' own HTTP API (OCI distribution), with no Docker:
// for Cloudflare Containers, which run images from Cloudflare's own registry, where the hub puts binders-machine.
// One platform's manifest, its config and its layers, each blob skipped when the far side has it already.

export interface ImageAt {
  /** The registry's host, such as ghcr.io. */
  host: string
  repo: string
  tag: string
  /** Basic credentials, for a registry that wants them (pull from a public image needs none). */
  username?: string
  password?: string
}

const manifestTypes = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/** A registry's requests, signed in as its WWW-Authenticate says: a bearer token from its realm, asked with any credentials. */
function client(at: ImageAt, scope: string, fetchImpl: typeof fetch) {
  let bearer: string | undefined
  const basic = at.username ? `Basic ${Buffer.from(`${at.username}:${at.password ?? ''}`).toString('base64')}` : undefined
  const ask = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const go = () => fetchImpl(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(bearer ? { authorization: `Bearer ${bearer}` } : basic ? { authorization: basic } : {}) }, redirect: 'follow' })
    let answer = await go()
    const challenge = answer.headers.get('www-authenticate') ?? ''
    if (answer.status === 401 && /^Bearer /i.test(challenge) && !bearer) {
      const params = Object.fromEntries([...challenge.slice(7).matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
      const realm = new URL(params.realm!)
      if (params.service) realm.searchParams.set('service', params.service)
      realm.searchParams.set('scope', params.scope ?? scope)
      const got = await fetchImpl(realm, { headers: basic ? { authorization: basic } : {} })
      if (!got.ok) throw new Error(`${at.host} didn’t sign the hub in (${got.status})`)
      const body = (await got.json()) as { token?: string; access_token?: string }
      bearer = body.token ?? body.access_token
      if (!bearer) throw new Error(`${at.host} gave no token`)
      answer = await go()
    }
    return answer
  }
  return { ask, base: `https://${at.host}/v2/${at.repo}` }
}

/**
 * An image by its digest, as its registry has it now (`host/repo@sha256:…`), for a cloud to run exactly that: a tag
 * like `latest` moves, and a cloud may keep an old one under it a while (Azure's session pools did). An image named by
 * its digest already is given back as it is.
 */
export async function pinnedImage(image: string, options: { fetch?: typeof fetch } = {}): Promise<string> {
  if (image.includes('@sha256:')) return image
  const slash = image.indexOf('/')
  const host = image.slice(0, slash)
  const rest = image.slice(slash + 1)
  const colon = rest.lastIndexOf(':')
  const repo = colon > 0 ? rest.slice(0, colon) : rest
  const tag = colon > 0 ? rest.slice(colon + 1) : 'latest'
  if (slash < 1 || !host.includes('.') || !repo) throw new Error(`${image} isn’t an image a registry names`)
  const registry = client({ host, repo, tag }, `repository:${repo}:pull`, options.fetch ?? fetch)
  const answer = await registry.ask(`${registry.base}/manifests/${tag}`, { method: 'HEAD', headers: { accept: manifestTypes } })
  const digest = answer.headers.get('docker-content-digest')
  if (!answer.ok || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${host} didn’t say which ${repo}:${tag} it has (${answer.status})`)
  return `${host}/${repo}@${digest}`
}

/**
 * Copies one platform of an image (linux/amd64 unless said) from one registry to another, and gives its manifest's
 * digest there, for a deployment pinned to it. `say` hears each blob as it goes.
 */
export async function copyImage(from: ImageAt, to: ImageAt, options: { platform?: string; fetch?: typeof fetch; say?: (line: string) => void } = {}): Promise<string> {
  const fetchImpl = options.fetch ?? fetch
  const [os, arch] = (options.platform ?? 'linux/amd64').split('/')
  const source = client(from, `repository:${from.repo}:pull`, fetchImpl)
  const target = client(to, `repository:${to.repo}:pull,push`, fetchImpl)
  let manifest = await source.ask(`${source.base}/manifests/${from.tag}`, { headers: { accept: manifestTypes } })
  if (!manifest.ok) throw new Error(`${from.host} has no ${from.repo}:${from.tag} (${manifest.status})`)
  let type = manifest.headers.get('content-type') ?? ''
  let body = Buffer.from(await manifest.arrayBuffer())
  // An index of platforms: the one asked for.
  if (/index|manifest\.list/.test(type)) {
    const index = JSON.parse(body.toString('utf8')) as { manifests: { digest: string; platform?: { os?: string; architecture?: string } }[] }
    const chosen = index.manifests.find((m) => m.platform?.os === os && m.platform?.architecture === arch)
    if (!chosen) throw new Error(`${from.repo}:${from.tag} has no ${os}/${arch} image`)
    manifest = await source.ask(`${source.base}/manifests/${chosen.digest}`, { headers: { accept: manifestTypes } })
    if (!manifest.ok) throw new Error(`${from.host} didn’t give its ${os}/${arch} manifest (${manifest.status})`)
    type = manifest.headers.get('content-type') ?? 'application/vnd.oci.image.manifest.v1+json'
    body = Buffer.from(await manifest.arrayBuffer())
  }
  const parsed = JSON.parse(body.toString('utf8')) as { config: { digest: string; size: number }; layers: { digest: string; size: number }[] }
  for (const blob of [parsed.config, ...parsed.layers]) {
    const there = await target.ask(`${target.base}/blobs/${blob.digest}`, { method: 'HEAD' })
    if (there.ok) continue
    options.say?.(`Copying ${blob.digest.slice(7, 19)} (${Math.round(blob.size / 1024 / 1024)} MB)`)
    const got = await source.ask(`${source.base}/blobs/${blob.digest}`)
    if (!got.ok || !got.body) throw new Error(`${from.host} didn’t give the blob ${blob.digest} (${got.status})`)
    const started = await target.ask(`${target.base}/blobs/uploads/`, { method: 'POST' })
    const location = started.headers.get('location')
    if (started.status !== 202 || !location) throw new Error(`${to.host} didn’t start an upload (${started.status})`)
    const upload = new URL(location, `https://${to.host}`)
    upload.searchParams.set('digest', blob.digest)
    const put = await target.ask(upload.toString(), { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-length': String(blob.size) }, body: got.body, duplex: 'half' } as RequestInit)
    if (put.status !== 201) throw new Error(`${to.host} didn’t take the blob ${blob.digest} (${put.status})`)
  }
  const stored = await target.ask(`${target.base}/manifests/${to.tag}`, { method: 'PUT', headers: { 'content-type': type }, body })
  if (stored.status !== 201) throw new Error(`${to.host} didn’t take the manifest (${stored.status})`)
  return stored.headers.get('docker-content-digest') ?? `sha256:${createHash('sha256').update(body).digest('hex')}`
}
