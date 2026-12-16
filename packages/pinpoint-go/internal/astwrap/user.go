package astwrap

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"sort"
	"strconv"
	"strings"
)

const RTImportPath = "github.com/multipletwigs/pinpoint/packages/pinpoint-go/rt"

type textEdit struct {
	start int
	end   int
	text  string
	order int
}

type SiteSpec struct {
	File string
	Line int
	Name string
}

type RewriteResult struct {
	Code    []byte
	Changed bool
	Sites   []SiteSpec
}

// RewriteUserFile instruments all eligible functions and closures in a Go source file
// using byte-offset splicing so every original line number stays identical.
func RewriteUserFile(filename string, src []byte) (*RewriteResult, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, err
	}

	// Build parent map for closure naming (mirrors packages/pinpoint/src/transform.ts).
	parents := map[ast.Node]ast.Node{}
	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		ast.Inspect(n, func(child ast.Node) bool {
			if child == nil || child == n {
				return true
			}
			if _, ok := parents[child]; !ok {
				parents[child] = n
			}
			return false
		})
		return true
	})

	h := sha256.Sum256([]byte(filename))
	tag := hex.EncodeToString(h[:6])
	sitesVar := "__ppSites_" + tag

	var edits []textEdit
	var sites []SiteSpec
	editSeq := 0
	addEdit := func(start, end int, text string) {
		edits = append(edits, textEdit{start: start, end: end, text: text, order: editSeq})
		editSeq++
	}

	isMainPkg := file.Name.Name == "main"

	var wrapFunc func(fnType *ast.FuncType, body *ast.BlockStmt, name string, isMainFunc bool, pos token.Pos)
	wrapFunc = func(fnType *ast.FuncType, body *ast.BlockStmt, name string, isMainFunc bool, pos token.Pos) {
		if body == nil || !body.Lbrace.IsValid() {
			return
		}
		line := fset.Position(pos).Line
		siteIdx := len(sites)
		sites = append(sites, SiteSpec{File: filename, Line: line, Name: name})

		// Collect argument identifiers to pass to En.
		var argNames []string
		if fnType.Params != nil {
			for _, field := range fnType.Params.List {
				for _, ident := range field.Names {
					if ident.Name != "" && ident.Name != "_" {
						argNames = append(argNames, ident.Name)
					}
				}
			}
		}

		// Collect or synthesize return value names so defer can capture returned values/errors.
		var retNames []string
		if fnType.Results != nil && len(fnType.Results.List) > 0 {
			res := fnType.Results
			hasNamed := false
			for _, field := range res.List {
				if len(field.Names) > 0 {
					hasNamed = true
					break
				}
			}
			if hasNamed {
				idx := 0
				for _, field := range res.List {
					for _, ident := range field.Names {
						if ident.Name == "_" {
							syn := fmt.Sprintf("__ppr%d", idx)
							off := fset.Position(ident.Pos()).Offset
							addEdit(off, off+1, syn)
							retNames = append(retNames, syn)
						} else {
							retNames = append(retNames, ident.Name)
						}
						idx++
					}
				}
			} else {
				// Unnamed results: insert synthetic names in-place without adding newlines.
				needParens := !res.Opening.IsValid()
				if needParens {
					startOff := fset.Position(res.List[0].Pos()).Offset
					endOff := fset.Position(res.List[len(res.List)-1].End()).Offset
					addEdit(startOff, startOff, "(")
					addEdit(endOff, endOff, ")")
				}
				for i, field := range res.List {
					syn := fmt.Sprintf("__ppr%d", i)
					typeOff := fset.Position(field.Type.Pos()).Offset
					addEdit(typeOff, typeOff, syn+" ")
					retNames = append(retNames, syn)
				}
			}
		}

		var enCall strings.Builder
		enCall.WriteString("__pinpoint_rt.En(")
		enCall.WriteString(sitesVar)
		enCall.WriteByte('[')
		enCall.WriteString(strconv.Itoa(siteIdx))
		enCall.WriteByte(']')
		for _, a := range argNames {
			enCall.WriteString(", ")
			enCall.WriteString(a)
		}
		enCall.WriteByte(')')

		var exCall strings.Builder
		exCall.WriteString("__pinpoint_rt.Ex(__ppID")
		for _, r := range retNames {
			exCall.WriteString(", ")
			exCall.WriteString(r)
		}
		exCall.WriteByte(')')

		var prologue strings.Builder
		prologue.WriteByte(' ')
		if isMainFunc {
			prologue.WriteString("defer __pinpoint_rt.FlushAll(); ")
		}
		prologue.WriteString("__ppID := ")
		prologue.WriteString(enCall.String())
		prologue.WriteString("; defer func() { if __ppR := recover(); __ppR != nil { __pinpoint_rt.ExPanic(__ppID, __ppR); panic(__ppR) }; ")
		prologue.WriteString(exCall.String())
		prologue.WriteString(" }();")

		lbraceOff := fset.Position(body.Lbrace).Offset + 1
		addEdit(lbraceOff, lbraceOff, prologue.String())
	}

	ast.Inspect(file, func(n ast.Node) bool {
		switch fn := n.(type) {
		case *ast.FuncDecl:
			if fn.Body == nil || hasSkipDirective(fn.Doc) {
				return false
			}
			// Skip Go's init() functions from self-wrapping to keep startup traces clean & avoid recursing into our own init.
			if fn.Recv == nil && fn.Name.Name == "init" {
				return true
			}
			name := fn.Name.Name
			if fn.Recv != nil && len(fn.Recv.List) > 0 {
				recv := recvTypeName(fn.Recv.List[0].Type)
				if recv != "" {
					name = recv + "." + name
				}
			}
			isMain := isMainPkg && fn.Recv == nil && fn.Name.Name == "main"
			wrapFunc(fn.Type, fn.Body, name, isMain, fn.Pos())
			return true

		case *ast.FuncLit:
			if fn.Body == nil {
				return false
			}
			name := closureName(fn, parents)
			wrapFunc(fn.Type, fn.Body, name, false, fn.Pos())
			return true
		}
		return true
	})

	if len(sites) == 0 {
		return &RewriteResult{Code: src, Changed: false}, nil
	}

	// Inject import right after `package <name>` on the exact same line (zero line shift!).
	pkgEnd := fset.Position(file.Name.End()).Offset
	addEdit(pkgEnd, pkgEnd, fmt.Sprintf(`; import __pinpoint_rt %q`, RTImportPath))

	out := applyEdits(src, edits)

	// Append site table + init() registration at end of file (zero impact on earlier line numbers).
	var tail strings.Builder
	tail.WriteString("\nvar ")
	tail.WriteString(sitesVar)
	tail.WriteString(" = [")
	tail.WriteString(strconv.Itoa(len(sites)))
	tail.WriteString("]uint32{}\nfunc init() {\n")
	for i, s := range sites {
		fmt.Fprintf(&tail, "\t%s[%d] = __pinpoint_rt.RegSite(%q, %d, %q)\n", sitesVar, i, s.File, s.Line, s.Name)
	}
	tail.WriteString("}\n")

	out = append(out, []byte(tail.String())...)
	return &RewriteResult{Code: out, Changed: true, Sites: sites}, nil
}

