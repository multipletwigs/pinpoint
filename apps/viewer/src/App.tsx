import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { describe, numberedCalls, renderAsk, renderCall, size, tracesFromText, type TraceFile, type TraceHeader, type TraceRecord } from 'usepinpoint/browser'
import { Tree } from './Tree.tsx'

/** The traces on show: those of the file `pinpoint view` serves, or of a file opened in the page. */
interface Source {
  /** The file's name, for the top of the page. */
  name: string
  /** The `--file` the commands in a copied message need; empty when `pinpoint` reads this file by default. */
  flag: string
  /** The worktree the file is in, where the commands in a copied message are to be run. */
  dir?: string
  /** Served by `pinpoint view`, so more traces arrive as they are written. */
  live: boolean
  /** Changes when the file is cleared or replaced: trace numbers from before no longer hold. */
  gen: number
  bytes: number
  headers: TraceHeader[]
}

/** What `GET /api/traces` answers. */
interface Listing {
  file: string
  flag: string
  dir: string
  gen: number
  from: number
  count: number
  bytes: number
  traces: TraceHeader[]
  worktrees: Worktree[]
  apps: AppState[]
}

/** An app that writes to this trace file, and whether its traces are being written. */
interface AppState {
  name: string
  paused: boolean
}

/** A checkout whose traces `pinpoint view` serves, at `/<slug>/`. */
interface Worktree {
  slug: string
  dir: string
  branch?: string
}

/** The worktree named by the first part of the address; empty when the page is not served by `pinpoint view`. */
const SLUG = decodeURIComponent(location.pathname.split('/')[1] ?? '')
const API = `/api/${encodeURIComponent(SLUG)}`

/** How many traces the list draws at first, and how many more each "Show older" adds. */
const PAGE = 300
const POLL_MS = 1000

const clock = (wall: string) => new Date(wall).toTimeString().slice(0, 8)


/** Puts text on the clipboard; false when the browser refuses. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Not a secure page, or no permission: the older way, through a selected text box.
    const box = document.createElement('textarea')
    box.value = text
    box.style.position = 'fixed'
    box.style.opacity = '0'
    document.body.append(box)
    box.select()
    const done = document.execCommand('copy')
    box.remove()
    return done
  }
}

/**
 * The question box under a trace. Enter, the button, or the copy shortcut with nothing selected
 * puts a message for a coding agent on the clipboard: the question, what was recorded for the
 * picked call (or the trace), and the commands that read the rest.
 */
function Ask({ record, trace, calls, flag, dir, onWholeTrace }: { record: TraceRecord; trace: number; calls: number[]; flag: string; dir?: string; onWholeTrace: () => void }) {
  const [question, setQuestion] = useState('')
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  const [preview, setPreview] = useState(false)
  const node = calls.length === 1 ? numberedCalls(record)[calls[0]! - 1] : undefined
  const message = useMemo(() => renderAsk(record, { trace, calls, question, file: flag || undefined, dir }), [record, trace, calls, question, flag, dir])
  const flash = (state: 'yes' | 'failed') => {
    setCopied(state)
    setTimeout(() => setCopied(null), 2500)
  }
  const copy = async () => flash((await copyText(message)) ? 'yes' : 'failed')

  // The copy shortcut with no text selected copies the message, so a picked call is one keystroke from an agent.
  useEffect(() => {
    const onCopy = (e: ClipboardEvent) => {
      if (!e.clipboardData || getSelection()?.toString()) return
      const field = document.activeElement
      if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.selectionStart !== field.selectionEnd) return
      e.clipboardData.setData('text/plain', message)
      e.preventDefault()
      flash('yes')
    }
    document.addEventListener('copy', onCopy)
    return () => document.removeEventListener('copy', onCopy)
  }, [message])

  return (
    <form
      className="ask"
      onSubmit={(e) => {
        e.preventDefault()
        void copy()
      }}>
      <div className="askline">
        <span className="subject">
          {calls.length ? (
            <>
              {node ? (
                <>
                  call #{calls[0]} <b>{node.fn.name}</b>
                </>
              ) : (
                <b>{calls.length} calls</b>
              )}
              <button type="button" className="clear" onClick={onWholeTrace} aria-label="Ask about the whole trace" title="Ask about the whole trace">
                ×
              </button>
            </>
          ) : (
            <>trace {trace}</>
          )}
        </span>
        <input
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={calls.length > 1 ? 'Ask your agent about these calls' : calls.length ? 'Ask your agent about this call; Cmd-click or Shift-click adds more' : 'Ask your agent about this trace, or click a call to ask about it'}
          aria-label="Question for your agent"
        />
        <button type="submit" className="primary">
          {copied === 'yes' ? 'Copied' : 'Copy for agent'}
        </button>
      </div>
      <div className="askhint">
        {copied === 'yes' ? (
          <span className="ok">Copied. Paste it into your agent.</span>
        ) : copied === 'failed' ? (
          <span className="err">The browser did not allow copying. Show the message and copy it by hand.</span>
        ) : (
          <span>Enter copies the question with what was recorded and the commands to read more.</span>
        )}
        <button type="button" className="link" onClick={() => setPreview(!preview)} aria-expanded={preview}>
          {preview ? 'Hide the message' : 'Show the message'}
        </button>
      </div>
      {preview && <pre className="message">{message}</pre>}
    </form>
  )
}

