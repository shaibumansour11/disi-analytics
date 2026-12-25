import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'

import { clearRecordingState, recordingConfig, startRecorder } from './recorder.js'
import type { RecordingConfig } from './recorder.js'

const CONSENT_KEY = 'disi_recording_consent'
const CONSENT_EVENT = 'disi:recording-consent'

type Choice = 'yes' | 'no'

export type SessionRecorderProps = {
  /**
   * `DISI_PUBLIC` from `config/disi.ts`.
   *
   * This runs in the browser, so everything passed here is sent there. The
   * `never` fields make passing `DISI_CONFIG`, which holds secrets, a type
   * error instead of a leak.
   */
  config: {
    backendUrl: string
    siteKey: string
    apiKey?: never
    jwtSecret?: never
    passwordHash?: never
  }

  /**
   * Whether the visitor agreed to being recorded, if your site already asks.
   * Leave it out and a small banner asks instead, unless "Ask visitors first"
   * is switched off for the site in the console.
   */
  consent?: boolean

  /** Paths that are never recorded, e.g. `['/admin']`. Adds to the built-in list. */
  exclude?: readonly string[]

  /** Replaces the banner's sentence. */
  message?: string

  /** Your privacy policy, linked from the banner. */
  privacyUrl?: string
}

/**
 * Records sessions, with the visitor's permission.
 *
 *     import { SessionRecorder } from 'disi-analytics/recorder'
 *
 *     <SessionRecorder config={DISI_PUBLIC} />
 *
 * Nothing happens unless recording is switched on for the site in the console,
 * and the recording code itself is only downloaded once recording may start.
 */
export function SessionRecorder({
  config,
  consent,
  exclude,
  message,
  privacyUrl,
}: SessionRecorderProps) {
  const { backendUrl, siteKey } = config
  const [site, setSite] = useState<RecordingConfig>()
  const [stored, setStored] = useState<Choice>()
  // Whether the stored answer has been read: until then, "no answer" and "said
  // no" look the same.
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!backendUrl || !siteKey) return
    let current = true
    void recordingConfig(backendUrl, siteKey).then((c) => {
      if (current && c.enabled) setSite(c)
    })
    return () => {
      current = false
    }
  }, [backendUrl, siteKey])

  useEffect(() => {
    const read = () => {
      setStored(readChoice())
      setLoaded(true)
    }
    read()
    window.addEventListener(CONSENT_EVENT, read)
    return () => window.removeEventListener(CONSENT_EVENT, read)
  }, [])

  // A visitor who said no stays unrecorded even if the site stops asking.
  const agreed = consent ?? (stored === 'yes' || (site?.ask === false && stored === undefined))
  const excluded = (exclude ?? []).join('\n')

  useEffect(() => {
    if (!site || !loaded || !agreed) return
    const stop = startRecorder({
      backendUrl,
      siteKey,
      sample: site.sample,
      showText: site.showText,
      privatePages: site.privatePages,
      exclude: excluded ? excluded.split('\n') : [],
    })
    return stop
  }, [site, loaded, agreed, backendUrl, siteKey, excluded])

  if (!site?.ask || !loaded || consent !== undefined || stored) return null

  return (
    <div role="region" aria-label="Session recording" data-disi-hide="" style={banner}>
      <span style={{ flex: '1 1 260px' }}>
        {message ??
          // The question has to describe what will really be kept.
          (site.showText
            ? 'May we record how you use this site, including the text on your screen, to help us improve it? What you type is hidden.'
            : 'May we record how you use this site to help us improve it? Text, typing and images are hidden.')}
        {privacyUrl && (
          <>
            {' '}
            <a href={privacyUrl} style={{ color: 'inherit' }}>
              Privacy policy
            </a>
          </>
        )}
      </span>
      {/* The same size and weight: refusing must be as easy as agreeing. */}
      <button type="button" style={button} onClick={() => setRecordingConsent(false)}>
        No thanks
      </button>
      <button type="button" style={button} onClick={() => setRecordingConsent(true)}>
        Allow
      </button>
    </div>
  )
}

/**
 * Changes the visitor's answer, for a "stop recording me" control.
 *
 * Withdrawing takes effect at once: the recorder stops and discards what it
 * has not sent.
 */
export function setRecordingConsent(allowed: boolean): void {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(CONSENT_KEY, allowed ? 'yes' : 'no')
  } catch {
    // Storage is blocked, so the answer cannot be kept and is not assumed.
  }
  if (!allowed) clearRecordingState()
  window.dispatchEvent(new Event(CONSENT_EVENT))
}

function readChoice(): Choice | undefined {
  try {
    const value = localStorage.getItem(CONSENT_KEY)
    if (value === 'yes' || value === 'no') return value
    return undefined
  } catch {
    // Nowhere to keep an answer: do not ask on every page, and do not record.
    return 'no'
  }
}

const banner: CSSProperties = {
  position: 'fixed',
  left: 16,
  right: 16,
  bottom: 16,
  zIndex: 2147483000,
  maxWidth: 640,
  margin: '0 auto',
  padding: 16,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 12,
  font: '14px/1.5 system-ui, sans-serif',
  color: '#0a0a0a',
  background: '#fff',
  border: '1px solid #e4e4e7',
  borderRadius: 8,
  boxShadow: '0 4px 24px rgba(0,0,0,.12)',
}

const button: CSSProperties = {
  padding: '8px 14px',
  font: 'inherit',
  fontWeight: 500,
  color: '#0a0a0a',
  background: '#f4f4f5',
  border: '1px solid #d4d4d8',
  borderRadius: 6,
  cursor: 'pointer',
}
