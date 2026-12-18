import { createRequire, SourceMap, type SourceMapPayload } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type TS from "typescript";
import { readInlineMap, shiftMappings, writeInlineMap, type InlineMap, type InsertsByLine, type RawSourceMap } from "./sourcemap.ts";
import type { Site } from "./types.ts";

export interface TransformOptions {
  /** Absolute directory. Only functions whose original source is under it are instrumented. */
  root: string;
  /** Id given to the first site of this file; the rest follow in order. */
  firstId: number;
}

export interface TransformResult {
  code: string;
  /** Sites created for this file. `sites[i]` has id `firstId + i`. */
  sites: Site[];
  skipped: Record<string, number>;
  unmapped: number;
}

/**
 * One insertion: `before`, then the site's id if `site` is not -1, then `after`, placed at
 * offset `pos` (which is on 0-based `line`, `column`) of the source without its inline map.
 */
export type PlanEdit = [pos: number, line: number, column: number, before: string, site: number, after: string];

/** Everything needed to rewrite one exact source text, with no parser. Plain JSON, so it can be cached. */
export interface Plan {
  sites: Site[];
  /** In the order they are applied. */
  edits: PlanEdit[];
  skipped: Record<string, number>;
  unmapped: number;
}

// The TypeScript parser is by far the most expensive thing the recorder loads, and a cached plan
// does not need it. It is loaded on the first call to plan(), with require: importing it would
// also make Node scan the 9 MB file for export names.
let ts: typeof TS;
const loadParser = (): void => {
  ts ??= createRequire(import.meta.url)("typescript") as typeof TS;
};

type WrappedFn = TS.FunctionDeclaration | TS.FunctionExpression | TS.MethodDeclaration | TS.ArrowFunction;
type Kind = "fn" | "arrow" | "generator" | "asyncGenerator" | "constructor" | "accessor";

const isAsyncFn = (n: WrappedFn): boolean => n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;

const CATCH = "}catch(__te){__t.th(__tc,__te);throw __te}finally{__t.ex(__tc)}";
const CATCH_ASYNC = "}catch(__te){__t.th(__tc,__te);throw __te}finally{__t.ea(__tc)}";
const CATCH_GENERATOR = "}catch(__te){__t.th(__tc,__te);throw __te}finally{__t.gx(__tc)}";

const textOf = (name: TS.Node | undefined): string | undefined =>
  name && "text" in name && typeof name.text === "string" ? name.text : undefined;

const boundNames = (binding: TS.BindingName, out: string[]): string[] => {
  if (ts.isIdentifier(binding)) out.push(binding.text);
  else for (const el of binding.elements) if (!ts.isOmittedExpression(el)) boundNames(el.name, out);
  return out;
};

const calleeName = (callee: TS.Expression): string =>
  ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "call";

const isWrappable = (n: TS.Node): n is WrappedFn =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n);

const enclosingFnName = (n: TS.Node): string | null => {
  for (let p = n.parent; p; p = p.parent) if (isWrappable(p)) return nameOf(p);
  return null;
};

/** Parent of `n`, looking through wrappers that do not change the value: `(f)`, `f as T`, `f satisfies T`, `f!`. */
const valueParent = (n: TS.Node): { parent: TS.Node; child: TS.Node } => {
  let child = n;
  let parent = n.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent)) {
    child = parent;
    parent = parent.parent;
  }
  return { parent, child };
};

/**
 * A name for a generator passed straight to a call, the way Effect code is written:
 * `Effect.fn("charge")(function* …)` is "charge", and `const main = Effect.gen(function* …)`,
 * with or without `.pipe(…)` after it, is "main".
 */
function generatorName(call: TS.CallExpression, n: WrappedFn): string | null {
  if (ts.isCallExpression(call.expression)) {
    const label = call.expression.arguments[0];
    if (label && ts.isStringLiteral(label)) return label.text;
  }
  let value: TS.Node = call;
  for (;;) {
    const { parent, child } = valueParent(value);
    if (ts.isPropertyAccessExpression(parent) && parent.expression === child && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
      value = parent.parent;
      continue;
    }
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) return textOf(parent.name) ?? null;
    if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === child)) {
      const outer = enclosingFnName(n);
      return outer ? `${outer}()→` : null;
    }
    // An unnamed `Effect.gen(function* …)` block is named after the nearest named function around it: "outer.gen".
    if (calleeName(call.expression) === "gen") {
      for (let p = n.parent; p; p = p.parent) {
        if (!isWrappable(p)) continue;
        const outer = nameOf(p);
        if (outer !== "<anon>" && !outer.endsWith("→")) return `${outer}.gen`;
      }
    }
    return null;
  }
}