/** Whether the panel of picked calls is open: remembered, so picking a row does not keep opening it over the tree. */
const DETAIL_KEY = 'pinpoint.detail'

/**
 * The picked calls in full: arguments, result, and the bodies of the requests they made. Closed,
 * it is one line naming them; it opens when asked and stays as it was left.
 */
function Detail({ record, calls }: { record: TraceRecord; calls: number[] }) {
  const [open, setOpen] = useState(() => localStorage.getItem(DETAIL_KEY) === 'open')
  // Several calls share the panel, so each shows less; one call is shown whole.
  const text = useMemo(() => (open ? calls.map((call) => renderCall(record, call, { max: calls.length > 3 ? 1500 : 20000 })).join('\n\n') : ''), [open, record, calls])
  const names = useMemo(() => {
    const all = numberedCalls(record)
    return calls.slice(0, 4).map((call) => `#${call} ${all[call - 1]?.fn.name ?? ''}`)
  }, [record, calls])
  const toggle = () => {
    localStorage.setItem(DETAIL_KEY, open ? 'closed' : 'open')
    setOpen(!open)
  }
  return (
    <div className={open ? 'detail open' : 'detail'}>
      <button className="detailhead" onClick={toggle} aria-expanded={open}>
        <span className="toggle">{open ? '▾' : '▸'}</span>
        <span className="picks">
          {names.join(', ')}
          {calls.length > names.length && ` and ${calls.length - names.length} more`}
        </span>
        <span className="where">{open ? 'Hide values' : 'Show values'}</span>
      </button>
      {open && <pre>{text}</pre>}
    </div>
  )
}

const params = () => new URLSearchParams(location.search)
/** `?call=2,5`: the calls picked, as handles. */
const callsIn = (): number[] => (params().get('call') ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 1)
const NONE: number[] = []
const numberIn = (name: string): number | undefined => {
  const n = Number(params().get(name))
  return Number.isInteger(n) && n >= 1 ? n : undefined
}

