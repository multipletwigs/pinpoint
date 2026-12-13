import { SourceMap, type SourceMapPayload } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readInlineMap, shiftMappings, writeInlineMap, type InsertsByLine } from "./sourcemap.ts";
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

type WrappedFn = ts.FunctionDeclaration | ts.FunctionExpression | ts.MethodDeclaration | ts.ArrowFunction;
type Kind = "fn" | "arrow" | "generator" | "constructor" | "accessor";

const CATCH = "}catch(__te){__t.th(__tc,__te);throw __te}finally{__t.ex(__tc)}";
const CATCH_ASYNC = "}catch(__te){__t.th(__tc,__te);throw __te}finally{__t.ea(__tc)}";

const textOf = (name: ts.Node | undefined): string | undefined =>
  name && "text" in name && typeof name.text === "string" ? name.text : undefined;

const boundNames = (binding: ts.BindingName, out: string[]): string[] => {
  if (ts.isIdentifier(binding)) out.push(binding.text);
  else for (const el of binding.elements) if (!ts.isOmittedExpression(el)) boundNames(el.name, out);
  return out;
};

const calleeName = (callee: ts.Expression): string =>
  ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "call";

const isWrappable = (n: ts.Node): n is WrappedFn =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n);

const enclosingFnName = (n: ts.Node): string | null => {
  for (let p = n.parent; p; p = p.parent) if (isWrappable(p)) return nameOf(p);
  return null;
};

/** Parent of `n`, looking through wrappers that do not change the value: `(f)`, `f as T`, `f satisfies T`, `f!`. */
const valueParent = (n: ts.Node): { parent: ts.Node; child: ts.Node } => {
  let child = n;
  let parent = n.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent)) {
    child = parent;
    parent = parent.parent;
  }
  return { parent, child };
};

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
  if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
    const first = p.arguments?.[0];
    const hint = first && ts.isStringLiteral(first) && first !== child ? `(${JSON.stringify(first.text)})` : "";
    return `${calleeName(p.expression)}${hint}→`;
  }
  return "<anon>";
}

const kindOf = (n: ts.Node): Kind | null => {
  if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n))
    return !n.body ? null : n.asteriskToken ? "generator" : "fn";
  if (ts.isArrowFunction(n)) return "arrow";
  if (ts.isConstructorDeclaration(n)) return n.body ? "constructor" : null;
  if (ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) return n.body ? "accessor" : null;
  return null;
};

const isFunctionLike = (n: ts.Node): boolean =>
  ts.isFunctionLike(n) && !ts.isFunctionTypeNode(n) && !ts.isConstructorTypeNode(n);

const isDirective = (s: ts.Statement): boolean => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression);

const scriptKindOf = (file: string, compiled: boolean): ts.ScriptKind => {
  if (/\.[mc]?tsx$/.test(file)) return compiled ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return compiled || /\.[mc]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
};

interface Edit {
  pos: number;
  text: string;
  /** Opens a wrapper (as opposed to closing one). */
  pre: boolean;
  depth: number;
}

/**
 * Rewrites every plain and arrow function in `src` so it reports its entry, return value and exit
 * to the global `__t`. Pure: the same input gives the same output, and nothing is recorded here.
 *
 * `src` may be JavaScript compiled by another loader (with an inline source map, which is used for
 * labels and rebuilt for the new columns) or source as written, TypeScript included (labels come
 * from the file's own lines). No inserted text contains a newline, so line numbers never move.
 */