function nameOf(n: WrappedFn): string {
  const own = textOf(n.name);
  if (own !== undefined) return own;
  const { parent: p, child } = valueParent(n);
  if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === "__name") {
    const given = p.arguments[1];
    if (given && ts.isStringLiteral(given)) return given.text;
  }
  if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) {
    const prop = textOf(p.name);
    if (prop !== undefined) return prop;
  }
  if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === child)) {
    const outer = enclosingFnName(n);
    if (outer) return `${outer}()→`;
  }
  if (ts.isCallExpression(p) && "asteriskToken" in n && n.asteriskToken) {
    const given = generatorName(p, n);
    if (given) return given;
  }
  if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
    const first = p.arguments?.[0];
    const hint = first && ts.isStringLiteral(first) && first !== child ? `(${JSON.stringify(first.text)})` : "";
    return `${calleeName(p.expression)}${hint}→`;
  }
  return "<anon>";
}

const kindOf = (n: TS.Node): Kind | null => {
  if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n))
    return !n.body ? null : n.asteriskToken ? (isAsyncFn(n) ? "asyncGenerator" : "generator") : "fn";
  if (ts.isArrowFunction(n)) return "arrow";
  if (ts.isConstructorDeclaration(n)) return n.body ? "constructor" : null;
  if (ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) return n.body ? "accessor" : null;
  return null;
};

const NONE = 0;
const PLAIN = 1;
const GENERATOR = 2;

const isDirective = (s: TS.Statement): boolean => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression);

const scriptKindOf = (file: string, compiled: boolean): TS.ScriptKind => {
  if (/\.[mc]?tsx$/.test(file)) return compiled ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return compiled || /\.[mc]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
};

interface Edit {
  pos: number;
  before: string;
  site: number;
  after: string;
  /** Opens a wrapper (as opposed to closing one). */
  pre: boolean;
  depth: number;
}

/**
 * Works out how to rewrite every plain and arrow function in `src` so it reports its entry, return
 * value and exit to the global `__t`. Pure: the same input gives the same plan.
 *
 * `src` may be JavaScript compiled by another loader (with an inline source map, which is used for
 * labels), a bundle whose source map is a file of its own (passed as `external`; only functions
 * that map to a file under `root` are rewritten, so the bundler's and its packages' code is left
 * alone), or source as written, TypeScript included (labels come from the file's own lines).
 * No inserted text contains a newline, so line numbers never move.
 */
