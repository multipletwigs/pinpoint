import { useEffect, useMemo, useState, type DragEvent } from 'react'
import type { Edge, Hidden, TraceNode, TraceRecord } from 'pinpoint-cli/types'

interface Loaded {
  name: string
  records: TraceRecord[]
}

/** One line of the tree as drawn: a call, an outgoing request, a group of hidden calls, or a count. */
type Row =
  | { kind: 'call'; node: TraceNode; depth: number; handle: number; open: boolean; foldable: boolean; match: boolean }
  | { kind: 'edge'; edge: Edge; depth: number }
  | { kind: 'hidden'; group: Hidden; depth: number; match: boolean }
  | { kind: 'more'; text: string; depth: number }

function parse(text: string): TraceRecord[] {
  const records: TraceRecord[] = []
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line) as TraceRecord)
    } catch {
      throw new Error(`line ${i + 1} is not JSON`)
    }
  }
  if (!records.length) throw new Error('the file has no traces')
  return records
}

/** `file:line`; empty for the startup root, which is not a function in a file. */
const place = (fn: { file: string; line: number }) => (fn.file ? `${fn.file}:${fn.line}` : '')
const title = (r: TraceRecord) => (r.app ? `${r.app} · ` : '') + (r.inbound ? `${r.inbound.method} ${r.inbound.url}` : r.startup ? '[startup]' : `[background] ${r.tree.fn.name}`)
const inner = (s: string) => (s.startsWith('[') ? s.slice(1, -1) : s)
const span = (n: TraceNode): number => n.children.reduce((end, c) => Math.max(end, span(c)), n.t + n.dur)
const hasSignal = (n: TraceNode): boolean => n.err !== undefined || !!n.edges?.length || n.children.some(hasSignal)
const named = (fn: { name: string; file: string; line: number }, query: string) =>
  query !== '' && `${fn.name} ${fn.file}:${fn.line}`.toLowerCase().includes(query)
const sample = (x: { args: string; ret: string }) => `(${inner(x.args)})${x.ret === 'undefined' ? '' : ` → ${x.ret}`}`

/** Does this call, or anything written under it, match the filter? */
function matchesBelow(n: TraceNode, query: string): boolean {
  return named(n.fn, query) || !!n.hidden?.some((h) => named(h.fn, query)) || n.children.some((c) => matchesBelow(c, query))
}

/**
 * Flattens a trace into the rows to draw. A call is open if the user said so; otherwise if it is
 * near the top, leads to I/O or an error, or (with a filter) has a match under it.
 */
function layout(tree: TraceNode, toggled: Map<TraceNode, boolean>, query: string): Row[] {
  const rows: Row[] = []
  let handle = 0
  const visit = (node: TraceNode, depth: number, visible: boolean) => {
    const mine = ++handle
    const foldable = node.children.length > 0 || !!node.hidden?.length
    const byDefault = query ? node.children.some((c) => matchesBelow(c, query)) || !!node.hidden?.some((h) => named(h.fn, query)) : depth < 2 || hasSignal(node)
    const open = toggled.get(node) ?? byDefault
    if (visible) {
      rows.push({ kind: 'call', node, depth, handle: mine, open, foldable, match: named(node.fn, query) })
      for (const edge of node.edges ?? []) rows.push({ kind: 'edge', edge, depth: depth + 1 })
    }
    for (const child of node.children) visit(child, depth + 1, visible && open)
    if (visible && open && node.hidden) {
      let direct = 0
      for (const group of node.hidden) {
        direct += group.calls
        rows.push({ kind: 'hidden', group, depth: depth + 1, match: named(group.fn, query) })
      }
      const deeper = (node.hiddenCalls ?? direct) - direct
      if (deeper > 0) rows.push({ kind: 'more', text: `+${deeper} quick calls inside those`, depth: depth + 1 })
    }
  }
  visit(tree, 0, true)
  return rows
}