export function transform(src: string, file: string, options: TransformOptions): TransformResult {
  const { root } = options;
  const inline = readInlineMap(src);
  const body = inline ? src.slice(0, inline.index) : src;
  const map = inline ? new SourceMap(inline.payload as unknown as SourceMapPayload) : null;
  const sf = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true, scriptKindOf(file, inline !== null));

  const resolveSource = (source: string): string => {
    const sourceRoot = inline?.payload.sourceRoot;
    const withRoot = sourceRoot ? `${sourceRoot.replace(/\/$/, "")}/${source}` : source;
    if (withRoot.startsWith("file://")) return fileURLToPath(withRoot);
    return path.isAbsolute(withRoot) ? withRoot : path.resolve(path.dirname(file), withRoot);
  };

  const siteOf = (n: WrappedFn): Site | null => {
    const { line, character } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    let origFile = file;
    let origLine = line + 1;
    if (map) {
      const entry = map.findEntry(line, character);
      if (!("originalSource" in entry) || entry.originalSource === undefined || entry.generatedLine !== line) return null;
      origFile = resolveSource(entry.originalSource);
      origLine = entry.originalLine + 1;
    }
    if (origFile.includes(`${path.sep}node_modules${path.sep}`) || !origFile.startsWith(root + path.sep)) return null;
    return { file: path.relative(root, origFile), line: origLine, name: nameOf(n) };
  };

  const sites: Site[] = [];
  const skipped: Record<string, number> = {};
  let unmapped = 0;
  const edits: Edit[] = [];
  const add = (pos: number, text: string, pre: boolean, depth: number) => edits.push({ pos, text, pre, depth });
  /** One entry per enclosing function: is it instrumented, i.e. is `__tc` in scope for its returns? */
  const fnStack: boolean[] = [];

  const wrap = (n: WrappedFn, kind: "fn" | "arrow", id: number, depth: number) => {
    const isAsync = n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
    const args = kind === "arrow" ? `[${n.parameters.flatMap((p) => boundNames(p.name, [])).join(",")}]` : "arguments";
    const b = n.body!;
    if (ts.isBlock(b)) {
      let directives = 0;
      while (directives < b.statements.length && isDirective(b.statements[directives]!)) directives++;
      const start = directives ? b.statements[directives - 1]!.end : b.getStart(sf) + 1;
      const end = b.end - 1;
      const [pre, suf] = isAsync
        ? [`return __t.ca(${id},${args},async(__tc)=>{try{`, `${CATCH_ASYNC}})`]
        : [`const __tc=__t.en(${id},${args});try{`, CATCH];
      if (start === end) add(end, pre + suf, true, depth);
      else {
        add(start, pre, true, depth);
        add(end, suf, false, depth);
      }
    } else {
      const [pre, suf] = isAsync
        ? [`__t.ca(${id},${args},async(__tc)=>{try{return __t.rv(__tc,(`, `))${CATCH_ASYNC}})`]
        : [`{const __tc=__t.en(${id},${args});try{return __t.rv(__tc,(`, `))${CATCH}}`];
      add(b.getStart(sf), pre, true, depth);
      add(b.end, suf, false, depth);
    }
  };

  const walk = (n: ts.Node, depth: number) => {
    const kind = kindOf(n);
    let pushed = false;
    if (kind === "fn" || kind === "arrow") {
      const fn = n as WrappedFn;
      const site = siteOf(fn);
      fnStack.push(site !== null);
      pushed = true;
      if (site) wrap(fn, kind, options.firstId + sites.push(site) - 1, depth);
      else unmapped++;
    } else {
      if (kind) skipped[kind] = (skipped[kind] ?? 0) + 1;
      if (isFunctionLike(n)) {
        fnStack.push(false);
        pushed = true;
      }
    }
    if (ts.isReturnStatement(n) && n.expression && fnStack.at(-1)) {
      add(n.expression.getStart(sf), "__t.rv(__tc,(", true, depth);
      add(n.expression.end, "))", false, depth);
    }
    ts.forEachChild(n, (c) => walk(c, depth + 1));
    if (pushed) fnStack.pop();
  };
  walk(sf, 0);
  if (!edits.length) return { code: src, sites, skipped, unmapped };

  // At one position: closers before openers; outer openers first, inner closers first.
  edits.sort((a, b) => a.pos - b.pos || (a.pre === b.pre ? (a.pre ? a.depth - b.depth : b.depth - a.depth) : a.pre ? 1 : -1));
  let code = "";
  let last = 0;
  const inserts: InsertsByLine = new Map();
  for (const e of edits) {
    code += body.slice(last, e.pos) + e.text;
    last = e.pos;
    const { line, character } = sf.getLineAndCharacterOfPosition(e.pos);
    let list = inserts.get(line);
    if (!list) inserts.set(line, (list = []));
    list.push([character, e.text.length]);
  }
  code += body.slice(last);
  if (inline) code += writeInlineMap({ ...inline.payload, mappings: shiftMappings(inline.payload.mappings, inserts) });
  return { code, sites, skipped, unmapped };
}
