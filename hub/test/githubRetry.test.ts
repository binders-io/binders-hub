import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { GitHub, GitHubError } from '../src/github.ts'

// GitHub failing on its side (a 500 page, a 502) is asked again, where asking twice can't make two of something.

describe('GitHub failing on its side', () => {
  const was = GitHub.retryMs
  GitHub.retryMs = [1, 1]
  after(() => { GitHub.retryMs = was })

  async function fake(fails: number, status = 500) {
    const asked: string[] = []
    let left = fails
    const server = createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`)
      request.resume()
      request.on('end', () => {
        if (left-- > 0) {
          response.writeHead(status, { 'content-type': 'text/html' }).end('<html>Something went wrong on our side</html>')
          return
        }
        response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: 'made', number: 7, html_url: 'u' }))
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    return { github: new GitHub('t', `http://127.0.0.1:${(server.address() as AddressInfo).port}`), asked, close: () => new Promise((done) => server.close(done)) }
  }

  it('asks again for a tree or a commit, which are named by what’s in them', async () => {
    const set = await fake(2, 502)
    try {
      assert.equal(await set.github.makeTree('o/r', 'base', [{ path: 'a', mode: '100644', type: 'blob', content: 'x' }]), 'made')
      assert.deepEqual(set.asked, ['POST /repos/o/r/git/trees', 'POST /repos/o/r/git/trees', 'POST /repos/o/r/git/trees'])
    } finally {
      await set.close()
    }
  })

  it('says GitHub’s status, not a JSON error, when it still fails', async () => {
    const set = await fake(5)
    try {
      await assert.rejects(set.github.makeCommit('o/r', 'm', 'tree', ['p']), (error: GitHubError) => error.status === 500 && /GitHub answered 500/.test(error.message))
      assert.equal(set.asked.length, 3, 'twice more, then it says so')
    } finally {
      await set.close()
    }
  })

  it('doesn’t ask again for what it would make twice: an issue, a comment, a pull request', async () => {
    const set = await fake(1)
    try {
      await assert.rejects(set.github.createIssue('o/r', { title: 'T', body: 'B' } as never), (error: GitHubError) => error.status === 500)
      assert.deepEqual(set.asked, ['POST /repos/o/r/issues'])
    } finally {
      await set.close()
    }
  })
})