function Tree({ record, query, call }: { record: TraceRecord; query: string; call?: number }) {
  const [toggled, setToggled] = useState(() => new Map<TraceNode, boolean>())
  // `call` is a handle (#n) from the page address, so a link can open one call's input and output.
  const [picked, setPicked] = useState<TraceNode | null>(() => {
    let found: TraceNode | null = null
    let handle = 0
    const find = (n: TraceNode) => {
      if (++handle === call) found = n
      n.children.forEach(find)
    }
    find(record.tree)
    return found
  })
  const rows = useMemo(() => layout(record.tree, toggled, query), [record, toggled, query])
  const total = useMemo(() => Math.max(span(record.tree), 0.01), [record])
  const toggle = (node: TraceNode, open: boolean) => setToggled((old) => new Map(old).set(node, !open))
  const pad = (depth: number) => ({ paddingLeft: depth * 16 })

  return (
    <>
    {picked && (
      <div className="io">
        <div>
          <b>{picked.fn.name}</b>{' '}
          <span className="where">
            {place(picked.fn)} · started +{picked.t}ms · took {picked.dur}ms
          </span>
        </div>
        <div className="where">Input</div>
        <pre>{inner(picked.args) || '(none)'}</pre>
        <div className="where">{picked.err !== undefined ? 'Threw' : 'Output'}</div>
        <pre className={picked.err !== undefined ? 'err' : ''}>{picked.err ?? picked.ret ?? 'undefined'}</pre>
      </div>
    )}
    <div className="tree">
      {rows.map((row, i) => {
        if (row.kind === 'edge') {
          const end = row.edge.tEnd ?? row.edge.tHeaders
          return (
            <div className="row edge" key={i}>
              <div className="text" style={pad(row.depth)}>
                ⇢ {row.edge.method} {row.edge.url} → <span className={row.edge.error ? 'err' : ''}>{row.edge.error ?? row.edge.status ?? '?'}</span>
              </div>
              <Bar start={row.edge.t0} length={end === undefined ? 0 : end - row.edge.t0} total={total} kind="io" />
              <div className="ms">{end === undefined ? '' : `${(end - row.edge.t0).toFixed(2)}ms`}</div>
            </div>
          )
        }
        if (row.kind === 'hidden') {
          const { group } = row
          return (
            <div className={row.match ? 'row hidden match' : 'row hidden'} key={i}>
              <div className="text" style={pad(row.depth)}>
                <span className="toggle" />
                <span className="tag">×{group.calls}</span>
                <span className="name">{group.fn.name}</span>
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
        if (row.kind === 'more') {
          return (
            <div className="row hidden" key={i}>
              <div className="text where" style={pad(row.depth)}>
                <span className="toggle" />
                {row.text}
              </div>
            </div>
          )
        }
        const { node } = row
        return (
          <div className={`row call${row.match ? ' match' : ''}${picked === node ? ' picked' : ''}`} key={i} onClick={() => setPicked(node)}>
            <div className="text" style={pad(row.depth)}>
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
              <span className="handle" title={`pinpoint show --under ${row.handle}`}>
                #{row.handle}
              </span>
              <span className="name">{node.fn.name}</span>
              <span className="where">
                {place(node.fn)}
              </span>
              <span className="args">({inner(node.args)})</span>
              {node.err !== undefined ? <span className="err">✗ {node.err}</span> : node.ret !== undefined && node.ret !== 'undefined' && <span className="ret">→ {node.ret}</span>}
              {node.async && <span className="tag">async</span>}
              {node.late && <span className="tag">after parent returned</span>}
              {node.open && <span className="tag">still running</span>}
              {row.foldable && !row.open && <span className="tag">{(node.hiddenCalls ?? 0) + node.children.length} inside</span>}
            </div>
            <Bar start={node.t} length={node.dur} total={total} kind={node.err !== undefined ? 'err' : 'call'} />
            <div className="ms">{node.dur}ms</div>
          </div>
        )
      })}
    </div>
    </>
  )
}

/** Where a call sits in the trace's duration: offset from the left, width for how long it took. */
function Bar({ start, length, total, kind }: { start: number; length: number; total: number; kind: 'call' | 'io' | 'err' }) {
  const left = Math.min((start / total) * 100, 99.5)
  const width = Math.max((length / total) * 100, 0.5)
  return (
    <div className="bar">
      <span className={kind} style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }} />
    </div>
  )
}

export default function App() {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [selected, setSelected] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const load = (name: string, text: string) => {
    try {
      const records = parse(text)
      setLoaded({ name, records })
      setSelected(records.length - 1)
      setError(null)
    } catch (e) {
      setError(`Could not read ${name}: ${(e as Error).message}`)
    }
  }
  const open = async (file: File | undefined) => {
    if (file) load(file.name, await file.text())
  }
  const drop = (e: DragEvent) => {
    e.preventDefault()
    void open(e.dataTransfer.files[0])
  }

  // ?file=/traces.jsonl&trace=3&call=7 loads a file served next to the page and opens trace 3, call #7.
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const file = params.get('file')
    if (!file) return
    const pick = Number(params.get('trace'))
    fetch(file)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((text) => {
        load(file, text)
        if (pick >= 1) setSelected(pick - 1)
      })
      .catch((e: Error) => setError(`Could not load ${file}: ${e.message}`))
  }, [])

  const record = loaded?.records[selected]
  const needle = query.trim().toLowerCase()

  return (
    <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      <header>
        <h1>Pinpoint</h1>
        <label className="pick">
          Open trace file
          <input type="file" accept=".jsonl" onChange={(e) => void open(e.target.files?.[0])} />
        </label>
        {loaded && <span className="where">{loaded.name}</span>}
        {loaded && <input className="filter" type="search" placeholder="Filter by function or file" value={query} onChange={(e) => setQuery(e.target.value)} />}
      </header>
      {error && <p className="err">{error}</p>}
      {!loaded && !error && <p className="empty">Open or drop a .jsonl file written by `pinpoint run`.</p>}
      {loaded && record && (
        <main>
          <nav>
            {loaded.records.map((r, i) => (
              <button key={i} className={i === selected ? 'item on' : 'item'} onClick={() => setSelected(i)}>
                <span className="name">
                  <span className="where">{i + 1}</span> {title(r)} {r.status !== undefined && <span className={r.status >= 400 ? 'err' : 'where'}>→ {r.status}</span>}
                </span>
                <span className="where">
                  {r.kept ?? r.calls}/{r.calls} calls · {+span(r.tree).toFixed(2)}ms{r.detail && ` · ${r.detail}`}
                </span>
              </button>
            ))}
          </nav>
          <section>
            <h2>
              {title(record)} {record.status !== undefined && `→ ${record.status}`}
            </h2>
            <p className="where">
              {record.kept ?? record.calls} of {record.calls} calls written in full · {+span(record.tree).toFixed(2)}ms · {record.wall}
              {record.detail && ` · ${record.detail}`}
            </p>
            <Tree key={selected} record={record} query={needle} call={Number(new URLSearchParams(location.search).get('call')) || undefined} />
          </section>
        </main>
      )}
    </div>
  )
}
