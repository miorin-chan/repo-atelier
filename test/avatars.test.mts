/** Author pictures: which service is asked for whom, what is kept, and what the panel shows. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { createBackends } from '../dist/node/index.js'
import { createAvatars, hostedRepository } from '../dist/node/avatars.js'
import { createHandlers } from './.helpers/fake-host.mts'
import { applyGitTestEnv, callJson, createFakeFs, createFakeSubprocess, git, initRepo, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { mountPanel } from './.helpers/jujutsu-panel.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'
import { JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'

applyGitTestEnv()

const DAY = 86_400_000
const START = Date.UTC(2026, 0, 1)
const SHA = 'a'.repeat(40)
const signal = new AbortController().signal
const picture = (text: string) => new Response(text, { headers: { 'content-type': 'image/png' } })
const shown = (text: string) => `data:image/png;base64,${Buffer.from(text).toString('base64')}`
const gravatar = (email: string) => `https://gravatar.com/avatar/${createHash('sha256').update(email).digest('hex')}?s=64&d=404`

function scratch(t: TestContext) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-avatars-')))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** A web of fixed answers that records every request, at a clock the test moves. */
function service(answers: Record<string, () => Response>, cacheDirectory?: string) {
  const asked: string[] = []
  const warnings: string[] = []
  const clock = { now: START }
  const web = {
    cacheDirectory,
    async fetch(url: string) {
      asked.push(url)
      return answers[url]?.() ?? new Response(null, { status: 404 })
    },
  }
  const start = () => createAvatars(web, { now: () => clock.now, warn: message => warnings.push(message) })
  const taken = () => asked.splice(0)
  return { web, clock, warnings, start, taken }
}

const author = (email: string, url: string | null, sha: string | null = SHA) => ({
  email, origin: async () => url === null ? null : { url, sha },
})

test('each author is looked up where the repository is pushed, and on Gravatar otherwise', async t => {
  const api = `https://api.github.com/repos/octocat/hello/commits/${SHA}`
  const account = (avatar_url: string) => () => Response.json({ author: { avatar_url } })
  const lab = 'https://gitlab.com/api/v4/avatar?email=ada%40mail.co&size=64'
  const upload = 'https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png?width=64'
  const face = 'https://avatars.githubusercontent.com/u/1?v=4&s=64'
  const hub = 'git@github.com:octocat/hello.git'
  const own = gravatar('ada@mail.co')
  const cases: [string, ReturnType<typeof author>, Record<string, () => Response>, string[], string | null][] = [
    ['a private GitHub address names its account', author('583231+octocat@users.noreply.github.com', hub),
      { 'https://avatars.githubusercontent.com/u/583231?s=64': () => picture('id') }, ['https://avatars.githubusercontent.com/u/583231?s=64'], 'id'],
    ['so does the older form', author('octocat@users.noreply.github.com', null),
      { 'https://github.com/octocat.png?size=64': () => picture('name') }, ['https://github.com/octocat.png?size=64'], 'name'],
    ['GitHub knows the author of a pushed commit', author('ada@mail.co', hub),
      { [api]: account('https://avatars.githubusercontent.com/u/1?v=4'), [face]: () => picture('hub') }, [api, face], 'hub'],
    ['an email no GitHub account claims', author('ada@mail.co', hub),
      { [api]: () => Response.json({ author: null }), [own]: () => picture('own') }, [api, own], 'own'],
    ['an author without a pushed commit', author('ada@mail.co', hub, null), { [own]: () => picture('own') }, [own], 'own'],
    ['a picture on a host GitHub does not serve from', author('ada@mail.co', hub), { [api]: account('https://evil.test/u/1') }, [api, own], null],
    ['GitLab knows the email', author('ada@mail.co', 'https://gitlab.com/group/sub/hello.git'),
      { [lab]: () => Response.json({ avatar_url: 'https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png' }), [upload]: () => picture('lab') }, [lab, upload], 'lab'],
    ['GitLab points at a stand-in', author('ada@mail.co', 'https://gitlab.com/group/hello'),
      { [lab]: () => Response.json({ avatar_url: 'https://secure.gravatar.com/avatar/0?d=identicon' }) }, [lab, own], null],
    ['any other remote', author(' Ada@Mail.co', 'https://git.mail.co/hello'), { [own]: () => picture('own') }, [own], 'own'],
    ['an answer that is no picture', author('ada@mail.co', null), { [own]: () => new Response('<html>', { headers: { 'content-type': 'text/html' } }) }, [own], null],
    ['an address no service can know', author('ada@laptop.local', hub), {}, [], null],
    ['no address', author('ada', hub), {}, [], null],
  ]
  for (const [name, who, answers, requests, image] of cases) await t.test(name, async () => {
    const { start, taken } = service(answers)
    assert.deepEqual(await start().read(who), { image: image === null ? null : shown(image) })
    assert.deepEqual(taken(), requests)
  })
})

