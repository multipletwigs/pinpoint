import { useState, type DragEvent } from 'react'
import type { Edge, TraceNode, TraceRecord } from '@human/traces/types'

interface Loaded {
  name: string
  records: TraceRecord[]
}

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

const title = (r: TraceRecord) => (r.inbound ? `${r.inbound.method} ${r.inbound.url}` : r.tree.fn.name)
const inner = (s: string) => (s.startsWith('[') ? s.slice(1, -1) : s)
const hasSignal = (n: TraceNode): boolean => n.err !== undefined || !!n.edges?.length || n.children.some(hasSignal)

function EdgeRow({ edge }: { edge: Edge }) {
  const end = edge.tEnd ?? edge.tHeaders
  return (
    <div className="edge">
      ⇢ {edge.method} {edge.url} →{' '}
      <span className={edge.error ? 'err' : ''}>{edge.error ?? edge.status ?? '?'}</span>
      <span className="time">
        +{edge.t0}ms{end !== undefined && ` ${(end - edge.t0).toFixed(2)}ms`}
      </span>
    </div>
  )
}

function Node({ node, depth }: { node: TraceNode; depth: number }) {
  // Open by default along paths that reach I/O or an error, and for the first two levels.
  const [open, setOpen] = useState(() => depth < 2 || hasSignal(node))
  const foldable = node.children.length > 0
  return (
    <li>
      <div className="call">
        <button className="toggle" disabled={!foldable} onClick={() => setOpen(!open)} aria-label={open ? 'Collapse' : 'Expand'}>
          {foldable ? (open ? '▾' : '▸') : '·'}
        </button>
        <span className="name">{node.fn.name}</span>
        <span className="where">
          {node.fn.file}:{node.fn.line}
        </span>
        <span className="args">({inner(node.args)})</span>
        {node.err !== undefined ? <span className="err">✗ {node.err}</span> : node.ret !== undefined && node.ret !== 'undefined' && <span className="ret">→ {node.ret}</span>}
        <span className="time">
          +{node.t}ms {node.dur}ms
        </span>
        {node.async && <span className="tag">async</span>}
        {node.late && <span className="tag">after parent returned</span>}
        {node.open && <span className="tag">still running</span>}
        {foldable && !open && <span className="tag">{node.children.length} inside</span>}
      </div>
      {node.edges?.map((edge, i) => <EdgeRow key={i} edge={edge} />)}
      {open && foldable && (
        <ul>
          {node.children.map((child, i) => (
            <Node key={i} node={child} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  )
}

export default function App() {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [selected, setSelected] = useState(0)
  const [error, setError] = useState<string | null>(null)

  const open = async (file: File | undefined) => {
    if (!file) return
    try {
      const records = parse(await file.text())
      setLoaded({ name: file.name, records })
      setSelected(records.length - 1)
      setError(null)
    } catch (e) {
      setError(`Could not read ${file.name}: ${(e as Error).message}`)
    }
  }
  const drop = (e: DragEvent) => {
    e.preventDefault()
    void open(e.dataTransfer.files[0])
  }
  const record = loaded?.records[selected]

  return (
    <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      <header>
        <h1>traces</h1>
        <label className="pick">
          Open trace file
          <input type="file" accept=".jsonl" onChange={(e) => void open(e.target.files?.[0])} />
        </label>
        {loaded && <span className="where">{loaded.name}</span>}
      </header>
      {error && <p className="err">{error}</p>}
      {!loaded && !error && <p className="empty">Open or drop a .jsonl file written by `traces run`.</p>}
      {loaded && record && (
        <main>
          <nav>
            {loaded.records.map((r, i) => (
              <button key={i} className={i === selected ? 'row on' : 'row'} onClick={() => setSelected(i)}>
                <span className="name">{title(r)}</span>
                <span className="where">
                  {r.status ?? ''} · {r.calls} calls · {r.tree.dur}ms
                </span>
              </button>
            ))}
          </nav>
          <section>
            <h2>
              {title(record)} {record.status !== undefined && `→ ${record.status}`}
            </h2>
            <p className="where">
              {record.calls} calls · {record.wall}
            </p>
            <ul className="tree" key={selected}>
              <Node node={record.tree} depth={0} />
            </ul>
          </section>
        </main>
      )}
    </div>
  )
}
