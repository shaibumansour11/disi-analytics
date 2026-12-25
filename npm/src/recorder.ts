import { bareUrl, createScrubber, isExcluded, SHOWN } from './scrub.js'
import type { RecordedEvent } from './scrub.js'

/** How often buffered events are sent. */
const FLUSH_MS = 5000

/** A recording ends here even if the visitor stays. */
const MAX_MS = 30 * 60 * 1000

/** Browsers refuse a beacon above 64KB. */
const MAX_BEACON = 60_000

/** The server refuses more than this in one part. */
const MAX_PART = 11 << 20

const STATE_KEY = 'disi_recording'

/**
 * Replaced by an empty box of the same size. Pictures are the visitor's data
 * as often as they are decoration, and frames belong to someone else.
 */
const HIDDEN =
  '[data-disi-hide], ' +
  ['img', 'picture', 'video', 'audio', 'canvas', 'iframe', 'object', 'embed']
    .map((tag) => `${tag}:not([data-disi-show]):not([data-disi-show] *)`)
    .join(', ')

/** One tab's recording, kept across page loads. */
type State = {
  id: string
  seq: number
  started: number
  /** Whether this session was picked by the sample rate. */
  picked: boolean
  /** Whether the server has the first part, without which nothing plays. */
  begun: boolean
}

export type RecorderOptions = {
  backendUrl: string
  siteKey: string
  /** Percentage of sessions to record. */
  sample: number
  /** Extra path prefixes that are never recorded. */
  exclude?: readonly string[]
  /** Keep the words on the page instead of masking them. */
  showText?: boolean
  /** Record inbox, contacts, and account pages too. */
  privatePages?: boolean
}

/** Where the visitor is writing. Never shown, whatever the site chose. */
const EDITED = 'textarea, [contenteditable]:not([contenteditable="false"])'

/** What the console says about this site. */
export type RecordingConfig = {
  enabled: boolean
  sample: number
  ask: boolean
  showText: boolean
  privatePages: boolean
}

function newState(picked: boolean): State {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return { id, seq: 0, started: Date.now(), picked, begun: false }
}

function loadState(sample: number): State {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STATE_KEY) ?? 'null') as State | null
    if (saved) {
      // The first part was lost, usually to a quick click away. Start over
      // rather than sending changes to a page the server never saw.
      return saved.picked && !saved.begun ? newState(true) : saved
    }
  } catch {
    // Storage blocked or corrupt: treat it as a new session.
  }
  return newState(Math.random() * 100 < sample)
}

/** Forgets this tab's recording. */
export function clearRecordingState(): void {
  try {
    sessionStorage.removeItem(STATE_KEY)
  } catch {
    // Nothing stored, then.
  }
}

/** Asks the server whether this site records. Any failure means no. */
export async function recordingConfig(
  backendUrl: string,
  siteKey: string,
): Promise<RecordingConfig> {
  try {
    const res = await fetch(
      `${base(backendUrl)}/api/record/config?site_key=${encodeURIComponent(siteKey)}`,
      { credentials: 'omit' },
    )
    if (res.ok) {
      const c = (await res.json()) as Record<string, unknown>
      // An older server sends none of the last three. Each then falls to its
      // private side: ask, mask, and stay off private pages.
      return {
        enabled: c.enabled === true,
        sample: Number(c.sample) || 0,
        ask: c.ask !== false,
        showText: c.show_text === true,
        privatePages: c.private_pages === true,
      }
    }
  } catch {
    // Offline or blocked.
  }
  return { enabled: false, sample: 0, ask: true, showText: false, privatePages: false }
}

/**
 * Records this tab until the returned function is called.
 *
 * Call it only once the visitor has agreed, or where the site has chosen not to
 * ask. It never throws: like the rest of
 * this package, it must not be able to break the page it runs on.
 */