test('only remotes on github.com and gitlab.com name an account', () => {
  const hello = { service: 'github', path: 'octocat/hello' }
  for (const url of ['https://github.com/octocat/hello', 'https://me:token@github.com/octocat/hello.git', 'git@github.com:octocat/hello.git',
    'ssh://git@github.com:22/octocat/hello.git']) assert.deepEqual(hostedRepository(url), hello, url)
  for (const url of ['https://github.com.evil.test/octocat/hello', 'https://evil.test/github.com/octocat/hello', '/src/github.com/octocat/hello',
    'https://github.com/octocat', 'file:///github.com/octocat/hello']) assert.equal(hostedRepository(url), null, url)
})

test('one lookup serves everyone, for 14 days a picture and for 4 days its absence', async t => {
  const [ada, bob] = ['ada@mail.co', 'bob@mail.co'].map(email => author(email, null))
  const cache = join(scratch(t), 'nested', 'cache')
  const { clock, start, taken } = service({ [gravatar('ada@mail.co')]: () => picture('ada') }, cache)
  const first = start()
  assert.deepEqual(await Promise.all([first.read(ada), first.read(ada), first.read(bob)]), [{ image: shown('ada') }, { image: shown('ada') }, { image: null }])
  assert.equal(taken().length, 2)

  clock.now += 4 * DAY - 1
  const later = start()
  assert.deepEqual([await later.read(ada), await later.read(bob)], [{ image: shown('ada') }, { image: null }])
  assert.deepEqual(taken(), [], 'another run reads what the first one kept')
  clock.now += 1
  await later.read(ada)
  await later.read(bob)
  assert.deepEqual(taken(), [gravatar('bob@mail.co')])
  clock.now += 10 * DAY
  await later.read(ada)
  assert.deepEqual(taken(), [gravatar('ada@mail.co')])

  assert.ok(readdirSync(cache).every(name => /^[a-f0-9]{64}\.json$/u.test(name)), 'the files do not name anyone')
  for (const name of readdirSync(cache)) writeFileSync(join(cache, name), '{"image":"https://evil.test/","at":1e15}')
  assert.deepEqual(await start().read(ada), { image: shown('ada') }, 'a damaged file is looked up again')
})

test('a service that refuses is left alone until it says, and its refusal is not kept as an answer', async () => {
  const api = `https://api.github.com/repos/octocat/hello/commits/${SHA}`
  const face = 'https://avatars.githubusercontent.com/u/1?s=64'
  let refuses = false
  const { clock, warnings, start, taken } = service({
    [api]: () => refuses
      ? new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((clock.now + 60_000) / 1_000) } })
      : Response.json({ author: { avatar_url: 'https://avatars.githubusercontent.com/u/1' } }),
    [face]: () => picture('ada'),
  })
  const avatars = start()
  const ada = author('ada@mail.co', 'https://github.com/octocat/hello')
  const bob = author('bob@mail.co', 'https://github.com/octocat/hello')
  await avatars.read(ada)
  taken()
  clock.now += 14 * DAY
  refuses = true
  assert.deepEqual(await avatars.read(ada), { image: shown('ada') }, 'an old picture is better than none')
  assert.deepEqual(await avatars.read(bob), { image: null })
  assert.deepEqual(taken(), [api], 'the second author waits too')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /api\.github\.com/u)
  assert.doesNotMatch(warnings[0], /mail\.co/u)
  clock.now += 60_000
  refuses = false
  assert.deepEqual(await avatars.read(bob), { image: shown('ada') })
})

