/** Minimal WHATWG WinterCG runtime types allowed in `./core` (zero DOM and zero Node globals). */
interface AbortSignal {
  readonly aborted: boolean
  readonly reason: any
  throwIfAborted(): void
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

declare var AbortSignal: {
  prototype: AbortSignal
  abort(reason?: any): AbortSignal
  any(signals: Iterable<AbortSignal>): AbortSignal
  timeout(milliseconds: number): AbortSignal
}

interface AbortController {
  readonly signal: AbortSignal
  abort(reason?: any): void
}

declare var AbortController: {
  prototype: AbortController
  new (): AbortController
}

interface DOMException extends Error {
  readonly name: string
}

declare var DOMException: {
  prototype: DOMException
  new (message?: string, name?: string): DOMException
}

interface TextDecoder {
  decode(input?: Uint8Array): string
}

declare var TextDecoder: {
  prototype: TextDecoder
  new (label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }): TextDecoder
}

interface Response {
  readonly status: number
  readonly ok: boolean
}

declare var Response: {
  prototype: Response
  new (body?: string | null, init?: { status?: number; headers?: Record<string, string> }): Response
  json(data: unknown, init?: { status?: number; headers?: Record<string, string> }): Response
}