export function plan(src: string, file: string, root: string, external?: RawSourceMap, preInline?: InlineMap | null): Plan {
  loadParser();
  const inline = preInline === undefined ? readInlineMap(src) : preInline;
  const body = inline ? src.slice(0, inline.index) : src;
  const payload = inline?.payload ?? external;
  const map = payload ? new SourceMap(payload as unknown as SourceMapPayload) : null;
  const sf = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true, scriptKindOf(file, payload !== undefined));

  /** The file a map's source names, or null when it names none (a bundler's own module, a URL). */
  const resolveSource = (source: string): string | null => {
    const sourceRoot = payload?.sourceRoot;
    const withRoot = sourceRoot ? `${sourceRoot.replace(/\/$/, "")}/${source}` : source;
    if (withRoot.startsWith("file://")) {
      try {
        return fileURLToPath(withRoot);
      } catch {
        return null;
      }
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(withRoot)) return null;
    return path.isAbsolute(withRoot) ? withRoot : path.resolve(path.dirname(file), withRoot);
  };

  const siteOf = (n: WrappedFn): Site | null => {
    const { line, character } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    let origFile = file;
    let origLine = line + 1;
    if (map) {
      const entry = map.findEntry(line, character);
      if (!("originalSource" in entry) || entry.originalSource === undefined || entry.generatedLine !== line) return null;
      const resolved = resolveSource(entry.originalSource);
      if (resolved === null) return null;
      origFile = resolved;
      origLine = entry.originalLine + 1;
    }
    if (origFile.includes(`${path.sep}node_modules${path.sep}`) || !origFile.startsWith(root + path.sep)) return null;
    return { file: path.relative(root, origFile), line: origLine, name: nameOf(n) };
  };

  const sites: Site[] = [];
  // No prototype: one of the kinds is "constructor", which a plain object already has.
  const skipped = Object.create(null) as Record<string, number>;
  let unmapped = 0;
  const edits: Edit[] = [];
  const add = (pos: number, before: string, pre: boolean, depth: number, site = -1, after = "") => edits.push({ pos, before, site, after, pre, depth });
  /**
   * One entry per enclosing function: NONE when it is not instrumented, otherwise `__tc` is in
   * scope for its returns, and for its yields when it is a GENERATOR.
   */
  const fnStack: number[] = [];

  /**
   * A generator stays a generator: its body reports its start, its end, and each time it hands
   * control to whatever is driving it (`su`, just before a yield) and gets it back (`re`).
   */
  const wrapGenerator = (n: WrappedFn, site: number, depth: number) => {
    const b = n.body as TS.Block;
    let directives = 0;
    while (directives < b.statements.length && isDirective(b.statements[directives]!)) directives++;
    const start = directives ? b.statements[directives - 1]!.end : b.getStart(sf) + 1;
    const end = b.end - 1;
    if (start === end) add(end, "const __tc=__t.gn(", true, depth, site, `,arguments);try{${CATCH_GENERATOR}`);
    else {
      add(start, "const __tc=__t.gn(", true, depth, site, ",arguments);try{");
      add(end, CATCH_GENERATOR, false, depth);
    }
  };

  const wrap = (n: WrappedFn, kind: "fn" | "arrow", site: number, depth: number) => {
    const isAsync = isAsyncFn(n);
    const args = kind === "arrow" ? `[${n.parameters.flatMap((p) => boundNames(p.name, [])).join(",")}]` : "arguments";
    const b = n.body!;
    if (ts.isBlock(b)) {
      let directives = 0;
      while (directives < b.statements.length && isDirective(b.statements[directives]!)) directives++;
      const start = directives ? b.statements[directives - 1]!.end : b.getStart(sf) + 1;
      const end = b.end - 1;
      const [open, rest, suf] = isAsync
        ? ["return __t.ca(", `,${args},async(__tc)=>{try{`, `${CATCH_ASYNC}})`]
        : ["const __tc=__t.en(", `,${args});try{`, CATCH];
      if (start === end) add(end, open, true, depth, site, rest + suf);
      else {
        add(start, open, true, depth, site, rest);
        add(end, suf, false, depth);
      }
    } else {
      const [open, rest, suf] = isAsync
        ? ["__t.ca(", `,${args},async(__tc)=>{try{return __t.rv(__tc,(`, `))${CATCH_ASYNC}})`]
        : ["{const __tc=__t.en(", `,${args});try{return __t.rv(__tc,(`, `))${CATCH}}`];
      add(b.getStart(sf), open, true, depth, site, rest);
      add(b.end, suf, false, depth);
    }
  };

  const SK = ts.SyntaxKind;
  let depth = 0;
  const walk = (n: TS.Node): void => {
    const k = n.kind;
    // Skip pure type-only / import subtrees that cannot contain executable functions, returns, or yields.
    if (
      k === SK.InterfaceDeclaration ||
      k === SK.TypeAliasDeclaration ||
      k === SK.ImportDeclaration ||
      k === SK.TypeLiteral ||
      k === SK.TypeReference ||
      k === SK.FunctionType ||
      k === SK.ConstructorType ||
      k === SK.UnionType ||
      k === SK.IntersectionType ||
      k === SK.TupleType ||
      k === SK.MappedType ||
      k === SK.ConditionalType ||
      k === SK.IndexedAccessType ||
      k === SK.TypeQuery ||
      k === SK.TypeOperator
    ) {
      return;
    }
    let pushed = false;
    if (k === SK.FunctionDeclaration || k === SK.FunctionExpression || k === SK.MethodDeclaration || k === SK.ArrowFunction) {
      const kind = kindOf(n);
      if (kind === "fn" || kind === "arrow" || kind === "generator") {
        const fn = n as WrappedFn;
        const site = siteOf(fn);
        fnStack.push(site === null ? NONE : kind === "generator" ? GENERATOR : PLAIN);
        pushed = true;
        if (!site) unmapped++;
        else if (kind === "generator") wrapGenerator(fn, sites.push(site) - 1, depth);
        else wrap(fn, kind, sites.push(site) - 1, depth);
      } else {
        if (kind) skipped[kind] = (skipped[kind] ?? 0) + 1;
        fnStack.push(NONE);
        pushed = true;
      }
    } else if (k === SK.Constructor || k === SK.GetAccessor || k === SK.SetAccessor) {
      const kind = kindOf(n);
      if (kind) skipped[kind] = (skipped[kind] ?? 0) + 1;
      fnStack.push(NONE);
      pushed = true;
    } else if (fnStack.length) {
      const enclosing = fnStack[fnStack.length - 1]!;
      if (enclosing) {
        if (k === SK.ReturnStatement) {
          const ret = n as TS.ReturnStatement;
          if (ret.expression) {
            // Compact code writes `return(x)` or `return"x"`: the wrapper must not join onto the keyword.
            const at = ret.expression.getStart(sf);
            add(at, /\s/.test(src[at - 1] ?? " ") ? "__t.rv(__tc,(" : " __t.rv(__tc,(", true, depth);
            add(ret.expression.end, "))", false, depth);
          }
        } else if (enclosing === GENERATOR) {
          if (k === SK.YieldExpression) {
            const y = n as TS.YieldExpression;
            // `yield x` becomes `__t.re(__tc,(yield __t.su(__tc,(x))))`; `yield* x` the same with `sd` for `su`.
            add(y.getStart(sf), "__t.re(__tc,(", true, depth);
            if (y.expression) {
              add(y.expression.getStart(sf), y.asteriskToken ? " __t.sd(__tc,(" : " __t.su(__tc,(", true, depth);
              add(y.end, "))))", false, depth);
            } else add(y.end, " __t.su(__tc)))", false, depth);
          } else if (k === SK.CatchClause) {
            // A generator resumed with `throw()` or `return()` lands in a catch or finally block, not after its yield.
            add((n as TS.CatchClause).block.getStart(sf) + 1, "__t.re(__tc);", true, depth);
          } else if (k === SK.TryStatement && (n as TS.TryStatement).finallyBlock) {
            add((n as TS.TryStatement).finallyBlock!.getStart(sf) + 1, "__t.re(__tc);", true, depth);
          }
        }
      }
    }
    depth++;
    ts.forEachChild(n, walk);
    depth--;
    if (pushed) fnStack.pop();
  };
  walk(sf);

  // At one position: closers before openers; outer openers first, inner closers first.
  edits.sort((a, b) => a.pos - b.pos || (a.pre === b.pre ? (a.pre ? a.depth - b.depth : b.depth - a.depth) : a.pre ? 1 : -1));
  return {
    sites,
    edits: edits.map((e): PlanEdit => {
      const { line, character } = sf.getLineAndCharacterOfPosition(e.pos);
      return [e.pos, line, character, e.before, e.site, e.after];
    }),
    skipped,
    unmapped,
  };
}