func hasSkipDirective(doc *ast.CommentGroup) bool {
	if doc == nil {
		return false
	}
	for _, c := range doc.List {
		t := c.Text
		if strings.HasPrefix(t, "//go:nosplit") ||
			strings.HasPrefix(t, "//go:noescape") ||
			strings.HasPrefix(t, "//go:linkname") ||
			strings.HasPrefix(t, "//go:wasmimport") ||
			strings.HasPrefix(t, "//go:cgo_") {
			return true
		}
	}
	return false
}

func recvTypeName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return recvTypeName(t.X)
	case *ast.Ident:
		return t.Name
	case *ast.IndexExpr:
		return recvTypeName(t.X)
	case *ast.IndexListExpr:
		return recvTypeName(t.X)
	default:
		return ""
	}
}

func closureName(fn *ast.FuncLit, parents map[ast.Node]ast.Node) string {
	p := parents[fn]
	for p != nil {
		if paren, ok := p.(*ast.ParenExpr); ok {
			p = parents[paren]
			continue
		}
		break
	}
	switch node := p.(type) {
	case *ast.AssignStmt:
		for i, rhs := range node.Rhs {
			if rhs == fn && i < len(node.Lhs) {
				if id, ok := node.Lhs[i].(*ast.Ident); ok && id.Name != "_" {
					return id.Name
				}
			}
		}
	case *ast.ValueSpec:
		for i, v := range node.Values {
			if v == fn && i < len(node.Names) {
				if node.Names[i].Name != "_" {
					return node.Names[i].Name
				}
			}
		}
	case *ast.KeyValueExpr:
		if id, ok := node.Key.(*ast.Ident); ok {
			return id.Name
		}
	case *ast.ReturnStmt:
		if outer := enclosingFuncName(fn, parents); outer != "" {
			return outer + "()→"
		}
	case *ast.CallExpr:
		if node.Fun == fn {
			// Immediately invoked closure: check if launched via `go func() { ... }()`.
			if _, isGo := parents[node].(*ast.GoStmt); isGo {
				if outer := enclosingFuncName(fn, parents); outer != "" {
					return outer + ".go→"
				}
				return "go→"
			}
			if _, isDefer := parents[node].(*ast.DeferStmt); isDefer {
				if outer := enclosingFuncName(fn, parents); outer != "" {
					return outer + ".defer→"
				}
				return "defer→"
			}
			return "call→"
		}
		callee := calleeExprName(node.Fun)
		hint := ""
		if len(node.Args) > 0 && node.Args[0] != fn {
			if lit, ok := node.Args[0].(*ast.BasicLit); ok && lit.Kind == token.STRING {
				hint = "(" + lit.Value + ")"
			}
		}
		return callee + hint + "→"
	}
	return "<anon>"
}

func calleeExprName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.SelectorExpr:
		return e.Sel.Name
	case *ast.Ident:
		return e.Name
	default:
		return "call"
	}
}

func enclosingFuncName(n ast.Node, parents map[ast.Node]ast.Node) string {
	for p := parents[n]; p != nil; p = parents[p] {
		if fd, ok := p.(*ast.FuncDecl); ok {
			return fd.Name.Name
		}
	}
	return ""
}

func applyEdits(src []byte, edits []textEdit) []byte {
	sort.Slice(edits, func(i, j int) bool {
		if edits[i].start != edits[j].start {
			return edits[i].start < edits[j].start
		}
		if edits[i].end != edits[j].end {
			return edits[i].end < edits[j].end
		}
		return edits[i].order < edits[j].order
	})
	var out []byte
	pos := 0
	for _, e := range edits {
		if e.start > pos {
			out = append(out, src[pos:e.start]...)
		}
		out = append(out, e.text...)
		if e.end > pos {
			pos = e.end
		}
	}
	if pos < len(src) {
		out = append(out, src[pos:]...)
	}
	return out
}
