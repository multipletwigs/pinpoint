import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { chainArgs, insideNames, numberedCalls, type Edge, type Hidden, type TraceNode, type TraceRecord } from 'usepinpoint/browser'

/** One line of the tree as drawn. */
type Row =
  | { kind: 'call'; node: TraceNode; depth: number; handle: number; open: boolean; foldable: boolean; match: boolean; refold?: number }
  /** Calls that each only called the next, on one line: `a › b › c`. */
  | { kind: 'chain'; nodes: TraceNode[]; depth: number; counted: number; match: boolean }
  | { kind: 'edge'; edge: Edge; depth: number }
  | { kind: 'hidden'; group: Hidden; depth: number; match: boolean }
  /** The quick calls under one call, as one line that opens into a row per function. */
  | { kind: 'quick'; node: TraceNode; depth: number; calls: number; open: boolean }
  | { kind: 'more'; text: string; depth: number }

/** The most calls a dragged range picks: more than this is a question about the trace, not about calls. */
const RANGE_PICKS = 30
/** Rows of the overview; calls nested deeper share the last one. */
const LANES = 8
/** The most bars the overview draws. */
const MARKS = 2000

/** `file:line`; empty for the startup root, which is not a function in a file. */
const place = (fn: { file: string; line: number }) => (fn.file ? `${fn.file}:${fn.line}` : '')
const inner = (s: string) => (s.startsWith('[') ? s.slice(1, -1) : s)
const span = (n: TraceNode): number => {
  let end = n.t + n.dur
  for (const e of n.edges ?? []) end = Math.max(end, e.tEnd ?? e.tHeaders ?? e.t0)
  for (const c of n.children) end = Math.max(end, span(c))
  return end
}
const named = (fn: { name: string; file: string; line: number }, query: string) => query !== '' && `${fn.name} ${fn.file}:${fn.line}`.toLowerCase().includes(query)
const sample = (x: { args: string; ret: string }) => `(${inner(x.args)})${x.ret === 'undefined' ? '' : ` → ${x.ret}`}`
const ms = (n: number) => `${+n.toFixed(2)}ms`

/**
 * A callback handed to something the language or Node provides (`map→`, `then→`, `setTimeout→`),
 * as opposed to a function the app names. The recorder names a callback after what it was passed to.
 */
const BUILT_IN =
  /^(?:map|flatMap|forEach|filter|reduce|reduceRight|find|findIndex|findLast|findLastIndex|some|every|sort|toSorted|from|then|catch|finally|all|allSettled|race|any|setTimeout|setInterval|setImmediate|queueMicrotask|nextTick|on|once|addEventListener|replace|replaceAll)(?:\(.*\))?→$/
const nameClass = (name: string) => (BUILT_IN.test(name) || name === '<anon>' ? 'name builtin' : 'name')
const nameTitle = (name: string) => (BUILT_IN.test(name) ? `A callback passed to ${name.replace(/(\(.*\))?→$/, '')}` : undefined)

/** Does this call, or anything written under it, match the filter? */
function matchesBelow(n: TraceNode, query: string): boolean {
  return named(n.fn, query) || !!n.hidden?.some((h) => named(h.fn, query)) || n.children.some((c) => matchesBelow(c, query))
}

/** A call that did nothing visible itself: one written call under it, no request, no error. The same test `pinpoint show` folds by. */
const passesThrough = (n: TraceNode): boolean => n.children.length === 1 && !n.edges?.length && n.err === undefined && !n.open && !n.late && !n.dropped && !n.waited

/** The calls from `n` down that each only called the next; one call when `n` starts no such run. */
function chainFrom(n: TraceNode): TraceNode[] {
  const chain = [n]
  if (!passesThrough(n)) return chain
  for (let last = n; passesThrough(last) && passesThrough(last.children[0]!); ) chain.push((last = last.children[0]!))
  return chain
}

