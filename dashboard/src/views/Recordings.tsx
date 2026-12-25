import { useEffect, useRef, useState } from 'react'
import 'rrweb-player/dist/style.css'

import { IconPlay } from '../components/icons'
import { EmptyState, ErrorState, Panel, SkeletonRows } from '../components/Panel'
import { useAsync } from '../hooks/useAsync'
import { api } from '../lib/api'
import type { Recording, Site } from '../lib/types'
import styles from './Recordings.module.css'

type Props = {
  site: Site | undefined
  onSiteChanged: () => void
  onUnauthorized: () => void
}

/** Session recordings: the site's switch, the list, and the player. */
export function Recordings({ site, onSiteChanged, onUnauthorized }: Props) {
  const [playing, setPlaying] = useState<string>()
  const [error, setError] = useState<string>()

  const siteId = site?.id
  const recordings = useAsync((signal) => api.recordings(siteId ?? '', signal), [siteId], {
    enabled: Boolean(siteId),
    onUnauthorized,
  })

  // A recording belongs to one site; switching must not leave it on screen.
  useEffect(() => {
    setPlaying(undefined)
    setError(undefined)
  }, [siteId])

  if (!site) return <SkeletonRows rows={3} />

  const list = recordings.data?.recordings ?? []
  const current = list.find((r) => r.id === playing)

  async function remove(id: string) {
    if (!window.confirm('Delete this recording? This cannot be undone.')) return
    setError(undefined)
    try {
      await api.deleteRecording(id)
      if (playing === id) setPlaying(undefined)
      recordings.reload()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Something went wrong.')
    }
  }

  return (
    <div className={styles.stack}>
      <RecordingSettings
        key={site.id}
        site={site}
        retentionDays={recordings.data?.retention_days}
        onSaved={onSiteChanged}
      />

      {current && (
        <Panel
          title={current.path || '/'}
          action={
            <button type="button" className="button-ghost" onClick={() => setPlaying(undefined)}>
              Close
            </button>
          }
        >
          <Player key={current.id} id={current.id} onUnauthorized={onUnauthorized} />
        </Panel>
      )}

      <Panel
        title="Recordings"
        action={
          <button type="button" className="button-secondary" onClick={recordings.reload}>
            Refresh
          </button>
        }
      >
        {error && <p className={styles.failed}>{error}</p>}
        {recordings.error ? (
          <ErrorState message={recordings.error} onRetry={recordings.reload} />
        ) : recordings.loading ? (
          <SkeletonRows rows={4} />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<IconPlay />}
            title="No recordings yet"
            hint={
              site.recording_enabled
                ? 'Add <SessionRecorder config={DISI_PUBLIC} /> from "disi-analytics/recorder" to this site\'s layout. Recordings appear once a visitor is recorded.'
                : 'Recording is off for this site. Turn it on above to start.'
            }
          />
        ) : (
          list.map((r) => (
            <div key={r.id} className={`${styles.row} ${r.id === playing ? styles.active : ''}`}>
              <button
                type="button"
                className={styles.open}
                onClick={() => setPlaying(r.id)}
                aria-current={r.id === playing}
              >
                <span className={styles.path}>{r.path || '/'}</span>
                <span className={styles.meta}>
                  {[r.browser, r.os, r.device, r.country].filter(Boolean).join(' · ')}
                </span>
                <span className={styles.duration}>{duration(r)}</span>
                <span className={styles.meta}>{new Date(r.started_at).toLocaleString()}</span>
              </button>
              <button
                type="button"
                className="button-ghost"
                onClick={() => void remove(r.id)}
                aria-label={`Delete the recording of ${r.path || '/'}`}
              >
                Delete
              </button>
            </div>
          ))
        )}
      </Panel>
    </div>
  )
}