export function startRecorder(options: RecorderOptions): () => void {
  const endpoint = `${base(options.backendUrl)}/api/record`
  let state = loadState(options.sample)

  let buffer: RecordedEvent[] = []
  let bufferUrl = ''
  let queue: Promise<void> = Promise.resolve()
  let stopRrweb: (() => void) | undefined
  let starting = false
  let done = false

  const save = () => {
    try {
      sessionStorage.setItem(STATE_KEY, JSON.stringify(state))
    } catch {
      // Without storage each page load is its own recording.
    }
  }
  save()

  const allowed = () => !isExcluded(location.pathname, options.exclude, options.privatePages)

  function pause() {
    const stop = stopRrweb
    stopRrweb = undefined
    try {
      stop?.()
    } catch {
      // Already torn down.
    }
  }

  function finish() {
    if (done) return
    done = true
    pause()
    buffer = []
    clearInterval(ticker)
    document.removeEventListener('visibilitychange', onHide)
    removeEventListener('pagehide', onLeave)
  }

  function takePart(): { seq: number; body: string } | undefined {
    if (buffer.length === 0) return undefined
    const seq = state.seq++
    const body = JSON.stringify({
      site_key: options.siteKey,
      id: state.id,
      seq,
      url: bufferUrl,
      events: buffer,
    })
    buffer = []
    save()
    return { seq, body }
  }

  async function send(seq: number, body: string): Promise<void> {
    if (done) return
    if (body.length > MAX_PART) return finish()

    let payload: Blob | string = body
    let url = endpoint
    if (typeof CompressionStream !== 'undefined') {
      const zipped = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))
      payload = await new Response(zipped).blob()
      url += '?gz=1'
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // No content type and no custom headers, so there is no preflight.
        const res = await fetch(url, { method: 'POST', body: payload, credentials: 'omit' })
        if (res.ok) {
          if (seq === 0) {
            state.begun = true
            save()
          }
          return
        }
        // 409: a duplicated tab copied this one's id. Every other refusal is
        // final too -- switched off, finished, full -- so stop.
        if (res.status === 409) clearRecordingState()
        return finish()
      } catch {
        // A network error. A missing part breaks everything after it, so try
        // once more and then give up.
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    }
    finish()
  }

  function flush() {
    const part = takePart()
    if (part) queue = queue.then(() => send(part.seq, part.body)).catch(finish)
  }

  function onLeave() {
    // A request started now would be cancelled with the page; a beacon is not.
    if (done || buffer.length === 0) return
    const part = takePart()
    if (!part) return
    if (part.body.length < MAX_BEACON && navigator.sendBeacon(endpoint, part.body)) return
    // Too big for a beacon. It still arrives if the tab was only hidden.
    queue = queue.then(() => send(part.seq, part.body)).catch(finish)
  }
  function onHide() {
    if (document.visibilityState === 'hidden') onLeave()
  }

  async function begin() {
    starting = true
    try {
      const { record } = await import('@rrweb/record')
      if (done || !allowed()) return

      const scrub = createScrubber({ showText: options.showText })
      stopRrweb = record({
        emit(event: unknown) {
          try {
            // Checked on every event, so moving to a private page inside a
            // single-page app stops the recording before anything on it is
            // kept.
            if (done || !allowed()) return
            const clean = scrub(event as RecordedEvent)
            if (!clean) return
            if (buffer.length === 0) bufferUrl = bareUrl(location.href)
            buffer.push(clean)
            // The full picture of the page goes at once: it is what a visitor
            // who leaves early would otherwise take with them.
            if (clean.type === 2) flush()
          } catch {
            finish()
          }
        },
        maskAllInputs: true,
        maskInputFn: (text: string) => (text ? '****' : ''),
        maskTextSelector: '*',
        maskTextFn: (text: string, element: Element | null) =>
          (options.showText || element?.closest('[data-disi-show]')) && !element?.closest(EDITED)
            ? SHOWN + text
            : text.replace(/\S/g, '*'),
        blockSelector: HIDDEN,
        slimDOMOptions: 'all',
        inlineImages: false,
        recordCanvas: false,
        collectFonts: false,
        recordCrossOriginIframes: false,
        sampling: { mousemove: 100, scroll: 200, input: 'last' },
      })
    } catch {
      finish()
    } finally {
      starting = false
    }
  }

  let lastFlush = Date.now()
  function tick() {
    if (Date.now() - state.started > MAX_MS) {
      flush()
      void queue.then(finish)
      return
    }
    if (!allowed()) pause()
    else if (!stopRrweb && !starting) void begin()

    if (Date.now() - lastFlush >= FLUSH_MS) {
      lastFlush = Date.now()
      flush()
    }
  }

  const ticker = setInterval(tick, 1000)
  if (!state.picked || Date.now() - state.started > MAX_MS) {
    finish()
    return finish
  }

  document.addEventListener('visibilitychange', onHide)
  addEventListener('pagehide', onLeave)
  tick()
  return finish
}

function base(url: string): string {
  return url.replace(/\/+$/, '')
}