/**
 * Flattens a trace into the rows to draw. A run of calls that each only called the next is one
 * row unless it was unfolded. A call is open if the user said so; otherwise (with a filter) if it
 * has a match under it; otherwise always: what was written in full is already the short list. Expanded opens every
 * run up as well.
 */
function layout(tree: TraceNode, handles: Map<TraceNode, number>, toggled: Map<TraceNode, boolean>, unfolded: Set<TraceNode>, quickOpen: Set<TraceNode>, query: string, expanded: boolean): Row[] {
  const rows: Row[] = []
  const visit = (node: TraceNode, depth: number, visible: boolean, inChain = false) => {
    const chain = inChain ? [node] : chainFrom(node)
    // Expanded, every run is opened up and `unfolded` holds the ones folded back by hand.
    if (chain.length > 1 && unfolded.has(node) === expanded) {
      if (visible) {
        let counted = 0
        for (const c of chain) counted += c.hiddenCalls ?? 0
        rows.push({ kind: 'chain', nodes: chain, depth, counted, match: chain.some((c) => named(c.fn, query)) })
      }
      visit(chain.at(-1)!.children[0]!, depth + 1, visible)
      return
    }
    const foldable = node.children.length > 0 || !!node.hidden?.length
    const byDefault = query ? node.children.some((c) => matchesBelow(c, query)) || !!node.hidden?.some((h) => named(h.fn, query)) : true
    // Inside an unfolded run every call is shown, at one depth: they are the same line opened up.
    const open = chain.length > 1 || inChain ? true : (toggled.get(node) ?? byDefault)
    if (visible) {
      rows.push({ kind: 'call', node, depth, handle: handles.get(node)!, open, foldable, match: named(node.fn, query), ...(chain.length > 1 ? { refold: chain.length } : {}) })
      for (const edge of node.edges ?? []) rows.push({ kind: 'edge', edge, depth: depth + 1 })
    }
    const counted = () => {
      if (!(visible && open && node.hidden)) return
      let direct = 0
      for (const group of node.hidden) direct += group.calls
      // Closed unless asked for, or the filter matches one of them: they are many, and rarely what is being looked for.
      const shown = quickOpen.has(node) || node.hidden.some((h) => named(h.fn, query))
      rows.push({ kind: 'quick', node, depth: depth + 1, calls: node.hiddenCalls ?? direct, open: shown })
      if (!shown) return
      for (const group of node.hidden) rows.push({ kind: 'hidden', group, depth: depth + 2, match: named(group.fn, query) })
      const deeper = (node.hiddenCalls ?? direct) - direct
      if (deeper > 0) rows.push({ kind: 'more', text: `+${deeper} quick calls inside those${insideNames(node, deeper)}`, depth: depth + 2 })
    }
    if (chain.length > 1) {
      // An unfolded run: each call on its own line at this depth, then the call the run leads to.
      counted()
      for (const c of chain.slice(1)) visit(c, depth, visible, true)
      visit(chain.at(-1)!.children[0]!, depth + 1, visible)
      return
    }
    if (!inChain) for (const child of node.children) visit(child, depth + 1, visible && open)
    counted()
  }
  visit(tree, 0, true)
  return rows
}

/** A bar of the overview: where a call (or a request) sits in the trace's time, and how deep. */
interface Mark {
  left: number
  width: number
  lane: number
  kind: 'call' | 'io' | 'err'
}

/** The calls that did something themselves, by depth among such calls, as bars across the trace's duration. */
function marksOf(tree: TraceNode, total: number): { marks: Mark[]; lanes: number } {
  const marks: Mark[] = []
  let lanes = 1
  const visit = (n: TraceNode, lane: number) => {
    const own = n === tree || !passesThrough(n)
    if (own && marks.length < MARKS) {
      const at = Math.min(lane, LANES - 1)
      lanes = Math.max(lanes, at + 1)
      marks.push({ left: (n.t / total) * 100, width: (n.dur / total) * 100, lane: at, kind: n.err !== undefined ? 'err' : 'call' })
      for (const e of n.edges ?? []) {
        const end = e.tEnd ?? e.tHeaders ?? e.t0
        lanes = Math.max(lanes, Math.min(at + 2, LANES))
        marks.push({ left: (e.t0 / total) * 100, width: ((end - e.t0) / total) * 100, lane: Math.min(at + 1, LANES - 1), kind: 'io' })
      }
    }
    for (const c of n.children) visit(c, own ? lane + 1 : lane)
  }
  visit(tree, 0)
  return { marks, lanes }
}