function RecordingSettings({
  site,
  retentionDays,
  onSaved,
}: {
  site: Site
  retentionDays: number | undefined
  onSaved: () => void
}) {
  const [enabled, setEnabled] = useState(site.recording_enabled)
  const [sample, setSample] = useState(String(site.recording_sample))
  const [ask, setAsk] = useState(site.recording_ask)
  const [showText, setShowText] = useState(site.recording_show_text)
  const [privatePages, setPrivatePages] = useState(site.recording_private_pages)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()

  const percent = Number(sample)
  const valid = Number.isInteger(percent) && percent >= 1 && percent <= 100
  const dirty =
    enabled !== site.recording_enabled ||
    percent !== site.recording_sample ||
    ask !== site.recording_ask ||
    showText !== site.recording_show_text ||
    privatePages !== site.recording_private_pages

  async function save() {
    setSaving(true)
    setError(undefined)
    try {
      await api.updateSite(site.id, {
        recording_enabled: enabled,
        recording_sample: percent,
        recording_ask: ask,
        recording_show_text: showText,
        recording_private_pages: privatePages,
      })
      onSaved()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Something went wrong.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Panel
      title="Session recording"
      action={
        <button
          type="button"
          className="button-primary"
          onClick={() => void save()}
          disabled={!dirty || !valid || saving}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      }
    >
      <div className={styles.settings}>
        <label className={styles.toggle}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Record sessions on {site.domain}
        </label>
        <label className={styles.sample}>
          Record
          <input
            className={`input ${styles.sampleInput}`}
            type="number"
            min={1}
            max={100}
            value={sample}
            onChange={(e) => setSample(e.target.value)}
          />
          % of {ask ? 'visitors who agree' : 'visitors'}
        </label>
      </div>
      <div className={styles.options}>
        <Option
          label="Ask visitors first"
          hint="A small banner asks, and nobody is recorded until they allow it."
          checked={ask}
          onChange={setAsk}
        />
        <Option
          label="Show real words"
          hint="Keeps the text on the page readable instead of *****. Images stay hidden."
          checked={showText}
          onChange={setShowText}
        />
        <Option
          label="Record private pages"
          hint="Includes inbox, messages, chats, contacts, settings, account and profile pages."
          checked={privatePages}
          onChange={setPrivatePages}
        />
      </div>
      {!ask && (
        <p className={styles.warning}>
          Visitors won&apos;t be asked. Many privacy laws require permission or clear notice, so say
          in your privacy policy that sessions are recorded
          {showText && privatePages
            ? ', and that this includes messages and contacts. The people in those messages have not agreed either.'
            : '.'}
        </p>
      )}
      {error && <p className={styles.failed}>{error}</p>}
      <p className={styles.hint}>
        Always hidden: passwords, card numbers, secret keys and anything being typed. Login and
        payment pages are never recorded.
        {retentionDays !== undefined && ` Recordings are deleted after ${retentionDays} days.`}
      </p>
    </Panel>
  )
}

function Option({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string
  hint: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className={styles.option}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        <span className={styles.optionHint}>{hint}</span>
      </span>
    </label>
  )
}

function Player({ id, onUnauthorized }: { id: string; onUnauthorized: () => void }) {
  const target = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  const events = useAsync((signal) => api.recordingEvents(id, signal), [id], { onUnauthorized })

  const data = events.data
  const tooShort = data !== undefined && data.length < 2

  useEffect(() => {
    const el = target.current
    if (!el || !data || tooShort) return

    let cancelled = false
    let player: { pause: () => void } | undefined

    // Loaded on demand: nobody should download a player to read a chart.
    void import('rrweb-player')
      .then(({ default: RrwebPlayer }) => {
        if (cancelled) return
        const width = Math.min(el.clientWidth, 1100)
        player = new RrwebPlayer({
          target: el,
          props: {
            events: data as never,
            width,
            height: Math.round(width * 0.56),
            autoPlay: true,
            skipInactive: true,
          },
        }) as unknown as { pause: () => void }
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })

    return () => {
      cancelled = true
      player?.pause()
      el.replaceChildren()
    }
  }, [data, tooShort])

  if (events.error) return <ErrorState message={events.error} onRetry={events.reload} />
  if (failed) return <ErrorState message="This recording can't be played." />
  if (tooShort) {
    return <EmptyState title="Nothing to play" hint="The visitor left before anything was recorded." />
  }
  return (
    <>
      {events.loading && <SkeletonRows rows={4} />}
      <div ref={target} className={styles.player} />
    </>
  )
}

function duration(r: Recording): string {
  const seconds = Math.round(r.duration_ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