/**
 * Rewrites `src` by a plan made for exactly this text. `plan.sites[i]` gets id `firstId + i`.
 * If `src` carries an inline source map, its columns are moved to match the insertions.
 */
export function apply(src: string, { edits }: Plan, firstId: number, preInline?: InlineMap | null): string {
  if (!edits.length) return src;
  const inline = preInline === undefined ? readInlineMap(src) : preInline;
  const body = inline ? src.slice(0, inline.index) : src;
  let code = "";
  let last = 0;
  const inserts: InsertsByLine = new Map();
  for (const [pos, line, column, before, site, after] of edits) {
    const text = site === -1 ? before : `${before}${firstId + site}${after}`;
    code += body.slice(last, pos) + text;
    last = pos;
    if (inline) {
      const list = inserts.get(line);
      if (list) list.push([column, text.length]);
      else inserts.set(line, [[column, text.length]]);
    }
  }
  code += body.slice(last);
  if (inline) code += writeInlineMap({ ...inline.payload, mappings: shiftMappings(inline.payload.mappings, inserts) });
  return code;
}

/** plan() then apply(), for callers that do not cache. */
export function transform(src: string, file: string, options: TransformOptions): TransformResult {
  const inline = readInlineMap(src);
  const p = plan(src, file, options.root, undefined, inline);
  return { code: apply(src, p, options.firstId, inline), sites: p.sites, skipped: p.skipped, unmapped: p.unmapped };
}