/**
 * The whole trace on one strip. Moving over it scrubs: the tree follows to what was running at
 * that moment. Dragging across it selects that stretch of time, and the calls made in it.
 */
function Timeline({ record, total, cursor, range, onCursor, onRange, children }: { record: TraceRecord; total: number; cursor: number | null; range: [number, number] | null; onCursor: (t: number | null) => void; onRange: (range: [number, number] | null) => void; children?: ReactNode }) {
  const { marks, lanes } = useMemo(() => marksOf(record.tree, total), [record, total])
  const strip = useRef<HTMLDivElement>(null)
  const drag = useRef<{ from: number; x: number; moved: boolean } | null>(null)
  const timeAt = (e: PointerEvent) => {
    const box = strip.current!.getBoundingClientRect()
    return Math.min(Math.max((e.clientX - box.left) / box.width, 0), 1) * total
  }
  const pct = (t: number) => `${(t / total) * 100}%`
  // Ticks at a round interval that gives about eight of them, stopping short of the total printed at the end.
  const ticks = useMemo(() => {
    const rough = total / 8
    const unit = 10 ** Math.floor(Math.log10(rough))
    const step = unit * ([1, 2, 5, 10].find((m) => m * unit >= rough) ?? 10)
    const at: number[] = []
    for (let t = 0; t <= total * 0.9; t += step) at.push(t)
    return at
  }, [total])
  return (
    <div className="timeline">
      <div
        className="scrub"
        ref={strip}
        role="slider"
        tabIndex={0}
        aria-label="Time in the trace"
        aria-valuemin={0}
        aria-valuemax={+total.toFixed(2)}
        aria-valuenow={+(cursor ?? 0).toFixed(2)}
        aria-valuetext={`${ms(cursor ?? 0)} into the trace`}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { from: timeAt(e), x: e.clientX, moved: false }
        }}
        onPointerMove={(e) => {
          const t = timeAt(e)
          onCursor(t)
          const d = drag.current
          if (!d) return
          if (Math.abs(e.clientX - d.x) > 3) d.moved = true
          if (d.moved) onRange([Math.min(d.from, t), Math.max(d.from, t)])
        }}
        onPointerUp={() => {
          // A click that did not drag clears the selection.
          if (drag.current && !drag.current.moved) onRange(null)
          drag.current = null
        }}
        onKeyDown={(e) => {
          // Arrow keys step through the trace a hundredth at a time; Escape drops the selection.
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault()
            onCursor(Math.min(Math.max((cursor ?? 0) + (e.key === 'ArrowRight' ? 1 : -1) * (total / 100), 0), total))
          } else if (e.key === 'Escape') onRange(null)
        }}>
        <div className="ruler" aria-hidden="true">
          {ticks.map((t) => (
            <span key={t} style={{ left: pct(t) }}>
              {t === 0 ? '0' : ms(t)}
            </span>
          ))}
          <span className="end">{ms(total)}</span>
        </div>
        <div className="strip" style={{ height: lanes * 6 + 16 }}>
          {ticks.map((t) => (
            <b key={t} style={{ left: pct(t) }} />
          ))}
          {marks.map((m, i) => (
            <i key={i} className={m.kind} style={{ left: `${Math.min(m.left, 99.8)}%`, width: `${Math.max(Math.min(m.width, 100 - m.left), 0.2)}%`, top: 8 + m.lane * 6 }} />
          ))}
          {range && <span className="range" style={{ left: pct(range[0]), width: pct(range[1] - range[0]) }} />}
        </div>
        {/* The playhead stays where it was left, with its time beside it. */}
        <span className={`playhead${(cursor ?? 0) > total * 0.85 ? ' flip' : ''}`} style={{ left: pct(cursor ?? 0) }}>
          <em>+{ms(cursor ?? 0)}</em>
        </span>
      </div>
      <div className="axis">
        {range ? (
          <span className="at-time">
            Selected {ms(range[0])} to {ms(range[1])}
            <button className="clear" onClick={() => onRange(null)} aria-label="Clear the selected time" title="Clear the selected time">
              ×
            </button>
          </span>
        ) : (
          <span>Move across the timeline to scrub through the trace. Drag to select part of it.</span>
        )}
        {children}
      </div>
    </div>
  )
}

