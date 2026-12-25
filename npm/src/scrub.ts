/**
 * What may leave the visitor's browser in a recording.
 *
 * rrweb masks text and typed values as it reads them. That is not enough: a
 * name also lives in `alt`, `title`, `aria-label` and `data-*`, and a token in
 * a link's `href`. So this passes only attributes known to affect layout and
 * drops the rest, and it masks any text that was not explicitly marked as
 * shown. Something new or unexpected is therefore hidden, not leaked.
 */

/**
 * Prefixes text the site chose to show with `data-disi-show`.
 *
 * rrweb has paths that skip its own masking (text directly inside a shadow
 * root, for one). Marking what is allowed, rather than trusting that
 * everything else was masked, closes them.
 */
export const SHOWN = '\u2063shown\u2063'

export function mask(text: string): string {
  return text.replace(/\S/g, '*')
}

const ALLOWED = new Set(
  (
    'class id style type role dir lang width height rows cols colspan rowspan span size wrap ' +
    'media disabled checked selected hidden open multiple readonly required start reversed ' +
    'align valign border cellpadding cellspacing contenteditable inert popover ' +
    // Set by rrweb itself.
    '_csstext rr_width rr_height rr_scrollleft rr_scrolltop rr_mediastate rr_open_mode ' +
    // State that component libraries style by.
    'data-state data-side data-align data-orientation data-disabled data-theme data-mode ' +
    'data-active data-selected data-open data-closed data-variant data-size data-slot ' +
    'aria-hidden aria-expanded aria-selected aria-checked aria-pressed aria-disabled aria-current ' +
    'aria-orientation aria-busy aria-invalid ' +
    // SVG geometry and paint.
    'xmlns viewbox preserveaspectratio d x y x1 x2 y1 y2 dx dy cx cy r rx ry fx fy points ' +
    'transform fill fill-rule fill-opacity stroke stroke-width stroke-linecap stroke-linejoin ' +
    'stroke-dasharray stroke-dashoffset stroke-opacity stroke-miterlimit opacity clip-path ' +
    'clip-rule clippathunits mask maskunits offset stop-color stop-opacity gradientunits ' +
    'gradienttransform spreadmethod patternunits patterntransform text-anchor ' +
    'dominant-baseline font-size font-weight font-family letter-spacing vector-effect'
  ).split(' '),
)

/** Content, but its length shapes the page. Kept as asterisks. */
const MASKED = new Set(['value', 'placeholder', 'label'])

/**
 * Removes what must never be kept even where words are shown: card numbers,
 * and strings that look like keys or tokens.
 */
export function redact(text: string): string {
  return text
    .replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, mask)
    .replace(/\S{20,}/g, (word) =>
      // Long, and mixing letters with digits: a key, not a word or an address.
      /[a-z]/i.test(word) && /\d/.test(word) && !/[@/]/.test(word) ? mask(word) : word,
    )
}

export type ScrubOptions = {
  /** Keep labels and placeholders readable. */
  showText?: boolean
}

type Attributes = Record<string, unknown>
type Node = {
  type: number
  id: number
  tagName?: string
  attributes?: Attributes
  textContent?: string
  childNodes?: Node[]
}
type Data = Record<string, any>
export type RecordedEvent = { type: number; data?: Data; timestamp: number }

