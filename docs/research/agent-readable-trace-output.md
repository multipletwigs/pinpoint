# Agent-readable trace output: token cost and comprehension

Researched 2026-12-13. Scope: the text printed by `traces list` and `traces show` for LLM coding agents.

How to read this note:

- Every claim has its source URL next to it. Where a point is my own reasoning, it is marked **(my reasoning)**.
- Token counts marked **measured here** were produced for this note on 2026-12-13; the method is in [section 2](#2-tokenizers-what-our-symbols-ids-indentation-paths-and-numbers-cost). All other numbers are quoted from the source named.
- Verification level: quotes and figures from Anthropic, OpenAI, Chrome DevTools, Claude Code docs, Playwright, aider, FlameGraph, Python docs, the TOON README, improvingagents.com and arXiv 2508.13666 / 2605.29676 were string-checked against the downloaded page. Numbers from arXiv 2305.13062, 2406.10621 and 2604.17512 were read through a page-summarising fetch tool and not re-checked against the PDF; treat their exact digits as provisional.

## 1. Recommendations

No published benchmark tests how well models read call-trace text. The recommendations below combine first-party guidance, the closest analogues, and tokenizer measurements. The comprehension side of each change is unmeasured for our output and is listed again under [open questions](#7-open-questions-that-need-our-own-measurement).

### Change

| # | Change | Why | Evidence |
|---|---|---|---|
| C1 | Print the shortest unique path suffix on each call line (`transfer.ts:282`), and state each full path once per output (a `files:` block, or a header line when a run of calls shares one file). | A 5-directory path costs 13 more tokens per line than its basename on current Claude models (23 vs 10 per line), 7 more on OpenAI `o200k_base` (13 vs 6). On a whole call line that is 49 vs 36 tokens on Claude. The agent still needs the full path once to open the file. | [2.5](#25-repeated-path-prefixes), [4](#4-what-existing-agent-facing-tools-do) (aider, Chrome DevTools) |
| C2 | Drop the decimals from times, without mixing units inside one output. Either whole milliseconds or integer microseconds (`us`, not `µs`). | Each decimal number costs 2 more tokens than an integer on every tokenizer measured (`4.31ms` 6 vs `4ms` 4 on Claude). `+0.04ms 4.31ms` → `+0ms 4ms` saves 4 tokens per line on both. `4310us` costs the same as `4ms` and keeps the precision; whole ms turns most sub-millisecond calls into `0ms`. | [2.6](#26-decimal-numbers) |
| C3 | Replace an argument list that is only opaque objects with one marker, e.g. `(…)`. Do not print `()`. | `(IncomingMessage{…}, ServerResponse{…})` costs 22 tokens per line on Claude, 11 on `o200k_base`; it tells the agent nothing it can act on. `()` would read as "called with no arguments" **(my reasoning)**. | [2.7](#27-opaque-arguments), [3.1](#31-anthropic) ("return only high signal information") |
| C4 | Replace `✗` and `⇢` with short words (`threw`, `http` or `out`). | They are the two expensive symbols on Claude: 4 and 5 tokens each, against 1 for `→`, `×`, `›`, `…`. A word costs the same or less and needs no legend. Saving is small because these lines are rare; the argument is clarity at no cost. | [2.2](#22-unicode-symbols) |
| C5 | Bound the default size of `show` and say how to narrow when the bound is hit. | Claude Code passes at most about 30,000 characters of a successful Bash command inline; past that the agent gets a file path and a 2,000-character preview. Anthropic: "If you choose to truncate responses, be sure to steer agents with helpful instructions." | [3.3](#33-harness-limits-that-apply-to-a-cli) |
| C6 | Collapse a chain of calls that each have exactly one child onto one line with `›`, as the `under …` line already does. | Removes whole lines and indentation levels; this is the folded-stack idea. **(my reasoning; no comprehension data)** | [4](#4-what-existing-agent-facing-tools-do) (folded stacks) |
| C7 | Make `8/31 calls` self-describing, e.g. `8/31 calls shown`. | `8/31` can be read as "8 of 31 succeeded". One extra token. **(my reasoning)**; consistent with Anthropic's advice to prefer natural-language terms over cryptic ones. | [3.1](#31-anthropic) |

### Keep

| # | Keep | Why | Evidence |
|---|---|---|---|
| K1 | Plain indented text, one call per line. Not JSON, YAML or a Markdown table. | Format benchmarks disagree on which standard format is read best, and accuracy differences are usually inside the confidence interval, while token cost differs by 30–60 %. Chrome DevTools went from JSON to a one-line-per-node custom format for call trees for the same reason. | [5](#5-published-measurements-of-formats), [4](#4-what-existing-agent-facing-tools-do) |
| K2 | Small sequential integer handles (`#7`, `--under 7`). | Anthropic reports that replacing UUIDs with "a 0-indexed ID scheme" "significantly improves Claude's precision in retrieval tasks by reducing hallucinations". Playwright MCP and Chrome DevTools use the same pattern. `#` costs 1 token; a number up to 3 digits is 1 token, 4–5 digits is 2. | [3.1](#31-anthropic), [4](#4-what-existing-agent-facing-tools-do), [2.3](#23-12-style-ids) |
| K3 | `→`, `×`, `›`, `…`, `{…}`. | Each is 1 token on all four tokenizers measured. `→` is cheaper than `->` and `…` cheaper than `...` on current Claude models. | [2.2](#22-unicode-symbols) |
| K4 | Folding repeats into one line with a count (`×14`, `first … last`). | Explicit counts are what let a model notice omitted rows: in TOON's benchmark, formats with a declared length scored 100 % on truncation questions where JSON and YAML scored 0 %. CPython's traceback does the same folding. | [5.1](#51-toon-benchmark-maintainers-own), [4](#4-what-existing-agent-facing-tools-do) |
| K5 | `(1 call below; open with --under 9)` and the `--under` / `--depth` drill-down. | This is the "pagination, range selection, filtering, and/or truncation" plus steering text that Anthropic recommends, and the "just in time" pattern from its context-engineering post. | [3.1](#31-anthropic) |
| K6 | The `under a › b › c` line that states the ancestor chain once and restarts indentation at zero. | Keeps indentation short in deep traces; indentation is nearly free up to 16 spaces and grows after. | [2.4](#24-leading-indentation), [6](#6-deep-indentation-line-per-record-vs-nested-legends) |
| K7 | `1.86ms in total` (or `total 1.86ms`). | See D1. | [2.2](#22-unicode-symbols) |
| K8 | One line per trace in `traces list`. | Row-per-record is the cheapest layout in every size comparison found. | [5](#5-published-measurements-of-formats) |

### Do not

| # | Do not | Why | Evidence |
|---|---|---|---|
| D1 | Do not use `Σ1.86ms`. | `Σ` is 3 tokens on Claude (1 on `o200k_base`). `Σ1.86ms` costs 9 tokens on current Claude models against 8 for `1.86ms in total`; it saves 1 token only on OpenAI's tokenizer and needs explaining. | [2.2](#22-unicode-symbols) |
| D2 | Do not draw tree guides (`│`, `├──`, `└──`). | `│ ` costs 2 tokens per level on Claude: 32 tokens of prefix at depth 16, against 1 token for 16 spaces. | [2.4](#24-leading-indentation) |
| D3 | Do not switch to JSON/YAML/TOON for the call tree. | TOON's maintainers say that for deeply nested or non-uniform data "compact JSON often wins outright"; an independent agent-loop study found TOON cost accuracy; JSON's braces and repeated keys are the cost Chrome DevTools removed. | [5](#5-published-measurements-of-formats), [4](#4-what-existing-agent-facing-tools-do) |
| D4 | Do not print a legend in every output. Put the notation in `--help` and in the agent instructions, once. | Chrome DevTools sends its format description once per conversation and calls it "a static cost paid once". Evidence that a format explanation helps is mixed. | [6.3](#63-legends) |
| D5 | Do not reuse OpenAI token counts to budget for Claude. | Current Claude models produce about 30 % more tokens than earlier ones for the same text, and several of our symbols cost 2–3× more on Claude than on `o200k_base`. | [2](#2-tokenizers-what-our-symbols-ids-indentation-paths-and-numbers-cost) |
| D6 | Do not let indentation grow without limit. | On Claude, leading spaces cost 1 token up to 16, then about 1 token per 16 spaces: 8 tokens per line at 120 spaces (depth 60 at 2 per level). Accuracy at that depth is unmeasured. | [2.4](#24-leading-indentation), [6.1](#61-deep-indentation) |

### What this looks like

Illustration only, to show the changes together; it has not been measured as a whole. Names are invented.

```
$ traces list
  2  GET /price → 200  1/3 calls shown  1ms
  5  GET /?legs=14 → 200  31/31 calls shown  10ms  full:createTransfer

$ traces show 5 --under 7 --depth 2
GET /?legs=14 → 200  31/31 calls shown
  files: toy.ts = apps/api/src/services/payments/toy.ts
  under createServer→ › run→ › route › postTransfer › withSpan › withSpan("service")→
  #7 createTransfer toy.ts:51("org_1", 14) → {id:"tr_dk14g6", …}  +0ms 4ms
    #8 quote toy.ts:40() → 42  +0ms 1ms
      http GET http://127.0.0.1:4801/price → 200  +0ms 0ms
    #9 checkLimits toy.ts:46("org_1") → true  +0ms 3ms
      (1 call below; open with --under 9)
```

The `0ms` values above are the visible cost of whole milliseconds on a fast trace; that is the case for integer microseconds in C2.

---

## 2. Tokenizers: what our symbols, ids, indentation, paths and numbers cost

### 2.1 What the vendors document

- Anthropic: "Claude 4.7 and later models and Claude Mythos Preview use a newer tokenizer. The same input text produces approximately 30 percent more tokens than on earlier models. The exact increase depends on the content and workload shape. Recount prompts against the model you plan to use rather than reusing counts measured against earlier models." https://platform.claude.com/docs/en/build-with-claude/token-counting
- Anthropic's count endpoint (`/v1/messages/count_tokens`) is free; the count "is an **estimate**". Same page. Anthropic publishes no offline tokenizer for current models that I could find; the documented route is that endpoint.
- OpenAI: "1 token is approximately 4 characters"; "The same text can produce different token counts depending on the model, its encoding, and the language." https://help.openai.com/en/articles/4936856-what-are-tokens-and-how-to-count-them
- The TOON benchmark, the main size comparison in section 5, counts with `o200k_base` and says so: "Other providers tokenize differently, so absolute counts are tokenizer-specific; relative differences between formats hold directionally." https://github.com/toon-format/toon/blob/main/packages/toon/README.md

### How the numbers below were measured

Measured here, 2026-12-13.

- **OpenAI**: `tiktoken`, encodings `o200k_base` and `cl100k_base`, run locally.
- **Claude**: no API key was available, so the count endpoint was not used. Instead each string was sent as a user message through the Claude Code CLI in print mode (`claude -p --output-format json`, custom one-line system prompt, no tools) and the reported usage (`input_tokens + cache_creation_input_tokens + cache_read_input_tokens`) was compared with the same request without the string. Models: `claude-haiku-4-5-20251001` (older tokenizer), `claude-haiku-5-5` and `claude-fable-5-2` (newer tokenizer).
- Each string was sent as a line repeated 20 times; the figure is the added tokens divided by 20, so it is **tokens per line including the line break**. All results came out as whole numbers. The baseline request was run twice per model and returned the same total.
- `claude-haiku-5-5` and `claude-fable-5-2` gave identical counts on all 90 strings, so they are one column ("Claude new"). `claude-haiku-4-5` is "Claude old".
- Limits: one context per string (inside a short line, after a space); billed usage, not the count endpoint; strings are generic stand-ins, not real trace output. Symbols can tokenize differently next to other characters.

### 2.2 Unicode symbols

Added tokens when the symbol is inserted as ` S` into the line `foo bar` (measured here):

| Symbol | Claude new | Claude old | `o200k_base` | `cl100k_base` |
|---|---|---|---|---|
| `×` | 1 | 1 | 1 | 1 |
| `x` | 1 | 1 | 1 | 1 |
| `→` | 1 | 1 | 1 | 1 |
| `->` | 2 | 1 | 1 | 1 |
| `=>` | 1 | 1 | 1 | 1 |
| `›` | 1 | 1 | 1 | 1 |
| `>` | 1 | 1 | 1 | 1 |
| `…` | 1 | 1 | 1 | 1 |
| `...` | 2 | 1 | 1 | 1 |
| `·` | 1 | 1 | 1 | 1 |
| `–` (en dash) | 1 | 1 | 1 | 1 |
| `!` | 2 | 1 | 1 | 1 |
| `Σ` | 3 | 3 | 1 | 2 |
| `✗` | 4 | 4 | 2 | 2 |
| `⇢` | 5 | 5 | 2 | 2 |
| `⋮` | 5 | 5 | 2 | 3 |
| `│` | 2 | 2 | 1 | 1 |
| `└` | 2 | 2 | 2 | 2 |

In context, tokens per line (measured here):

| Line | Claude new | Claude old | `o200k_base` |
|---|---|---|---|
| `f ×14` | 5 | 5 | 4 |
| `f x14` | 4 | 4 | 4 |
| `Σ1.86ms` | 9 | 8 | 6 |
| `1.86ms in total` | 8 | 7 | 7 |
| `total 1.86ms` | 8 | 7 | 7 |
| `f() → 42` | 6 | 6 | 6 |
| `f() -> 42` | 7 | 6 | 6 |
| `✗ TypeError: bad` | 11 | 7 | 7 |
| `threw TypeError: bad` | 10 | 5 | 7 |
| `! TypeError: bad` | 9 | 5 | 6 |
| `⇢ GET /price → 200` | 12 | 11 | 9 |
| `out GET /price -> 200` | 10 | 8 | 8 |
| `a › b › c › d` | 8 | 8 | 8 |
| `a > b > c > d` | 8 | 8 | 8 |
| `{…}` | 4 | 4 | 3 |
| `{...}` | 4 | 4 | 3 |
| `[{…}, {…}, …+10]` | 14 | 12 | 10 |

Findings:

- `→ × › … ·` are single tokens everywhere. Keeping them costs nothing against ASCII, and `->` / `...` are a token dearer on the newer Claude tokenizer.
- `Σ`, `✗`, `⇢`, `⋮` are single-token-ish on OpenAI but 3–5 tokens on Claude. This is the case where an OpenAI count misleads.
- `×14` costs one token more than `x14` on Claude (the letter merges with the digits). I would still keep `×`: `x14` can be read as an identifier or a hex fragment **(my reasoning)**.
- No primary source was found on whether models *interpret* these symbols correctly in tool output. Cost is measured; meaning is not.

### 2.3 `#12`-style ids

Tokens per line (measured here):

| Line | Claude new | Claude old | `o200k_base` |
|---|---|---|---|
| `12 f` | 4 | 4 | 3 |
| `#7 f` | 5 | 5 | 4 |
| `#12 f` | 5 | 5 | 4 |
| `#123 f` | 5 | 5 | 4 |
| `#1234 f` | 6 | 6 | 5 |
| `#12345 f` | 6 | 6 | 5 |
| `[12] f` | 5 | 5 | 5 |
| `@12 f` | 5 | 5 | 4 |
| `#11–#24 f` | 8 | 8 | 7 |
| `#11-24 f` | 7 | 7 | 6 |

The `#` costs one token; ids up to 3 digits are one token, 4–5 digits two. A range written `#11-24` is one token cheaper than `#11–#24`.

### 2.4 Leading indentation

Added tokens for the prefix, on a line whose content is `f` (measured here). All three Claude models gave the same numbers.

| Prefix | Claude (all three) | `o200k_base` |
|---|---|---|
| 2, 4, 8 or 16 spaces | 1 | 1 |
| 32 spaces | 2 | 1 |
| 60 spaces | 4 | 1 |
| 120 spaces | 8 | 2 |
| 1 tab | 1 | 0 |
| 4 or 16 tabs | 1 | 1 |
| 60 tabs | 4 | 4 |
| `│ ` × 4 | 8 | 4 |
| `│ ` × 16 | 32 | 16 |
| a depth number, `12 f` | 2 | 1 |

Findings:

- On Claude, a run of spaces costs 1 token up to 16 spaces and roughly 1 token per 16 spaces after that. With 2 spaces per level: depth 8 = 1 token, depth 16 = 2, depth 30 = 4, depth 60 = 8.
- On `o200k_base` up to 60 spaces is 1 token. OpenAI counts understate Claude's indentation cost at depth.
- Against a ~36-token call line, 8 tokens is about a fifth. Not free, but smaller than the path (C1) or the decimals (C2).
- Box-drawing guides cost 2 tokens per level on Claude and are the one clearly bad option.
- A paper on code formatting gives the same direction from a different angle: removing formatting from source cut input tokens by an average of 24.5 % "with negligible" effect on output and no Pass@1 drop above 4.2 % across ten models; for Claude 3.7 newlines accounted for more of the saving than indentation. https://arxiv.org/abs/2508.13666 That study is on code completion, not on reading a tree, so it does not show that depth can be dropped from a trace.

### 2.5 Repeated path prefixes

Generic 5-directory path, `packages/server/src/modules/billing/invoice.ts`. Tokens per line (measured here):

| Line | Claude new | Claude old | `o200k_base` |
|---|---|---|---|
| `f <full path>:282` | 23 | 17 | 13 |
| `f invoice.ts:282` | 10 | 7 | 6 |
| `f :282` | 4 | 4 | 4 |
| `#8 loadUser invoice.ts:40("org_1") → true  +0.36ms 2.79ms` | 36 | 29 | 27 |
| the same with the full path | 49 | 39 | 34 |
| `a/b/c/d` | 8 | 8 | 5 |

The full path adds 13 tokens per line on current Claude models (36 → 49, +36 %), 7 on `o200k_base`. Stating a full path once costs about 20 tokens; it pays for itself on the second call from that file.

### 2.6 Decimal numbers

Tokens per line (measured here):

| Line | Claude new | Claude old | `o200k_base` |
|---|---|---|---|
| `0.04ms`, `4.31ms`, `13.56ms`, `4.3ms` | 6 | 5 | 5 |
| `4ms`, `14ms`, `123ms` | 4 | 3 | 3 |
| `<1ms` | 5 | 4 | 4 |
| `1234.56ms` | 7 | 6 | 6 |
| `4310us` | 4 | 4 | 4 |
| `+0.04ms 4.31ms` | 13 | 11 | 11 |
| `+0ms 4ms` | 9 | 7 | 7 |
| `199970001` | 4 | 4 | 4 |

- A decimal point and the digits after it cost 2 tokens per number on all tokenizers; one decimal place (`4.3ms`) costs the same as two.
- Whole line: `… → true  +0.36ms 2.79ms` 36 tokens, `… → true  +0ms 3ms` 32, on Claude new (27 → 23 on `o200k_base`).
- `µs` was not measured on Claude; on `o200k_base` the micro sign adds a token (`4310µs` 5 vs `4310us` 4).
- Whether a model reads `4310us` as reliably as `4.31ms`, and whether it compares values correctly across the two units, is unmeasured.

### 2.7 Opaque arguments

Tokens per line (measured here):

| Line | Claude new | Claude old | `o200k_base` |
|---|---|---|---|
| `(IncomingMessage{…}, ServerResponse{…})` | 22 | 14 | 11 |
| `(IncomingMessage, ServerResponse)` | 17 | 10 | 7 |
| `()` | 2 | 2 | 1 |

`(…)` was measured only on `o200k_base` (2 tokens bare); on Claude it is unmeasured, and `{…}` at 4 per line suggests about the same.

---

## 3. First-party guidance on tool output for agents

### 3.1 Anthropic

"Writing effective tools for agents — with agents", https://www.anthropic.com/engineering/writing-tools-for-agents

- Signal: "tool implementations should take care to return only high signal information back to agents. They should prioritize contextual relevance over flexibility, and eschew low-level technical identifiers (for example: `uuid`, `256px_image_url`, `mime_type`)."
- Identifiers: "Agents also tend to grapple with natural language names, terms, or identifiers significantly more successfully than they do with cryptic identifiers. We've found that merely resolving arbitrary alphanumeric UUIDs to more semantically meaningful and interpretable language (or even a 0-indexed ID scheme) significantly improves Claude's precision in retrieval tasks by reducing hallucinations."
- Verbosity control: the post recommends a `response_format` enum with `concise` and `detailed`; its example goes from 206 to 72 tokens, "~⅓ of the tokens". For us the equivalents are `--depth` and `--under` **(my reasoning)**.
- Format: "Even your tool response structure—for example XML, JSON, or Markdown—can have an impact on evaluation performance: there is no one-size-fits-all solution. This is because LLMs are trained on next-token prediction and tend to perform better with formats that match their training data. The optimal response structure will vary widely by task and agent. We encourage you to select the best response structure based on your own evaluation."
- Size: "We suggest implementing some combination of pagination, range selection, filtering, and/or truncation with sensible default parameter values for any tool responses that could use up lots of context. For Claude Code, we restrict tool responses to 25,000 tokens by default."
- Truncation: "If you choose to truncate responses, be sure to steer agents with helpful instructions. You can directly encourage agents to pursue more token-efficient strategies, like making many small and targeted searches instead of a single, broad search".
- Filtering over dumping: "Instead of implementing a `read_logs` tool, consider implementing a `search_logs` tool which only returns relevant log lines and some surrounding context."

"Effective context engineering for AI agents", https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents

- "as the number of tokens in the context window increases, the model's ability to accurately recall information from that context decreases"; "Context, therefore, must be treated as a finite resource with diminishing marginal returns."
- Tools should "promote efficiency, both by returning information that is token efficient and by encouraging efficient agent behaviors."
- Just-in-time: agents "maintain lightweight identifiers (file paths, stored queries, web links, etc.) and use these references to dynamically load data into context at runtime using tools."
- Goal: "find the smallest set of high-signal tokens that maximize the likelihood of your desired outcome."

Claude API docs, "Define tools", https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools

- "Design tool responses to return only high-signal information. Return semantic, stable identifiers (for example, slugs or UUIDs) rather than opaque internal references, and include only the fields Claude needs to reason about its next step. Bloated responses waste context and make it harder for Claude to extract what matters."

The two Anthropic texts differ in emphasis: the engineering post warns against UUIDs, the docs page lists "slugs or UUIDs" as acceptable *stable* identifiers. Both agree the handle must be something the model can pass back. Our `#7` fits the post; it is stable only within one recording, which is worth stating in `--help` **(my reasoning)**.

### 3.2 OpenAI

- Function calling guide, https://developers.openai.com/api/docs/guides/function-calling : the result "should typically be a string, where the format is up to you (JSON, error codes, plain text, etc.)". Best practices there cover definitions, not outputs: "Explicitly describe the purpose of the function and each parameter (and its format), and what the output represents."; "Keep the number of initially available functions small for higher accuracy."
- o3/o4-mini function calling guide, https://developers.openai.com/cookbook/examples/o-series/o3o4-mini_prompting_guide : "Discard irrelevant past tool calls/outputs when the list gets too long, and summarize them as context in the user message".
- GPT-4.1 prompting guide, https://developers.openai.com/cookbook/examples/gpt4-1_prompting_guide : for many documents in context, "XML performed well in our long context testing", the `ID: 1 | TITLE: The Fox | CONTENT: …` line format "also performed well", and JSON "performed particularly poorly". This is OpenAI's one first-party statement comparing input formats; it is about retrieved documents, and gives no numbers.
- Shell tool guide, https://developers.openai.com/api/docs/guides/tools-shell : only says to echo `max_output_length` back; no advice on sizing output.

I found no OpenAI page with advice on tool-result identifiers, pagination or truncation comparable to Anthropic's. That is a gap in the sources, not evidence that the advice differs.

### 3.3 Harness limits that apply to a CLI

`traces` is run through a shell tool, so the harness limits are the real ceiling.

- Claude Code Bash tool: a successful command's output reaches the model "Inline up to roughly 30,000 characters by default. Past that, the path of a file saved to the session directory … plus a preview of up to 2,000 characters." A failing command gets "Inline up to roughly 10,000 characters; past that, a head-and-tail excerpt". https://code.claude.com/docs/en/tools-reference#output-limits
- Claude Code MCP tools: "the default maximum is 25,000 tokens"; a warning shows above 10,000 tokens; oversized results are saved to a file. https://code.claude.com/docs/en/mcp#mcp-output-limits-and-warnings
- Claude API bash tool: "The API doesn't truncate tool results (an oversized request is rejected). Truncate large outputs in your application before returning them to Claude." https://platform.claude.com/docs/en/agents-and-tools/tool-use/bash-tool

Consequence **(my reasoning)**: a `show` that prints more than about 30,000 characters is not read by Claude Code at all in the first step; the agent sees 2,000 characters and a file path. A default that stays under that, with a closing line naming the narrowing flags, is better than relying on the harness. A non-zero exit code shrinks the window to 10,000 characters, so "trace not found" style errors should be short.

---

## 4. What existing agent-facing tools do

Only tools with a primary description of their format.

**Chrome DevTools AI assistance (call trees from performance traces).** https://developer.chrome.com/blog/designing-devtools-efficient-token-usage

The closest published analogue to our problem. The team states the need for "a format that is dense enough to be token-efficient, but still structured enough for an LLM to understand and reference." Their steps:

1. JSON per node, with `children` arrays.
2. Labelled lines (`Node: 2 - animate`, `Duration: 150`, …): "only a slight improvement over raw JSON."
3. Child names dropped, ids only.
4. Tree re-indexed breadth-first so children are a contiguous range.
5. Keys dropped; one line per node: `2;animate;150;20;0;3-10`, with URLs moved to a shared `allUrls` list and referenced by index.

They then had to explain it: "we still needed to give Gemini instructions on how to understand this data", and sent the field layout `'id;name;duration;selfTime;urlIndex;childRange;[S]'` with definitions. "While this format description incurs a token cost, it's a static cost paid once for the entire conversation."

What it does not give: no token counts before and after, no accuracy measurement, no handling of very deep trees; durations appear as bare integers with no stated unit. The model is Gemini. So it shows what one first-party team chose, not that the choice reads better than indentation. Note the two differences from our output: nesting is expressed by id ranges on a flat list, not by indentation, and URLs are deduplicated by index rather than by name.

**Playwright MCP (accessibility snapshots).** https://playwright.dev/mcp/snapshots

An indented, YAML-like tree, one element per line, with a handle on each: `- checkbox "Toggle Todo" [ref=e10]`. "Tools that act on an element take that ref as their `target`". Refs are "Unique within a single snapshot" and "Valid until the page changes"; a stale ref returns an error telling the agent to take a new snapshot. A `depth` parameter exists to "Limit the depth of the snapshot tree", and a `filename` parameter to "Save the snapshot to a file instead of returning it in the response." This is the same design as our `#7` plus `--depth`.

**Aider repo map.** https://aider.chat/docs/repomap.html

File path once on its own line, then the selected lines of that file beneath it, with `⋮...` for elided spans:

```
aider/coders/base_coder.py:
⋮...
│class Coder:
│    abs_fnames = None
⋮...
```

The map is fitted to a token budget: "The token budget is influenced by the `--map-tokens` switch, which defaults to 1k tokens." This is the "state the path once per run" layout. Note that its two markers, `⋮` and `│`, are among the expensive ones on Claude in [2.2](#22-unicode-symbols) (5 and 2 tokens); aider publishes no measurement of the format's token cost or of comprehension.

**Flame graph folded stacks.** https://github.com/brendangregg/FlameGraph

"Use the stackcollapse programs to fold stack samples into single lines." Each line is the full stack joined by `;`, then a space and a count:

```
unix`_sys_sysenter_post_swapgs;genunix`close;genunix`closeandsetf 85
```

The stated advantage is line-oriented tooling: you can "use grep for functions of interest". Depth costs no indentation, but every line repeats its whole ancestor chain, so for one request with thousands of calls 60 deep it repeats the prefix thousands of times; folded stacks are compact because identical stacks are merged into a count, which fits profiles, not a single ordered trace **(my reasoning)**. The part that transfers is what our `under a › b › c` line already does: state the chain once.

**CPython tracebacks.** https://docs.python.org/3/whatsnew/3.6.html

"Long sequences of repeated traceback lines are now abbreviated as `[Previous line repeated {count} more times]`". Precedent for folding repeats with an explicit count in text that models have seen in volume. It is a precedent, not a comprehension measurement.

Not included because I found no primary description of an LLM-oriented text format: pprof, speedscope, OpenTelemetry/Jaeger exporters, Sentry and Datadog agent integrations. A Web Performance Calendar article on feeding traces to agents (https://calendar.perfplanet.com/2025/teaching-agents-about-performance-insights/) reports that models guess at "hidden meanings" in event attributes and that nested event groupings are hard to interpret, but it is one practitioner's account without a format or numbers.

---

## 5. Published measurements of formats

Summary first: these benchmarks test record lookup in tables or config-like trees, mostly on small models, and they do not agree with each other. None tests call traces. Size results are robust; accuracy rankings are not.

### 5.1 TOON benchmark (maintainers' own)

https://github.com/toon-format/toon/blob/main/packages/toon/README.md

- 244 retrieval questions × 6 formats × 4 models (`claude-haiku-4-5-20251001`, `gemini-3.6-flash`, `gpt-5.4-nano`, `grok-4.5`) = 5,856 calls. Tokens counted with `o200k_base`.
- Overall: TOON 72.2 % ±2.8 at 2,474 tokens; JSON 71.4 % ±2.8 at 4,308; XML 70.7 % at 4,909; YAML 70.1 % at 3,487; compact JSON 69.0 % at 2,892. The README's own note: "when two formats' intervals overlap, the difference between them is not statistically meaningful." All five overlap.
- Claude Haiku 4.5: TOON 65.6 % ±5.9, JSON 63.5 %, XML 62.3 %, YAML 62.3 %, compact JSON 61.9 %. Also overlapping.
- Flat data, total tokens: CSV 64,247; TOON 68,030; compact JSON 104,908; YAML 131,249; JSON 164,643; XML 190,515.
- Mixed and nested data: TOON 264,734; compact JSON 260,451; YAML 314,140; JSON 393,637; XML 447,936. Compact JSON is smaller than TOON here.
- Truncation detection: on datasets with rows removed or added, TOON, XML and CSV scored 100 % and JSON, compact JSON and YAML 0 %; TOON has a declared row count. Small question sets.
- The maintainers' limits: "Structures are deeply nested or non-uniform (tabular eligibility ≈ 0%) – compact JSON often wins outright." and "Data is purely tabular – CSV is smaller."

Reading: the benchmark is run by the format's authors. What it shows reliably is size (row-per-record with the field names stated once is 40–60 % smaller than JSON for uniform data) and that accuracy did not move with it. It does not show TOON is *better understood*.

### 5.2 Independent work on TOON

- "Notation Matters" (Kutschka, Geiger; arXiv 2605.29676): four agentic benchmarks, five open-weight models. "TOON achieves up to 18% reduction at a similar 9pp accuracy cost, but additionally cascades on multi-turn parsing failures and collapses parallel tool-call output for most models." https://arxiv.org/abs/2605.29676 This is end-to-end agent accuracy, including the model *writing* the format, on open-weight models.
- Matveev, arXiv 2603.03306: generation, not reading. TOON's advantage "is often reduced by the 'prompt tax' of instructional overhead in shorter contexts." https://arxiv.org/abs/2603.03306
- ONTO (arXiv 2604.17512), another columnar notation, by its author: 46–51 % fewer tokens than JSON and "no material degradation in LLM task accuracy" *when format context is provided*; savings were about 4 points lower on hierarchical data, attributed to indentation. https://arxiv.org/abs/2604.17512 (digits not re-verified)

These disagree with 5.1 on accuracy. The difference is plausibly the task (retrieval vs agent loop), the models (frontier-small vs open-weight) and who ran it. I would not rest a decision on either.

### 5.3 improvingagents.com

A company blog publishing its own experiments; not peer reviewed; single small model per result.

- Tables, GPT-4.1-nano, 1,000 records, 1,000 questions, 11 formats: Markdown key-value 60.7 % at 52,104 tokens; XML 56.0 % at 76,114; YAML 54.7 % at 55,395; JSON 52.3 % at 66,396; Markdown table 51.9 % at 25,140; JSONL 45.0 %; CSV 44.3 % at 19,524; pipe-delimited 41.1 % at 43,098. https://www.improvingagents.com/blog/best-input-data-format-for-llms
- Nested data, 6–7 levels, 1,000 questions: GPT-5 Nano YAML 62.1 %, Markdown 54.3 %, JSON 50.3 %, XML 44.4 % (tokens 42,477 / 38,357 / 57,933 / 68,804); Gemini 2.5 Flash Lite the same order; Llama 3.2 3B the reverse, JSON best at 52.7 % and all four within 5 points. https://www.improvingagents.com/blog/best-nested-data-format
- Their caveat: "Accuracy is close to 100% with much smaller amounts of data. We chose large data sizes intentionally to stress the models".

Reading: here the cheapest row format (CSV) was among the least accurate, the opposite of 5.1, where CSV and TOON matched JSON. The setups differ: 1,000 rows with the header 1,000 rows away, on a nano model. For nested data, indentation-based formats (YAML, Markdown) beat brace and tag formats on two of three models at lower cost. That is weak support for K1, on small models only.

### 5.4 Papers

- "Table Meets LLM" (Sui et al., WSDM 2024; GPT-3.5 and GPT-4): on seven structural tasks no input format wins across the board; the authors report HTML outperforming plain separators "with a 6.76% improvement" on GPT-3.5, with a much smaller spread on GPT-4. Old models. https://arxiv.org/abs/2305.13062 (digits not re-verified)
- "Does Prompt Formatting Have Any Impact on LLM Performance?" (He et al.): plain text, Markdown, JSON and YAML prompt templates; GPT-3.5-turbo varied by up to 40 % on a code translation task, GPT-4 was more robust. https://arxiv.org/abs/2411.10541 About prompt templates, not data payloads.
- StrucText-Eval (arXiv 2406.10621): eight structured languages; format ranking flips between models (Qwen2-72B best on Org and CSV, Llama-3.1-8B best on JSON). https://arxiv.org/abs/2406.10621 (digits not re-verified)

Common thread: sensitivity to format shrinks as models get stronger, and rankings are model-specific. Anthropic's own line is the same: "there is no one-size-fits-all solution … select the best response structure based on your own evaluation" (https://www.anthropic.com/engineering/writing-tools-for-agents).

---

## 6. Deep indentation, line-per-record vs nested, legends

### 6.1 Deep indentation

- Token cost is measured in [2.4](#24-leading-indentation): cheap to 16 spaces, about 1 token per 16 spaces beyond, on Claude.
- Accuracy against depth: StrucText-Eval states "Increasing the reference's depth and width results in a significant decline in performance" (https://arxiv.org/abs/2406.10621), but the per-depth numbers are in a figure I could not read, and the tasks are not trace reading.
- I found no source that measures whether a model correctly identifies the parent of a line indented 40–120 spaces. This is the largest gap for our case.
- **(my reasoning)** Until measured, keep depth on screen small rather than change the encoding: the `under …` line already rebases, `--depth` caps it, and C6 removes single-child levels. A flat list with an explicit parent id or child range (the Chrome DevTools layout) is the alternative worth testing; it has a constant per-line cost and no dependence on counting spaces, but it loses the visual grouping that every indented format in section 5 relies on.

### 6.2 Line-per-record vs nested

- Size: stating field names once and one record per line is consistently the smallest (TOON and CSV vs JSON in 5.1; Markdown table and CSV in 5.3).
- Accuracy: split. Equal within confidence intervals in 5.1; clearly worse for CSV and JSONL in 5.3 on a nano model with 1,000 rows.
- OpenAI's GPT-4.1 guide found a one-line-per-document `ID: … | TITLE: … | CONTENT: …` layout "performed well" and JSON "performed particularly poorly" for many documents (https://developers.openai.com/cookbook/examples/gpt4-1_prompting_guide).
- Chrome DevTools chose one line per node with positional fields for call trees (section 4).
- For `traces list` this supports one line per trace. Our lines carry their own labels (`→ 200`, `calls`, `ms`) rather than relying on a distant header, which avoids the condition under which CSV did badly in 5.3 **(my reasoning)**.

### 6.3 Legends

- Chrome DevTools needed one for a fully positional format and judged it worth it: "a static cost paid once for the entire conversation. The cost is outweighed by the savings". No measurement published. https://developer.chrome.com/blog/designing-devtools-efficient-token-usage
- "Table Meets LLM" ablated a format explanation on GPT-3.5: removing it helped some structural tasks and hurt others, and hurt three of four downstream tasks. Mixed, old model. https://arxiv.org/abs/2305.13062 (digits not re-verified)
- StrucText-Eval: adding hints helped modestly on its hard set (GPT-4o 51.1 → 54.2), few-shot examples helped much more (→ 69.5). https://arxiv.org/abs/2406.10621 (digits not re-verified)
- ONTO's accuracy claim is conditional on format context being provided. https://arxiv.org/abs/2604.17512
- Matveev's "prompt tax": explaining an unfamiliar format costs tokens that only amortise over long content. https://arxiv.org/abs/2603.03306

Reading **(my reasoning)**: a legend is needed in proportion to how positional and symbolic the format is. Our lines are mostly self-labelling (function-call syntax, `→ value`, `ms`), so the items that actually need defining are few: `n/m calls`, `#N`, `×N`, the two times, `full:`. C4 and C7 remove some of those. What remains fits in `--help` and in the agent's instructions, where it is paid once and cached, instead of on every output. Whether a one-line legend on each `show` improves answers enough to pay for itself is not answered by any source.

---

## 7. Open questions that need our own measurement

Suggested harness: a fixed set of 30–50 questions over 5–10 recorded traces (which call threw; what did call #N return; which call was slowest; how many times was `f` called; who called `f`; what is the parent of #N), each answered from one output variant, scored exactly, on the Claude and OpenAI models our users run. Report accuracy with intervals and input tokens counted with the provider's own counter (Anthropic's count endpoint, `tiktoken`).

1. **Path once vs path per line (C1).** Does the agent still open the right file and line when lines carry only `transfer.ts:282`? Compare: full path per line; basename plus `files:` block; header line per run.
2. **Time format (C2).** Whole ms vs integer `us` vs current decimals, on "which is slowest" and "how long did X take" questions. Does `0ms` on most lines cause wrong answers? Is dropping the start offset by default safe?
3. **Depth.** Accuracy of parent/ancestor questions at depth 5, 15, 30, 60 for: 2-space indentation; 1-space indentation; flat list with parent id; rebased sub-trees via `--under`. No published number exists.
4. **Legend.** No legend vs a one-line legend on each output vs legend only in `--help`/instructions. Measure accuracy and total tokens over a multi-call session, not one call.
5. **Symbols vs words (C4, D1).** `✗`/`⇢`/`Σ` vs `threw`/`http`/`total`: any difference in correct identification of errors and outgoing requests? Cost is settled; meaning is not.
6. **Opaque arguments (C3).** `(…)` vs type names vs omission: does the agent wrongly conclude a function takes no arguments?
7. **Fold lines (K4).** Is `×14  first(…) → … last(…) → …` read as 14 calls, and are the first/last values attributed correctly? Does the agent ask to expand when it should?
8. **`n/m calls` (C7).** Is `8/31 calls` misread without the word `shown`?
9. **Budget (C5).** What default line or character budget for `show` minimises total tokens across a debugging session, counting the follow-up calls a tighter default causes? Anthropic's post names this trade-off ("Lots of redundant tool calls might suggest some rightsizing of pagination or token limit parameters is warranted") but gives no number.
10. **Claude counts on real output.** Section 2 used generic strings and billed usage. Re-count real `list` and `show` output with the count endpoint on the models in use before fixing any budget.

## 8. Looked for and not found

- A benchmark of LLM comprehension of call trees, stack traces or tracing output in different text layouts.
- Numbers for accuracy against indentation depth.
- A measurement of whether a legend improves comprehension of a compact tool output on current models.
- OpenAI first-party guidance on tool-result identifiers, pagination or truncation.
- An offline tokenizer from Anthropic for current Claude models.
- An independent replication of the TOON comprehension benchmark on frontier models.
- Token or accuracy figures behind the Chrome DevTools format, or behind aider's repo map layout.
- Primary descriptions of LLM-oriented text output for pprof, speedscope, OpenTelemetry tooling, Sentry or Datadog.
