/**
 * Author pictures from the web.
 *
 * The service follows from where the repository is pushed: GitHub names the
 * account behind a pushed commit, GitLab the one behind an email, and any other
 * author can have a Gravatar. Answers are kept, so one author costs one lookup
 * however many commits, repositories, and panels show them. The email stays on
 * this side: the panel names a commit and gets an image.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { AvatarAnswer } from '../core/protocol.js'
import { errorCode, isRecord } from '../core/errors.js'
import type { AtelierWeb } from './host.js'

/** The remote a repository is mainly pushed to: `origin`, or else its first one. */
export function mainRemote(names: readonly string[]): string | undefined {
  return names.includes('origin') ? 'origin' : names[0]
}

/** Where a repository is pushed, and the newest pushed commit of one author. */
export interface AuthorOrigin {
  url: string
  sha: string | null
}

export interface AvatarAuthor {
  email: string
  /** Read only when the email alone does not name an account. */
  origin(signal: AbortSignal): Promise<AuthorOrigin | null>
}

const DAY_MS = 86_400_000
/** How long a picture is kept, and how long the answer that an author has none. */
const FOUND_MS = 14 * DAY_MS
const NONE_MS = 4 * DAY_MS
/** How long a service that refused or failed is left alone when it does not say. */
const PAUSE_MS = 5 * 60_000
const TIMEOUT_MS = 15_000
/** Pictures are drawn at 16 px, so this covers screens of any density. */
const PICTURE_PX = '64'
const PICTURE_MAX_BYTES = 256 * 1024

interface Entry {
  image: string | null
  at: number
}

/** The service cannot answer now, which says nothing about the author. */
class Unavailable extends Error {}

/** The repository on a service that knows its authors, or null for any other remote. */
export function hostedRepository(url: string): { service: 'github' | 'gitlab', path: string } | null {
  const match = /^(?:https?:\/\/|ssh:\/\/|)(?:[^@/\s]+@)?(github|gitlab)\.com(?::\d+)?[:/]([\w.-]+(?:\/[\w.-]+?)+?)(?:\.git)?\/?$/iu.exec(url)
  return match === null ? null : { service: match[1].toLowerCase() as 'github' | 'gitlab', path: match[2] }
}

/** GitHub's private addresses name the account themselves. */
function githubPicture(email: string): string | null {
  const match = /^(?:(\d+)\+)?([a-z\d-]+(?:\[bot\])?)@users\.noreply\.github\.com$/iu.exec(email)
  if (match === null) return null
  return match[1] === undefined
    ? `https://github.com/${encodeURIComponent(match[2])}.png?size=${PICTURE_PX}`
    : `https://avatars.githubusercontent.com/u/${match[1]}?s=${PICTURE_PX}`
}

/** The address of a picture a service named, if it is on the host that serves its uploads. */
function servedBy(host: string, raw: unknown, sizeKey: string): string | null {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.host !== host) return null
  url.searchParams.set(sizeKey, PICTURE_PX)
  return url.href
}

function isEntry(value: unknown): value is Entry {
  return isRecord(value) && typeof value.at === 'number'
    && (value.image === null || (typeof value.image === 'string' && value.image.startsWith('data:image/')))
}

export interface AvatarOptions {
  /** Engine lifetime. A lookup outlives the request that started it, since others share it. */
  signal?: AbortSignal | undefined
  now?: () => number
  warn?: (message: string) => void
}