/** Inline CSS can carry a private image URL or a quoted string. */
function scrubStyle(css: string): string {
  return css
    .replace(/url\((?:\s*"[^"]*"\s*|\s*'[^']*'\s*|[^)]*)\)/gi, 'none')
    .replace(/"[^"]*"|'[^']*'/g, "''")
}

/** Layout never depends on a phone number or an email being in a name. */
function scrubName(name: string, value: string): string {
  return value
    .split(/\s+/)
    .filter((token) => !/\d{7,}/.test(token) && !(name === 'id' && token.includes('@')))
    .join(' ')
}

function scrubAttribute(
  tag: string | undefined,
  name: string,
  value: unknown,
  showText: boolean,
): unknown {
  const key = name.toLowerCase()

  // An image only gets this far if the site marked it as shown; every other
  // one is replaced by an empty box before it is read.
  if (tag === 'img' && (key === 'src' || key === 'srcset')) return value
  // rrweb inlines stylesheets it can read; the rest are fetched on playback.
  if (tag === 'link' && (key === 'rel' || key === 'href')) return value

  // Not `value`: that is what the visitor entered.
  if (showText && key !== 'value' && MASKED.has(key)) {
    return typeof value === 'string' ? redact(value) : undefined
  }
  if (MASKED.has(key)) return typeof value === 'string' ? mask(value).slice(0, 60) : undefined
  if (!ALLOWED.has(key)) return undefined

  if (typeof value === 'string') {
    if (key === 'style') return scrubStyle(value)
    if (key === 'class' || key === 'id') return scrubName(key, value)
    return value
  }
  if (key === 'style' && value && typeof value === 'object') {
    // rrweb sends a style change as { property: value | [value, priority] }.
    const out: Attributes = {}
    for (const [prop, v] of Object.entries(value)) {
      if (typeof v === 'string') out[prop] = scrubStyle(v)
      else if (Array.isArray(v)) out[prop] = [scrubStyle(String(v[0])), v[1]]
      else if (v === false) out[prop] = v
    }
    return out
  }
  // null removes an attribute; numbers and booleans are rrweb's own.
  return value === null || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : undefined
}

function scrubAttributes(
  tag: string | undefined,
  attributes: Attributes,
  showText: boolean,
): Attributes {
  // A <link> that is not a stylesheet draws nothing and may name anything.
  if (tag === 'link' && attributes.rel !== 'stylesheet' && !('_cssText' in attributes)) return {}

  const out: Attributes = {}
  for (const [name, value] of Object.entries(attributes)) {
    const clean = scrubAttribute(tag, name, value, showText)
    if (clean !== undefined) out[name] = clean
  }
  return out
}

function scrubText(text: unknown): string {
  if (typeof text !== 'string') return ''
  return text.startsWith(SHOWN) ? redact(text.slice(SHOWN.length)) : mask(text)
}

/** The address without its query string or fragment, where tokens live. */
export function bareUrl(href: string): string {
  return href.replace(/[?#].*$/s, '')
}

/**
 * Returns a function that cleans an event, or returns undefined for one that
 * must not be sent. One per recording: it remembers which nodes are <style>.
 */
export function createScrubber({ showText = false }: ScrubOptions = {}): (
  event: RecordedEvent,
) => RecordedEvent | undefined {
  const styles = new Set<number>()

  function scrubNode(node: Node, parentIsStyle: boolean): Node {
    const clean: Node = { ...node }

    if (node.attributes) clean.attributes = scrubAttributes(node.tagName, node.attributes, showText)
    if (node.tagName === 'style') styles.add(node.id)

    if (node.textContent !== undefined) {
      // Type 3 is text. Comments and CDATA are never drawn.
      if (node.type !== 3) clean.textContent = ''
      else if (!parentIsStyle) clean.textContent = scrubText(node.textContent)
    }
    if (node.childNodes) {
      clean.childNodes = node.childNodes.map((c) => scrubNode(c, node.tagName === 'style'))
    }
    return clean
  }

  function scrubIncremental(data: Data): Data | undefined {
    switch (data.source) {
      case 0: // DOM changes
        return {
          ...data,
          adds: (data.adds ?? []).map((a: Data) => ({
            ...a,
            node: scrubNode(a.node, styles.has(a.parentId)),
          })),
          texts: (data.texts ?? []).map((t: Data) => ({
            ...t,
            value: styles.has(t.id) || t.value === null ? t.value : scrubText(t.value),
          })),
          attributes: (data.attributes ?? []).map((a: Data) => ({
            ...a,
            // The element's tag is not known here, so a changed image source
            // is dropped along with everything else.
            attributes: scrubAttributes(undefined, a.attributes, showText),
          })),
        }
      case 5: // typing
        return { ...data, text: data.text ? '****' : '' }
      case 13: // a style property set from script
        return data.set?.value
          ? { ...data, set: { ...data.set, value: scrubStyle(String(data.set.value)) } }
          : data
      case 1: // mouse
      case 2: // clicks
      case 3: // scroll
      case 4: // resize
      case 6: // touch
      case 7: // media
      case 8: // stylesheet rules
      case 12: // drag
      case 14: // selection, as positions
      case 15: // adopted stylesheets
        return data
      default:
        // Canvas, fonts, console output, and whatever is added next.
        return undefined
    }
  }

  return (event) => {
    const data = event.data ?? {}
    switch (event.type) {
      case 0:
      case 1:
        return { ...event, data: {} }
      case 2:
        styles.clear()
        return { ...event, data: { ...data, node: scrubNode(data.node, false) } }
      case 3: {
        const clean = scrubIncremental(data)
        return clean && { ...event, data: clean }
      }
      case 4:
        return { ...event, data: { ...data, href: bareUrl(String(data.href ?? '')) } }
      default:
        return undefined
    }
  }
}

/**
 * Pages that are never recorded, whatever the site configures: they are where
 * passwords, codes, and card details are entered.
 */
const SECRET_SEGMENT =
  /^(log-?in|sign-?in|sign-?up|register|auth|password|(forgot|reset|change)-?password|verify|verification|otp|2fa|mfa|payments?|pay|checkout|billing|invoices?|cards?|wallet)$/i

/** Pages that hold other people's details. Recorded only if the site opts in. */
const PRIVATE_SEGMENT =
  /^(inbox|messages?|conversations?|chats?|contacts|settings|account|profile)$/i

/**
 * Whether a page must not be recorded.
 *
 * `extra` adds path prefixes: "/admin" covers "/admin" and "/admin/users".
 */
export function isExcluded(
  pathname: string,
  extra: readonly string[] = [],
  privatePages = false,
): boolean {
  const segments = pathname.split('/')
  if (segments.some((segment) => SECRET_SEGMENT.test(segment))) return true
  if (!privatePages && segments.some((segment) => PRIVATE_SEGMENT.test(segment))) return true
  return extra.some((prefix) => {
    const base = prefix.replace(/\/+$/, '')
    return base === '' || pathname === base || pathname.startsWith(base + '/')
  })
}
