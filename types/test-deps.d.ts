declare module 'jsdom' {
  export interface JSDOMOptions {
    url?: string
    pretendToBeVisual?: boolean
    contentType?: string
  }

  export class JSDOM {
    readonly window: Window & typeof globalThis & {
      close(): void
      document: Document
      sessionStorage: Storage
      localStorage: Storage
      HTMLElement: typeof HTMLElement
      Element: typeof Element
      Node: typeof Node
      Event: typeof Event
      CustomEvent: typeof CustomEvent
      MouseEvent: typeof MouseEvent
      PointerEvent: typeof PointerEvent
      KeyboardEvent: typeof KeyboardEvent
      FocusEvent: typeof FocusEvent
      MessageEvent: typeof MessageEvent
      EventTarget: typeof EventTarget
      MutationObserver: typeof MutationObserver
      getComputedStyle: typeof getComputedStyle
      requestAnimationFrame: typeof requestAnimationFrame
      cancelAnimationFrame: typeof cancelAnimationFrame
    }

    constructor(html?: string, options?: JSDOMOptions)
    serialize(): string
  }
}

declare module 'react-dom/client' {
  export interface Root {
    render(children: import('react').ReactNode): void
    unmount(): void
  }

  export function createRoot(container: Element | Document | DocumentFragment): Root
}

declare var __TEST_EDITOR__: ((options: any) => any) | undefined
