import { useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import {
  formatHandles,
  numberedCalls,
  resolveHumanSpans,
  traceTotalMs,
  uncoveredHandles,
  type HumanView as HumanViewData,
  type ResolvedHumanSpan,
  type TraceNode,
  type TraceRecord,
} from 'usepinpoint/browser'

const place = (fn: { file: string; line: number }) => (fn.file ? `${fn.file}:${fn.line}` : '')
const inner = (s: string) => (s.startsWith('[') ? s.slice(1, -1) : s)
const ms = (n: number) => `${+n.toFixed(2)}ms`

interface SpanCallRow {
  kind: 'call'
  node: TraceNode
  handle: number
  depth: number
}

interface SpanEdgeRow {
  kind: 'edge'
  method: string
  url: string
  status?: number
  error?: string
  t0: number
  dur: number
  depth: number
}

interface SpanHiddenRow {
  kind: 'hidden'
  name: string
  calls: number
  ms: number
  depth: number
}

type DetailRow = SpanCallRow | SpanEdgeRow | SpanHiddenRow

function flattenSpanRows(span: ResolvedHumanSpan, handles: Map<TraceNode, number>): DetailRow[] {
  const inSpan = new Set(span.nodes)
  const rows: DetailRow[] = []
  const visit = (node: TraceNode, depth: number) => {
    rows.push({ kind: 'call', node, handle: handles.get(node)!, depth })
    for (const e of node.edges ?? []) {
      const end = e.tEnd ?? e.tHeaders
      rows.push({ kind: 'edge', method: e.method, url: e.url, status: e.status, error: e.error, t0: e.t0, dur: end === undefined ? 0 : Math.max(0, end - e.t0), depth: depth + 1 })
    }
    for (const c of node.children) if (inSpan.has(c)) visit(c, depth + 1)
    for (const h of node.hidden ?? []) rows.push({ kind: 'hidden', name: h.fn.name, calls: h.calls, ms: h.ms, depth: depth + 1 })
  }
  for (const root of span.roots) visit(root, 0)
  return rows
}

function SpanTimeline({
  spans,
  total,
  cursor,
  onCursor,
  onSelectSpan,
  allExpanded,
  onToggleAll,
}: {
  spans: ResolvedHumanSpan[]
  total: number
  cursor: number | null
  onCursor: (t: number | null) => void
  onSelectSpan: (span: ResolvedHumanSpan) => void
  allExpanded: boolean
  onToggleAll: () => void
}) {
  const strip = useRef<HTMLDivElement>(null)
  const pct = (t: number) => `${(t / total) * 100}%`
  const timeAt = (e: PointerEvent) => {
    const box = strip.current!.getBoundingClientRect()
    return Math.min(Math.max((e.clientX - box.left) / box.width, 0), 1) * total
  }
  const ticks = useMemo(() => {
    const rough = total / 8
    const unit = 10 ** Math.floor(Math.log10(rough))
    const step = unit * ([1, 2, 5, 10].find((m) => m * unit >= rough) ?? 10)
    const at: number[] = []
    for (let t = 0; t <= total * 0.9; t += step) at.push(t)
    return at
  }, [total])

  const rowHeight = 20
  const height = Math.max(spans.length, 1) * rowHeight + 12

  return (
    <div className="timeline">
      <div
        className="scrub human-scrub"
        ref={strip}
        role="slider"
        tabIndex={0}
        aria-label="Time in the trace"
        aria-valuemin={0}
        aria-valuemax={+total.toFixed(2)}
        aria-valuenow={+(cursor ?? 0).toFixed(2)}
        onPointerMove={(e) => onCursor(timeAt(e))}
        onPointerLeave={() => onCursor(null)}>
        <div className="ruler" aria-hidden="true">
          {ticks.map((t) => (
            <span key={t} style={{ left: pct(t) }}>
              {t === 0 ? '0' : ms(t)}
            </span>
          ))}
          <span className="end">{ms(total)}</span>
        </div>
        <div className="strip human-strip" style={{ height }}>
          {ticks.map((t) => (
            <b key={t} style={{ left: pct(t) }} />
          ))}
          {spans.map((s, idx) => {
            const left = Math.min((s.start / total) * 100, 99.2)
            const width = Math.max(Math.min((s.dur / total) * 100, 100 - left), 0.8)
            const kind = s.effectiveStatus === 'error' ? 'err' : s.effectiveStatus === 'warn' ? 'warn' : s.edges > 0 ? 'io' : 'ok'
            return (
              <button
                key={s.index}
                type="button"
                className={`span-band ${kind}`}
                style={{ left: `${left}%`, width: `${width}%`, top: 6 + idx * rowHeight }}
                title={`[${s.index}] ${s.span.title} (${ms(s.dur)})`}
                onClick={(e) => {
                  e.stopPropagation()
                  onSelectSpan(s)
                }}>
                <span>
                  {s.index}. {s.span.title}
                </span>
              </button>
            )
          })}
        </div>
        {cursor !== null && (
          <span className={`playhead${cursor > total * 0.85 ? ' flip' : ''}`} style={{ left: pct(cursor) }}>
            <em>+{ms(cursor)}</em>
          </span>
        )}
      </div>
      <div className="axis">
        <span>Click a span to select its calls for your agent. Expand any span to inspect raw calls.</span>
        <button type="button" className="expand" onClick={onToggleAll}>
          {allExpanded ? 'Collapse all spans' : 'Expand all spans'}
        </button>
      </div>
    </div>
  )
}

export function HumanView({
  record,
  view,
  query,
  picked,
  onPick,
}: {
  record: TraceRecord
  view: HumanViewData
  query: string
  picked: number[]
  onPick: (handles: number[]) => void
}) {
  const [openSpans, setOpenSpans] = useState<Set<number>>(() => new Set())
  const [ungroupedOpen, setUngroupedOpen] = useState(false)
  const [cursor, setCursor] = useState<number | null>(null)
  const cardRefs = useRef<Map<number, HTMLDivElement>>(new Map())

  const allCalls = useMemo(() => numberedCalls(record), [record])
  const handles = useMemo(() => new Map(allCalls.map((n, i) => [n, i + 1])), [allCalls])
  const spans = useMemo(() => resolveHumanSpans(record, view), [record, view])
  const missing = useMemo(() => uncoveredHandles(record, view), [record, view])
  const total = useMemo(() => traceTotalMs(record), [record])

  const allExpanded = spans.length > 0 && openSpans.size === spans.length
  const toggleAll = () => setOpenSpans(allExpanded ? new Set() : new Set(spans.map((s) => s.index)))
  const toggleSpan = (index: number) =>
    setOpenSpans((old) => {
      const next = new Set(old)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })

  const pickSpan = (s: ResolvedHumanSpan, e?: MouseEvent) => {
    const same = picked.length === s.span.calls.length && s.span.calls.every((h, i) => picked[i] === h)
    if (e && (e.metaKey || e.ctrlKey)) {
      const next = new Set(picked)
      if (s.span.calls.every((h) => next.has(h))) for (const h of s.span.calls) next.delete(h)
      else for (const h of s.span.calls) next.add(h)
      onPick([...next].sort((a, b) => a - b))
    } else onPick(same ? [] : s.span.calls)
  }

  const pickCall = (handle: number, e: MouseEvent) => {
    e.stopPropagation()
    if (e.metaKey || e.ctrlKey) onPick(picked.includes(handle) ? picked.filter((h) => h !== handle) : [...picked, handle])
    else onPick(picked.length === 1 && picked[0] === handle ? [] : [handle])
  }

  const matches = (s: ResolvedHumanSpan) => {
    if (!query) return false
    if (`${s.span.title} ${s.span.description ?? ''}`.toLowerCase().includes(query)) return true
    return s.nodes.some((n) => `${n.fn.name} ${n.fn.file}:${n.fn.line}`.toLowerCase().includes(query))
  }

  return (
    <div className="human">
      {view.summary && <p className="human-summary">{view.summary}</p>}
      <SpanTimeline
        spans={spans}
        total={total}
        cursor={cursor}
        onCursor={setCursor}
        allExpanded={allExpanded}
        onToggleAll={toggleAll}
        onSelectSpan={(s) => {
          pickSpan(s)
          cardRefs.current.get(s.index)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        }}
      />
      <div className="span-list">
        {spans.map((s) => {
          const isOpen = openSpans.has(s.index) || (query !== '' && matches(s))
          const isPicked = s.span.calls.length > 0 && s.span.calls.every((h) => picked.includes(h))
          const isNow = cursor !== null && cursor >= s.start && cursor <= s.end
          const isMatch = matches(s)
          const pct = Math.min(100, Math.round((s.dur / total) * 100))
          const barLeft = Math.min((s.start / total) * 100, 99.5)
          const barWidth = Math.max((s.dur / total) * 100, 0.5)
          const barKind = s.effectiveStatus === 'error' ? 'err' : s.effectiveStatus === 'warn' ? 'warn' : s.edges > 0 ? 'io' : 'call'
          const detailRows = isOpen ? flattenSpanRows(s, handles) : []

          return (
            <div
              key={s.index}
              ref={(el) => {
                if (el) cardRefs.current.set(s.index, el)
                else cardRefs.current.delete(s.index)
              }}
              className={`span-card${isPicked ? ' picked' : ''}${isNow ? ' now' : ''}${isMatch ? ' match' : ''}${s.effectiveStatus === 'error' ? ' is-err' : s.effectiveStatus === 'warn' ? ' is-warn' : ''}`}>
              <div className="span-head" onClick={(e) => pickSpan(s, e)}>
                <div className="span-main">
                  <button
                    type="button"
                    className="toggle"
                    aria-expanded={isOpen}
                    aria-label={isOpen ? `Collapse span ${s.index}` : `Expand span ${s.index}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleSpan(s.index)
                    }}>
                    {isOpen ? '▾' : '▸'}
                  </button>
                  <span className="span-num">[{s.index}]</span>
                  <span className="span-title">{s.span.title}</span>
                  {s.effectiveStatus === 'error' && <span className="span-badge err">error</span>}
                  {s.effectiveStatus === 'warn' && <span className="span-badge warn">warn</span>}
                  {s.edges > 0 && <span className="span-badge io">{s.failedEdges > 0 ? `${s.edges} HTTP (${s.failedEdges} failed)` : `${s.edges} HTTP`}</span>}
                  <span className="span-meta">
                    {formatHandles(s.span.calls)} · {s.totalCalls} {s.totalCalls === 1 ? 'call' : 'calls'}
                  </span>
                </div>
                <div className="bar">
                  <span className={barKind} style={{ left: `${barLeft}%`, width: `${Math.min(barWidth, 100 - barLeft)}%` }} />
                  {cursor !== null && <i style={{ left: `${(cursor / total) * 100}%` }} />}
                </div>
                <div className="ms">
                  {ms(s.dur)} <span className="pct">{pct}%</span>
                </div>
              </div>
              {s.span.description && (
                <p className="span-desc" onClick={(e) => pickSpan(s, e)}>
                  {s.span.description}
                </p>
              )}
              {isOpen && (
                <div className="span-calls">
                  {detailRows.map((row, idx) => {
                    if (row.kind === 'edge') {
                      return (
                        <div className="row edge" key={idx}>
                          <div className="text" style={{ paddingLeft: row.depth * 12 }}>
                            ⇢ {row.method} {row.url} → <span className={row.error || (row.status ?? 0) >= 400 ? 'err' : ''}>{row.error ?? row.status ?? '?'}</span>
                          </div>
                          <div className="bar">
                            <span className="io" style={{ left: `${Math.min((row.t0 / total) * 100, 99.5)}%`, width: `${Math.max((row.dur / total) * 100, 0.5)}%` }} />
                          </div>
                          <div className="ms">{ms(row.dur)}</div>
                        </div>
                      )
                    }
                    if (row.kind === 'hidden') {
                      return (
                        <div className="row hidden" key={idx}>
                          <div className="text" style={{ paddingLeft: row.depth * 12 }}>
                            <span className="tag">×{row.calls}</span>
                            <span className="name">{row.name}</span>
                          </div>
                          <div className="bar" />
                          <div className="ms">Σ {ms(row.ms)}</div>
                        </div>
                      )
                    }
                    const { node } = row
                    const rowPicked = picked.includes(row.handle)
                    return (
                      <div key={idx} className={`row call${rowPicked ? ' picked' : ''}`} onClick={(e) => pickCall(row.handle, e)}>
                        <div className="text" style={{ paddingLeft: row.depth * 12 }}>
                          <span className="handle">#{row.handle}</span>
                          <span className="name">{node.fn.name}</span>
                          <span className="where">{place(node.fn)}</span>
                          <span className="args">({inner(node.args)})</span>
                          {node.err !== undefined ? <span className="err">✗ {node.err}</span> : node.ret !== undefined && node.ret !== 'undefined' && <span className="ret">→ {node.ret}</span>}
                        </div>
                        <div className="bar">
                          <span className={node.err !== undefined ? 'err' : 'call'} style={{ left: `${Math.min((node.t / total) * 100, 99.5)}%`, width: `${Math.max((node.dur / total) * 100, 0.5)}%` }} />
                        </div>
                        <div className="ms">{ms(node.dur)}</div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}

        {missing.length > 0 && (
          <div className="span-card ungrouped">
            <button type="button" className="span-head ungrouped-btn" aria-expanded={ungroupedOpen} onClick={() => setUngroupedOpen(!ungroupedOpen)}>
              <div className="span-main">
                <span className="toggle">{ungroupedOpen ? '▾' : '▸'}</span>
                <span className="where">
                  {missing.length} ungrouped {missing.length === 1 ? 'call' : 'calls'} ({formatHandles(missing)})
                </span>
              </div>
            </button>
            {ungroupedOpen && (
              <div className="span-calls">
                {missing.map((handle) => {
                  const node = allCalls[handle - 1]
                  if (!node) return null
                  return (
                    <div key={handle} className={`row call${picked.includes(handle) ? ' picked' : ''}`} onClick={(e) => pickCall(handle, e)}>
                      <div className="text">
                        <span className="handle">#{handle}</span>
                        <span className="name">{node.fn.name}</span>
                        <span className="where">{place(node.fn)}</span>
                        <span className="args">({inner(node.args)})</span>
                        {node.err !== undefined ? <span className="err">✗ {node.err}</span> : node.ret !== undefined && node.ret !== 'undefined' && <span className="ret">→ {node.ret}</span>}
                      </div>
                      <div className="bar">
                        <span className={node.err !== undefined ? 'err' : 'call'} style={{ left: `${Math.min((node.t / total) * 100, 99.5)}%`, width: `${Math.max((node.dur / total) * 100, 0.5)}%` }} />
                      </div>
                      <div className="ms">{ms(node.dur)}</div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