export default function App() {
  const [source, setSource] = useState<Source | null>(null)
  // Position in the file, from 0. Null until there is a trace to show.
  const [selected, setSelected] = useState<number | null>(null)
  const [picked, setPicked] = useState<number[]>(callsIn)
  const [record, setRecord] = useState<{ index: number; gen: number; record: TraceRecord } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)
  const [worktrees, setWorktrees] = useState<Worktree[]>([])
  const [apps, setApps] = useState<AppState[]>([])
  const [clearing, setClearing] = useState(false)
  const [query, setQuery] = useState('')
  const [shown, setShown] = useState(PAGE)
  // A file opened in the page, kept whole.
  const opened = useRef<TraceFile | null>(null)
  const have = useRef({ gen: -1, count: 0, live: false })

  const select = useCallback((index: number | null) => {
    setSelected(index)
    setPicked(NONE)
  }, [])

  const load = (name: string, text: string) => {
    try {
      const file = tracesFromText(text)
      const headers = Array.from({ length: file.count }, (_, i) => file.header(i))
      if (!headers.length) throw new Error('the file has no traces')
      opened.current = file
      have.current = { gen: have.current.gen + 1, count: headers.length, live: false }
      setSource({ name, flag: name, live: false, gen: have.current.gen, bytes: file.bytes, headers })
      const wanted = numberIn('trace')
      setSelected(wanted !== undefined && wanted <= headers.length ? wanted - 1 : headers.length - 1)
      setError(null)
    } catch (e) {
      setError(`Could not read ${name}: ${e instanceof SyntaxError ? 'a line is not JSON' : (e as Error).message}`)
    }
  }
  const open = async (file: File | undefined) => {
    if (file) load(file.name, await file.text())
  }
  const drop = (e: DragEvent) => {
    e.preventDefault()
    void open(e.dataTransfer.files[0])
  }

  // Served by `pinpoint view`: ask for the traces now and again for the ones written since.
  // Otherwise ?file=/traces.jsonl loads a file served next to the page.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let gone = false
    const poll = async () => {
      try {
        if (!SLUG) throw new Error('no worktree in the address')
        const res = await fetch(`${API}/traces?gen=${have.current.gen}&from=${have.current.count}`)
        if (res.status === 404 && res.headers.get('content-type')?.includes('json')) {
          // A viewer is running, but not for this worktree: say which ones it has.
          const body = (await res.json()) as { worktrees?: Worktree[] }
          if (gone || !body.worktrees) return
          setWorktrees(body.worktrees)
          setSource(null)
          setError(`No worktree named "${SLUG}" is being shown. Run \`pinpoint view\` in it to add it.`)
          timer = setTimeout(poll, POLL_MS * 3)
          return
        }
        if (!res.ok || !res.headers.get('content-type')?.includes('json')) throw new Error(`HTTP ${res.status}`)
        const listing = (await res.json()) as Listing
        if (gone || (!have.current.live && opened.current)) return
        const replaced = listing.gen !== have.current.gen
        const firstListing = !have.current.live
        have.current = { gen: listing.gen, count: listing.count, live: true }
        setStopped(false)
        setError((old) => (old?.startsWith('No worktree') ? null : old))
        setWorktrees((old) => (JSON.stringify(old) === JSON.stringify(listing.worktrees) ? old : listing.worktrees))
        setApps((old) => (JSON.stringify(old) === JSON.stringify(listing.apps) ? old : listing.apps))
        setSource((old) => ({ name: listing.file, flag: listing.flag, dir: listing.dir, live: true, gen: listing.gen, bytes: listing.bytes, headers: replaced || !old ? listing.traces : listing.traces.length ? [...old.headers.slice(0, listing.from), ...listing.traces] : old.headers }))
        if (replaced) {
          // The first listing may be for a trace named in the address; after a clear the numbers mean something else.
          const wanted = firstListing ? numberIn('trace') : undefined
          setSelected(wanted !== undefined && wanted <= listing.count ? wanted - 1 : listing.count ? listing.count - 1 : null)
          if (!firstListing) setPicked(NONE)
          setShown(PAGE)
        } else setSelected((now) => now ?? (listing.count ? listing.count - 1 : null))
      } catch {
        if (gone) return
        if (!have.current.live) {
          // Not served by `pinpoint view`: this page opens files.
          const file = params().get('file')
          if (file)
            fetch(file)
              .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
              .then((text) => load(file, text))
              .catch((e: Error) => setError(`Could not load ${file}: ${e.message}`))
          return
        }
        setStopped(true)
      }
      if (!gone) timer = setTimeout(poll, document.hidden ? POLL_MS * 5 : POLL_MS)
    }
    void poll()
    return () => {
      gone = true
      clearTimeout(timer)
    }
    // Runs once: what it needs later it reads from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Read the selected trace.
  const gen = source?.gen
  const live = source?.live
  useEffect(() => {
    if (selected === null || gen === undefined) return
    if (!live) {
      const file = opened.current
      if (file && selected < file.count) setRecord({ index: selected, gen, record: file.record(selected) })
      return
    }
    const stop = new AbortController()
    fetch(`${API}/trace?gen=${gen}&n=${selected + 1}`, { signal: stop.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(res.status === 409 ? 'the trace file was cleared' : `HTTP ${res.status}`))))
      .then((body: TraceRecord) => {
        setRecord({ index: selected, gen, record: body })
        setError(null)
      })
      .catch((e: Error) => {
        if (e.name !== 'AbortError') setError(`Could not read trace ${selected + 1}: ${e.message}`)
      })
    return () => stop.abort()
  }, [selected, gen, live])

  // Keep the address on what is shown, so a reload or a shared link opens the same trace and call.
  useEffect(() => {
    if (!live || selected === null) return
    history.replaceState(null, '', `?trace=${selected + 1}${picked.length ? `&call=${picked.join(',')}` : ''}`)
  }, [live, selected, picked])

  const needle = query.trim().toLowerCase()
  // Every app there is to pause: those the server names, and those the traces on show came from.
  const allApps = useMemo(() => {
    const names = new Set(apps.map((a) => a.name))
    for (const h of source?.headers ?? []) if (h.app) names.add(h.app)
    return [...names].sort().map((name) => ({ name, paused: apps.some((a) => a.name === name && a.paused) }))
  }, [apps, source?.headers])
  const setPaused = (app: string, paused: boolean) => {
    fetch(`${API}/apps`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app, paused }) })
      .then((res) => (res.ok ? (res.json() as Promise<{ apps: AppState[] }>) : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((body) => setApps(body.apps))
      .catch((e: Error) => setError(`Could not ${paused ? 'pause' : 'resume'} ${app}: ${e.message}`))
  }
  const current = record && source && record.gen === source.gen && record.index === selected ? record.record : undefined
  // In the trace's order; a handle from the address that this trace does not have is left out.
  const shownCalls = useMemo(() => (current ? picked.filter((n) => n <= current.kept).sort((a, b) => a - b) : NONE), [current, picked])
  const header = source && selected !== null ? source.headers[selected] : undefined
  const count = source?.headers.length ?? 0
  const first = Math.max(0, count - shown)

  return (
    <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      <div className="guides" aria-hidden="true" />
      <header>
        <h1>Pinpoint</h1>
        {worktrees.length > 1 || (worktrees.length === 1 && !source) ? (
          <select className="worktree" value={source ? SLUG : ''} aria-label="Worktree" onChange={(e) => location.assign(`/${encodeURIComponent(e.target.value)}/`)}>
            {!source && <option value="">Choose a worktree</option>}
            {worktrees.map((w) => (
              <option key={w.slug} value={w.slug} title={w.dir}>
                {w.slug}
                {w.branch && w.branch !== w.slug ? ` (${w.branch})` : ''}
              </option>
            ))}
          </select>
        ) : (
          source?.live && <span className="name">{SLUG}</span>
        )}
        {source?.live ? stopped ? <span className="err">stopped</span> : <span className="ok">live</span> : source && <span className="where">{source.name}</span>}
        {source && count > 0 && <input className="filter" type="search" placeholder="Filter calls by function or file" value={query} onChange={(e) => setQuery(e.target.value)} />}
        {source?.live && count > 0 && (
          <button
            className={clearing ? 'pick err' : 'pick'}
            title={`Deletes the ${count} recorded ${count === 1 ? 'trace' : 'traces'} (${size(source.bytes)}), as "pinpoint clear" does. Recording carries on.`}
            onBlur={() => setClearing(false)}
            onClick={() => {
              // Asked twice: cleared traces cannot be brought back.
              if (!clearing) return setClearing(true)
              setClearing(false)
              fetch(`${API}/clear`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
                .then((res) => (res.ok ? undefined : Promise.reject(new Error(`HTTP ${res.status}`))))
                .catch((e: Error) => setError(`Could not clear the traces: ${e.message}`))
            }}>
            {clearing ? `Delete ${count === 1 ? 'the trace' : `all ${count} traces`}?` : 'Clear traces'}
          </button>
        )}
        <label className="pick">
          Open a trace file
          <input type="file" accept=".jsonl" onChange={(e) => void open(e.target.files?.[0])} />
        </label>
      </header>
      {source?.live && allApps.length > 0 && (
        <div className="switches" role="group" aria-label="Apps being recorded">
          <span>Recording</span>
          {allApps.map((app) => (
            <button key={app.name} className={app.paused ? 'switch off' : 'switch'} aria-pressed={!app.paused} title={app.paused ? `Paused: ${app.name}'s traces are not written. Click to record it again.` : `Click to stop writing ${app.name}'s traces. The app keeps running.`} onClick={() => setPaused(app.name, !app.paused)}>
              <i aria-hidden="true" />
              {app.name}
              {app.paused && ' (paused)'}
            </button>
          ))}
        </div>
      )}
      {stopped && <p className="notice err">`pinpoint view` is no longer running, so new traces are not shown and a trace not yet opened cannot be read. Run it again.</p>}
      {error && <p className="notice err">{error}</p>}
      {!source && !error && !SLUG && <p className="empty">Open or drop a .jsonl file written by `pinpoint run`, or run `pinpoint view` to follow the traces of the app you are working on.</p>}
      {source && count === 0 && (
        <p className="empty">
          No traces recorded yet. Start your app with `pinpoint run`, for example `pinpoint run pnpm dev`, and send it a request: each request, timer tick and job appears here when it finishes.
        </p>
      )}
      {source && count > 0 && (
        <main>
          <nav>
            {source.headers
              .slice(first)
              .map((h, i) => ({ h, index: first + i }))
              .reverse()
              .map(({ h, index }) => (
                <button key={index} className={index === selected ? 'item on' : 'item'} onClick={() => select(index)}>
                  <span className="name">
                    <span className="where">{index + 1}</span> <span className={(h.status ?? 0) >= 400 ? 'err' : ''}>{describe(h)}</span>
                  </span>
                  <span className="where">
                    {clock(h.wall)}
                    {h.app && ` · ${h.app}`} · {h.kept ?? h.calls}/{h.calls} calls{h.ms !== undefined && ` · ${h.ms}ms`}
                    {h.detail && ` · ${h.detail}`}
                  </span>
                </button>
              ))}
            {first > 0 && (
              <button className="item older" onClick={() => setShown(shown + PAGE)}>
                Show older traces ({first} more)
              </button>
            )}
          </nav>
          {header && selected !== null && (
            <section>
              <div className="head">
                <h2>
                  <span className="where">{selected + 1}</span> {header.app && <span className="where">{header.app}</span>} <span className={(header.status ?? 0) >= 400 ? 'err' : ''}>{describe(header)}</span>
                </h2>
                <p className="where">
                  {header.kept ?? header.calls} of {header.calls} calls written in full{header.ms !== undefined && ` · ${header.ms}ms`} · started {clock(header.wall)}
                  {header.detail && ` · ${header.detail}`}
                </p>
              </div>
              {current ? (
                <>
                  <div className="scroll">
                    <Tree key={`${source.gen}:${selected}`} record={current} query={needle} picked={picked} onPick={setPicked} />
                  </div>
                  {shownCalls.length > 0 && <Detail record={current} calls={shownCalls} />}
                  <Ask key={`${source.gen}:${selected}`} record={current} trace={selected + 1} calls={shownCalls} flag={source.flag} dir={source.dir} onWholeTrace={() => setPicked(NONE)} />
                </>
              ) : (
                !error && <p className="where scroll">Reading the trace…</p>
              )}
            </section>
          )}
        </main>
      )}
    </div>
  )
}