test('the route looks an author up by a commit the remote has', async t => {
  const root = join(scratch(t), 'repo')
  initRepo(root)
  const commit = (message: string, email = 'ada@mail.co') => {
    git(root, ['commit', '-q', '--allow-empty', `--author=Ada <${email}>`, '-m', message])
    return git(root, ['rev-parse', 'HEAD'])
  }
  const pushed = commit('pushed')
  git(root, ['update-ref', 'refs/remotes/origin/main', pushed])
  commit('someone else', 'canada@mail.co')
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  const local = commit('local')
  git(root, ['remote', 'add', 'backup', 'https://gitlab.com/octocat/hello.git'])
  git(root, ['remote', 'add', 'origin', 'https://github.com/octocat/hello.git'])
  const { web, taken } = service({ [gravatar('ada@mail.co')]: () => picture('ada') })
  const context = { fs: createFakeFs(), subprocess: createFakeSubprocess(), sessions: { get: () => ({ header: { cwd: root } }) } }
  const ask = async (handlers: ReturnType<typeof createHandlers>, sha: string) => {
    const { status, body } = await callJson(handlers.avatar, route('/api/vcs.avatar', { scopeId: 's', repo: root, sha }))
    return [status, status === 200 ? body : body.error.code]
  }
  const offers = async (handlers: ReturnType<typeof createHandlers>) => (
    await callJson(handlers.repositories, route('/api/vcs.repositories', { scopeId: 's' }))).body.avatars

  const online = createHandlers({ ...context, web })
  assert.equal(await offers(online), true)
  assert.deepEqual(await ask(online, local), [200, { image: shown('ada') }])
  assert.deepEqual(taken(), [`https://api.github.com/repos/octocat/hello/commits/${pushed}`, gravatar('ada@mail.co')])
  assert.deepEqual(await ask(online, 'HEAD'), [400, 'bad-request'])
  assert.deepEqual(await ask(online, 'f'.repeat(40)), [404, 'not-found'])

  const offline = createHandlers(context)
  assert.equal(await offers(offline), false)
  assert.deepEqual(await ask(offline, local), [400, 'bad-request'])
})

test('Jujutsu names the same commit and remote', { skip: !HAS_JJ && 'jj is not installed' }, async t => {
  const { home, repo, env, jj, field } = jujutsuFixture(t, 'clone')
  const backend = createBackends({ fs: createFakeFs(), subprocess: createFakeSubprocess({ env }) } as never).get('jujutsu')!
  const pushed = git(repo, ['rev-parse', 'refs/remotes/origin/main'], env)
  const email = git(repo, ['log', '-1', '--format=%ae', pushed], env)
  jj('describe', '-m', 'local')
  assert.equal(await backend.authorEmail!(repo, pushed, signal), email)
  assert.equal(await backend.authorEmail!(repo, field('commit_id'), signal), 'test@example.com')
  assert.deepEqual(await backend.authorOrigin!(repo, email.toUpperCase(), signal), { url: join(home, 'origin'), sha: pushed })
  assert.deepEqual(await backend.authorOrigin!(repo, 'nobody@mail.co', signal), { url: join(home, 'origin'), sha: null })
  jj('git', 'remote', 'remove', 'origin')
  assert.equal(await backend.authorOrigin!(repo, email, signal), null)
})