export function createAvatars(web: AtelierWeb, { signal: lifetime, now = Date.now, warn = () => {} }: AvatarOptions = {}) {
  const entries = new Map<string, Entry>()
  const flights = new Map<string, Promise<AvatarAnswer>>()
  const paused = new Map<string, number>()
  let pruned = false

  const fresh = ({ image, at }: Entry) => now() - at < (image === null ? NONE_MS : FOUND_MS)

  function pause(host: string, reason: string, until = now() + PAUSE_MS): void {
    paused.set(host, until)
    warn(`Author pictures: ${host} ${reason}, so it is not asked again before ${new Date(until).toISOString()}.`)
  }

  /** One answer of a service, or null where it has none. */
  async function get(url: string, accept: string): Promise<Response | null> {
    const { host } = new URL(url)
    if ((paused.get(host) ?? 0) > now()) throw new Unavailable(`${host} is paused.`)
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const response = await web.fetch(url, {
      headers: { accept, 'user-agent': 'repo-atelier' },
      signal: lifetime === undefined ? timeout : AbortSignal.any([lifetime, timeout]),
    }).catch((error: unknown) => {
      if (lifetime?.aborted !== true) pause(host, 'could not be reached')
      throw new Unavailable(`${host} could not be reached.`, { cause: error })
    })
    const { status, headers } = response
    const reset = Number(headers.get('x-ratelimit-reset') ?? headers.get('ratelimit-reset')) * 1_000
    const spent = (headers.get('x-ratelimit-remaining') ?? headers.get('ratelimit-remaining')) === '0'
    const refused = status === 403 || status === 429 || status >= 500
    if (spent && reset > now()) pause(host, 'has no lookups left for now', reset)
    else if (refused) pause(host, `answered ${status}`)
    if (response.ok) return response
    await response.body?.cancel()
    if (refused) throw new Unavailable(`${host} answered ${status}.`)
    return null
  }

  async function readJson(url: string): Promise<Record<string, unknown>> {
    const body: unknown = await (await get(url, 'application/json'))?.json()
    return isRecord(body) ? body : {}
  }

  /** One picture as a data URL, which the panel shows without reaching the web itself. */
  async function download(url: string): Promise<string | null> {
    const response = await get(url, 'image/*')
    if (response === null) return null
    const type = /^image\/(?:png|jpeg|gif|webp)(?=;|$)/u.exec(response.headers.get('content-type') ?? '')?.[0]
    const bytes = Buffer.from(await response.arrayBuffer())
    return type === undefined || bytes.length === 0 || bytes.length > PICTURE_MAX_BYTES ? null : `data:${type};base64,${bytes.toString('base64')}`
  }

  /** The picture of the account that the repository's own service knows the author by. */
  async function accountPicture(email: string, origin: AuthorOrigin | null): Promise<string | null> {
    const hosted = origin === null ? null : hostedRepository(origin.url)
    if (hosted?.service === 'github') {
      if (origin?.sha == null) return null
      const { author } = await readJson(`https://api.github.com/repos/${hosted.path}/commits/${origin.sha}`)
      return servedBy('avatars.githubusercontent.com', isRecord(author) ? author.avatar_url : null, 's')
    }
    if (hosted?.service === 'gitlab') {
      const query = new URLSearchParams({ email, size: PICTURE_PX })
      // For an account without an upload, GitLab points at Gravatar's stand-in, which is no picture.
      return servedBy('gitlab.com', (await readJson(`https://gitlab.com/api/v4/avatar?${query}`)).avatar_url, 'width')
    }
    return null
  }

  async function look(email: string, author: AvatarAuthor): Promise<string | null> {
    const direct = githubPicture(email)
    if (direct !== null) return download(direct)
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    // A history too long to search in time leaves the author to Gravatar.
    const origin = await author.origin(lifetime === undefined ? timeout : AbortSignal.any([lifetime, timeout])).catch(error => {
      if (timeout.aborted) return null
      throw error
    })
    const account = await accountPicture(email, origin)
    const picture = account === null ? null : await download(account)
    if (picture !== null) return picture
    const hash = createHash('sha256').update(email).digest('hex')
    return download(`https://gravatar.com/avatar/${hash}?s=${PICTURE_PX}&d=404`)
  }

  const file = (directory: string, key: string) => join(directory, `${key}.json`)

  async function restore(key: string): Promise<Entry | null> {
    if (web.cacheDirectory === undefined) return null
    try {
      const entry: unknown = JSON.parse(await readFile(file(web.cacheDirectory, key), 'utf8'))
      return isEntry(entry) ? entry : null
    } catch {
      // A missing or damaged file is looked up again and written anew.
      return null
    }
  }

  async function keep(key: string, entry: Entry): Promise<void> {
    entries.set(key, entry)
    const directory = web.cacheDirectory
    if (directory === undefined) return
    let draft: string | undefined
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const target = file(directory, key)
      draft = `${target}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(draft, JSON.stringify(entry), { mode: 0o600 })
      await rename(draft, target)
      draft = undefined
      if (pruned) return
      pruned = true
      await Promise.all((await readdir(directory)).map(async name => {
        const path = join(directory, name)
        const info = await stat(path).catch(error => {
          if (errorCode(error) === 'ENOENT') return undefined
          throw error
        })
        if (info !== undefined && now() - info.mtimeMs > FOUND_MS) await rm(path, { force: true })
      }))
    } catch (error) {
      if (draft !== undefined) await rm(draft, { force: true }).catch(() => {})
      warn(`The author picture cache could not be written: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function answer(key: string, email: string, author: AvatarAuthor): Promise<AvatarAnswer> {
    const kept = entries.get(key) ?? await restore(key)
    if (kept !== null && fresh(kept)) {
      entries.set(key, kept)
      return { image: kept.image }
    }
    try {
      const image = await look(email, author)
      await keep(key, { image, at: now() })
      return { image }
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error
      // Nothing new is kept, so the next panel asks again; an old picture is still the author's.
      return { image: kept?.image ?? null }
    }
  }

  return {
    /** The author's picture, or none while a service cannot give it. */
    async read(author: AvatarAuthor): Promise<AvatarAnswer> {
      const email = author.email.trim().toLowerCase()
      // Addresses that no service can know, such as those of a machine, are not sent anywhere.
      if (!/^[^@\s"\\]+@[^@\s"\\]+\.[^@\s"\\]+$/u.test(email) || /\.(?:local|localdomain|internal|invalid|example|test)$/u.test(email)) return { image: null }
      const key = createHash('sha256').update(email).digest('hex')
      const running = flights.get(key) ?? answer(key, email, author).finally(() => { flights.delete(key) })
      flights.set(key, running)
      return running
    },
  }
}