/** The outermost calls that started and ended inside a stretch of time, in the trace's order. */
function callsWithin(tree: TraceNode, handles: Map<TraceNode, number>, [from, to]: [number, number]): number[] {
  const found: number[] = []
  const visit = (n: TraceNode) => {
    if (n.t >= from && n.t + n.dur <= to) found.push(handles.get(n)!)
    else n.children.forEach(visit)
  }
  visit(tree)
  return found
}

export function Tree({ record, query, picked, onPick }: { record: TraceRecord; query: string; picked: number[]; onPick: (handles: number[]) => void }) {
  const [toggled, setToggled] = useState(() => new Map<TraceNode, boolean>())
  const [unfolded, setUnfolded] = useState(() => new Set<TraceNode>())
  const [quickOpen, setQuickOpen] = useState(() => new Set<TraceNode>())
  // Expanded, every chain is one call a line.
  const [expanded, setExpanded] = useState(false)
  const [cursor, setCursor] = useState<number | null>(null)
  const [range, setRange] = useState<[number, number] | null>(null)
  // How many calls the selected time holds, when that is more than are picked.
  const [inRange, setInRange] = useState(0)
  // The call a Shift-click extends from: the last one clicked without Shift.
  const anchor = useRef<number | undefined>(picked.at(-1))
  const body = useRef<HTMLDivElement>(null)
  // A box being dragged out with Cmd or Ctrl held, as on a canvas: the rows it touches are picked.
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const lasso = useRef<{ x: number; y: number; base: number[]; moved: boolean } | null>(null)
  const justDragged = useRef(false)
  const handles = useMemo(() => new Map(numberedCalls(record).map((n, i) => [n, i + 1])), [record])
  const rows = useMemo(() => layout(record.tree, handles, toggled, unfolded, quickOpen, query, expanded), [record, handles, toggled, unfolded, quickOpen, query, expanded])
  const total = useMemo(() => Math.max(span(record.tree), 0.01), [record])
  const toggle = (node: TraceNode, open: boolean) => setToggled((old) => new Map(old).set(node, !open))
  const fold = (node: TraceNode, folded: boolean) =>
    setUnfolded((old) => {
      const next = new Set(old)
      if (folded === expanded) next.add(node)
      else next.delete(node)
      return next
    })
  const pad = (depth: number) => ({ paddingLeft: depth * 12 })

  /** A click picks one call; with Cmd or Ctrl it adds or removes one; with Shift it picks every call shown from the last one clicked to this one. */
  const pick = (handle: number, e: MouseEvent) => {
    // The click that ends a dragged box is not a click on a row.
    if (justDragged.current) return
    setRange(null)
    if (e.shiftKey && anchor.current !== undefined) {
      const shown = rows.flatMap((row) => (row.kind === 'call' ? [row.handle] : row.kind === 'chain' ? row.nodes.map((n) => handles.get(n)!) : []))
      const [from, to] = [shown.indexOf(anchor.current), shown.indexOf(handle)].sort((a, b) => a - b) as [number, number]
      if (from >= 0) return onPick(shown.slice(from, to + 1))
    }
    anchor.current = handle
    if (e.metaKey || e.ctrlKey) onPick(picked.includes(handle) ? picked.filter((h) => h !== handle) : [...picked, handle])
    else onPick(picked.length === 1 && picked[0] === handle ? [] : [handle])
  }
  const noSelect = (e: MouseEvent) => (e.shiftKey || e.metaKey || e.ctrlKey) && e.preventDefault()

  /** Selecting a stretch of time picks the calls made in it. */
  const selectRange = (next: [number, number] | null) => {
    setRange(next)
    if (!next) {
      setInRange(0)
      return onPick([])
    }
    const within = callsWithin(record.tree, handles, next)
    setInRange(within.length)
    onPick(within.slice(0, RANGE_PICKS))
  }

  // The box can start anywhere in the trace's panel, not only on a row, and reach past its edges:
  // the drag is followed on the window, and the box is drawn in window coordinates.
  const latest = useRef({ picked, onPick })
  useEffect(() => {
    latest.current = { picked, onPick }
  })
  useEffect(() => {
    const panel = body.current?.closest('section')
    const starts = (e: globalThis.MouseEvent) =>
      (e.metaKey || e.ctrlKey) && e.button === 0 && e.target instanceof Element && !!panel?.contains(e.target) && !e.target.closest('input, textarea, .scrub, .detail, .ask')
    const down = (e: globalThis.PointerEvent) => {
      // A new box starts a new selection; with Shift held it adds to the one there is.
      if (starts(e)) lasso.current = { x: e.clientX, y: e.clientY, base: e.shiftKey ? latest.current.picked : [], moved: false }
    }
    // Without this the browser begins a text selection as the box is dragged.
    const noText = (e: globalThis.MouseEvent) => starts(e) && e.preventDefault()
    const move = (e: globalThis.PointerEvent) => {
      const drag = lasso.current
      if (!drag || !body.current) return
      if (!drag.moved) {
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return
        drag.moved = true
        setRange(null)
        getSelection()?.removeAllRanges()
      }
      const [left, right] = [Math.min(drag.x, e.clientX), Math.max(drag.x, e.clientX)]
      const [top, bottom] = [Math.min(drag.y, e.clientY), Math.max(drag.y, e.clientY)]
      const touched: number[] = []
      for (const row of body.current.querySelectorAll<HTMLElement>('[data-handle]')) {
        const box = row.getBoundingClientRect()
        if (box.bottom > top && box.top < bottom && box.right > left && box.left < right) touched.push(Number(row.dataset.handle))
      }
      latest.current.onPick([...new Set([...drag.base, ...touched])])
      setMarquee({ left, top, width: right - left, height: bottom - top })
    }
    const up = () => {
      if (lasso.current?.moved) {
        justDragged.current = true
        setTimeout(() => (justDragged.current = false))
      }
      lasso.current = null
      setMarquee(null)
    }
    // A click on nothing in particular lets go of what is picked.
    const away = (e: globalThis.MouseEvent) => {
      if (justDragged.current || e.metaKey || e.ctrlKey || e.shiftKey || !latest.current.picked.length || getSelection()?.toString()) return
      if (e.target instanceof Element && e.target.closest('.row, button, a, input, textarea, select, label, nav, .scrub, .detail, .ask')) return
      setRange(null)
      latest.current.onPick([])
    }
    document.addEventListener('click', away)
    document.addEventListener('pointerdown', down)
    document.addEventListener('mousedown', noText)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      document.removeEventListener('click', away)
      document.removeEventListener('pointerdown', down)
      document.removeEventListener('mousedown', noText)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [])

  const running = (from: number, length: number) => cursor !== null && cursor >= from && cursor <= from + length
  const outside = (from: number, length: number) => range !== null && (from + length < range[0] || from > range[1])

  // While scrubbing, keep the innermost call running at that moment in view.
  useEffect(() => {
    if (cursor === null) return
    const now = body.current?.querySelectorAll('.row.now')
    now?.[now.length - 1]?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  return (
    <>
      <Timeline record={record} total={total} cursor={cursor} range={range} onCursor={setCursor} onRange={selectRange}>
        <button
          className="expand"
          title={expanded ? 'Fold each chain of calls into one line again' : 'Put each call of a chain on its own line'}
          onClick={() => {
            setExpanded(!expanded)
            setToggled(new Map())
            setUnfolded(new Set())
          }}>
          {expanded ? 'Collapse' : 'Expand all'}
        </button>
      </Timeline>
      {range && inRange > RANGE_PICKS && (
        <p className="where rangenote">
          {inRange} calls were made in that time; the first {RANGE_PICKS} are picked. Select less of it to pick them all.
        </p>
      )}
      {marquee && <div className="marquee" style={marquee} />}
      <div className={marquee ? 'tree boxing' : 'tree'} ref={body}>
        {rows.map((row, i) => {
          if (row.kind === 'edge') {
            const end = row.edge.tEnd ?? row.edge.tHeaders
            const length = end === undefined ? 0 : end - row.edge.t0
            return (
              <div className={`row edge${running(row.edge.t0, length) ? ' now' : ''}${outside(row.edge.t0, length) ? ' out' : ''}`} key={i}>
                <div className="text" style={pad(row.depth)}>
                  ⇢ {row.edge.method} {row.edge.url} → <span className={row.edge.error ? 'err' : ''}>{row.edge.error ?? row.edge.status ?? '?'}</span>
                </div>
                <Bar start={row.edge.t0} length={length} total={total} kind="io" cursor={cursor} />
                <div className="ms">{end === undefined ? '' : ms(length)}</div>
              </div>
            )
          }
          if (row.kind === 'hidden') {
            const { group } = row
            return (
              <div className={row.match ? 'row hidden match' : 'row hidden'} key={i}>
                <div className="text" style={pad(row.depth)}>
                  <span className="tag">×{group.calls}</span>
                  <span className={nameClass(group.fn.name)} title={nameTitle(group.fn.name)}>
                    {group.fn.name}
                  </span>
                  <span className="where">
                    {group.fn.file}:{group.fn.line}
                  </span>
                  <span className="args">{group.last ? `first${sample(group.first)} … last${sample(group.last)}` : sample(group.first)}</span>
                </div>
                <div className="bar" />
                <div className="ms">Σ {group.ms}ms</div>
              </div>
            )
          }
          if (row.kind === 'quick') {
            const groups = row.node.hidden ?? []
            return (
              <div className="row quick" key={i}>
                <div className="text" style={pad(row.depth)}>
                  <button
                    className="quickline"
                    aria-expanded={row.open}
                    title="Calls that were quick and led to no request or error: counted per function, not written one by one"
                    onClick={() =>
                      setQuickOpen((old) => {
                        const next = new Set(old)
                        if (row.open) next.delete(row.node)
                        else next.add(row.node)
                        return next
                      })
                    }>
                    <span className="toggle">{row.open ? '▾' : '▸'}</span>
                    {row.calls} quick {row.calls === 1 ? 'call' : 'calls'}
                    {!row.open && (
                      <span className="where">
                        {' '}
                        {groups
                          .slice(0, 3)
                          .map((g) => g.fn.name)
                          .join(', ')}
                        {groups.length > 3 && `, +${groups.length - 3}`}
                      </span>
                    )}
                  </button>
                </div>
              </div>
            )
          }
          if (row.kind === 'more') {
            return (
              <div className="row hidden" key={i}>
                <div className="text where" style={pad(row.depth)}>
                  {row.text}
                </div>
              </div>
            )
          }
          if (row.kind === 'chain') {
            const head = row.nodes[0]!
            const first = handles.get(head)!
            const any = row.nodes.some((n) => picked.includes(handles.get(n)!))
            const given = chainArgs(row.nodes)
            return (
              <div className={`row call chain${row.match ? ' match' : ''}${any ? ' picked' : ''}${running(head.t, head.dur) ? ' now' : ''}${outside(head.t, head.dur) ? ' out' : ''}`} key={i} data-handle={first} onClick={(e) => pick(first, e)} onMouseDown={noSelect}>
                <div className="text" style={pad(row.depth)}>
                  <button
                    className="toggle"
                    onClick={(e) => {
                      e.stopPropagation()
                      fold(head, false)
                    }}
                    aria-label={`Unfold these ${row.nodes.length} calls`}
                    title={`${row.nodes.length} calls that each only called the next. Click to show each on its own line.`}>
                    ▸
                  </button>
                  <span className="handle">
                    #{first}–#{handles.get(row.nodes.at(-1)!)}
                  </span>
                  <span className="links">
                    {row.nodes.map((n, j) => {
                      const handle = handles.get(n)!
                      return (
                        <span key={handle}>
                          {j > 0 && <span className="where"> › </span>}
                          <button
                            className={`${nameClass(n.fn.name)}${picked.includes(handle) ? ' on' : ''}`}
                            title={`#${handle} ${place(n.fn)}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              pick(handle, e)
                            }}>
                            {n.fn.name}
                          </button>
                          {given[j] && <span className="args">({given[j]})</span>}
                        </span>
                      )
                    })}
                  </span>
                  {row.counted > 0 && <span className="tag">+{row.counted} counted</span>}
                </div>
                <Bar start={head.t} length={head.dur} total={total} kind="call" cursor={cursor} />
                <div className="ms">{head.dur}ms</div>
              </div>
            )
          }
          const { node } = row
          return (
            <div
              className={`row call${row.match ? ' match' : ''}${picked.includes(row.handle) ? ' picked' : ''}${running(node.t, node.dur) ? ' now' : ''}${outside(node.t, node.dur) ? ' out' : ''}`}
              key={i}
              data-handle={row.handle}
              onClick={(e) => pick(row.handle, e)}
              onMouseDown={noSelect}
              aria-selected={picked.includes(row.handle)}>
              <div className="text" style={pad(row.depth)}>
                {row.refold ? (
                  <button
                    className="toggle"
                    onClick={(e) => {
                      e.stopPropagation()
                      fold(node, true)
                    }}
                    aria-label="Fold these calls onto one line"
                    title={`Fold these ${row.refold} calls back onto one line`}>
                    ▾
                  </button>
                ) : (
                  <button
                    className="toggle"
                    disabled={!row.foldable}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggle(node, row.open)
                    }}
                    aria-label={row.open ? 'Collapse' : 'Expand'}>
                    {row.foldable ? (row.open ? '▾' : '▸') : '·'}
                  </button>
                )}
                <span className="handle">#{row.handle}</span>
                <span className={nameClass(node.fn.name)} title={nameTitle(node.fn.name)}>
                  {node.fn.name}
                </span>
                <span className="where">{place(node.fn)}</span>
                <span className="args">({inner(node.args)})</span>
                {node.err !== undefined ? <span className="err">✗ {node.err}</span> : node.ret !== undefined && node.ret !== 'undefined' && <span className="ret">→ {node.ret}</span>}
                {node.async && <span className="tag">async</span>}
                {node.late && <span className="tag">after parent returned</span>}
                {node.open && <span className="tag">still running</span>}
                {row.foldable && !row.open && <span className="tag">{(node.hiddenCalls ?? 0) + node.children.length} inside</span>}
              </div>
              <Bar start={node.t} length={node.dur} total={total} kind={node.err !== undefined ? 'err' : 'call'} cursor={cursor} />
              <div className="ms">{node.dur}ms</div>
            </div>
          )
        })}
      </div>
    </>
  )
}

/** Where a call sits in the trace's duration: offset from the left, width for how long it took. The scrubbed moment is a line across it. */
function Bar({ start, length, total, kind, cursor }: { start: number; length: number; total: number; kind: 'call' | 'io' | 'err'; cursor: number | null }) {
  const left = Math.min((start / total) * 100, 99.5)
  const width = Math.max((length / total) * 100, 0.5)
  return (
    <div className="bar">
      <span className={kind} style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }} />
      {cursor !== null && <i style={{ left: `${(cursor / total) * 100}%` }} />}
    </div>
  )
}