test('the panel asks once for each author, only after its reader turned pictures on', async context => {
  const repo = '/source'
  const image = shown('ada')
  const authors = ['Ada', 'Ada', 'Bob', 'Ada']
  const commits = authors.map((name, index) => ({
    sha: String(index + 1).repeat(40), changeId: 'klmn'[index].repeat(32), parents: index === 3 ? [] : [String(index + 2).repeat(40)],
    subject: `Change ${index}`, workingCopy: index === 0, refs: [], author: name, authorTime: START,
  }))
  const asked: (string | null)[] = []
  const open = (canPicture: boolean) => mountPanel(context, 'session-avatars', async (url: string) => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    if (pathname === '/api/vcs.repositories') return Response.json({ cwd: repo, avatars: canPicture, repositories: [{
      path: repo, name: 'source', vcs: 'jujutsu', capabilities: JUJUTSU_CAPABILITIES, worktrees: [{ path: repo, name: 'default', head: commits[0].sha }],
    }] })
    if (pathname === '/api/vcs.status') return Response.json({ capabilities: JUJUTSU_CAPABILITIES, defaultNode: '@', workingCopy: {
      node: '@', commitId: commits[0].sha, changeId: commits[0].changeId, refs: [], conflict: false, summary: { changed: 0, added: 0, deleted: 0 },
    } })
    if (pathname === '/api/vcs.log') return Response.json({ commits })
    if (pathname === '/api/vcs.commit') return Response.json({ commit: { ...commits.find(row => row.sha === searchParams.get('sha')), files: [] } })
    if (pathname !== '/api/vcs.avatar') return new Response(null, { status: 404 })
    asked.push(searchParams.get('sha'))
    return searchParams.get('sha') === commits[2].sha ? new Response(null, { status: 500 }) : Response.json({ image })
  })
  const { query, click } = await open(true)
  const option = () => query('[data-render-option="pictures"]')
  const faces = () => [...document.querySelectorAll('.vcs-timeline .vcs-avatar')].map(face => face.querySelector('img')?.getAttribute('src') ?? face.textContent)
  const before = faces()
  assert.ok(before.length > 1 && before.every(face => face === 'A' || face === 'B'), before.join())
  await click(query('.vcs-render-menu button'))
  assert.equal(option().getAttribute('aria-checked'), 'false')
  assert.match(option().textContent, /timeline\.picturesNotice/u, 'what turning it on sends is said before the choice')
  assert.deepEqual(asked, [])

  await click(option())
  assert.equal(option().getAttribute('aria-checked'), 'true')
  assert.equal(new Set(asked).size, 2)
  assert.equal(asked.length, 2, 'two authors, two lookups')
  assert.deepEqual(faces(), before.map(face => face === 'A' ? image : 'B'), 'an author without an answer keeps the initials')

  await click(option())
  assert.deepEqual(faces(), before)
  assert.equal(asked.length, 2)
})

test('a host without web access offers no pictures', async context => {
  const { query, click } = await mountPanel(context, 'session-no-web', async (url: string) => {
    const { pathname } = new URL(url, 'http://localhost')
    const head = SHA
    if (pathname === '/api/vcs.repositories') return Response.json({ cwd: '/source', avatars: false, repositories: [{
      path: '/source', name: 'source', vcs: 'jujutsu', capabilities: JUJUTSU_CAPABILITIES, worktrees: [{ path: '/source', name: 'default', head }],
    }] })
    if (pathname === '/api/vcs.log') return Response.json({ commits: [{ sha: head, changeId: 'k'.repeat(32), parents: [], subject: 'One', workingCopy: true, refs: [], author: 'Ada', authorTime: START }] })
    return new Response(null, { status: 404 })
  })
  await click(query('.vcs-render-menu button'))
  assert.ok(query('[data-render-option="cursor"]') !== null)
  assert.ok(query('[data-render-option="pictures"]') === null)
})
