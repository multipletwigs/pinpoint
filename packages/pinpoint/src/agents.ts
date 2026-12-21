import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const BEGIN = "<!-- BEGIN:pinpoint-agent-rules -->";
const END = "<!-- END:pinpoint-agent-rules -->";

/**
 * The block `pinpoint run` keeps in a project's AGENTS.md or CLAUDE.md. Without it an agent does not
 * know traces exist, and reads the code where it could have read what ran. It is the same on every
 * machine, so a checked-in file does not change between people.
 */
export const AGENT_RULES = `${BEGIN}
## Pinpoint: what the code did when it ran

This project is recorded with Pinpoint (\`pinpoint\`, or \`npx usepinpoint\` where it is not installed). Each request, timer tick and job is a trace: every call with its arguments, result, error and timing, and every outgoing HTTP request.

- Back every claim about what the code does with a trace: name the trace and call it comes from ("trace 24, call #27"). If no trace shows it yet, record one before you say it.
- Before fixing a bug or changing what the code does, read what ran instead of guessing from the code: \`pinpoint list\`, then \`pinpoint show <trace>\` and \`pinpoint call <trace> <n>\`.
- Record anything that runs the code by putting \`pinpoint run\` in front of it: \`pinpoint run pnpm dev\`, \`pinpoint run node repro.js\`. \`pinpoint clear\` first leaves only your run in the list.
- Before writing a script to count, search or compare calls, use the commands that already do it: \`pinpoint top\` (totals per function), \`pinpoint find <text>\` (where a value appears), \`pinpoint diff <trace> <trace>\` (two runs). Quick calls show only as counts (\`×N\`); \`pinpoint detail full\` writes them all on the next trace, no restart.
- \`pinpoint pause <app>\` quiets an app that floods the list; \`pinpoint resume\` when you need it again. To explain a trace to a person, group it into named spans with \`pinpoint human <trace>\`.
- Run \`pinpoint --help\` before first use: it explains the output and every command. \`node_modules/usepinpoint/dist/docs/\` has the reference for the installed version.
${END}
`;

/**
 * The AGENTS.md or CLAUDE.md that `pinpoint run` keeps the block in: the nearest one from `from` up to
 * the repository root, AGENTS.md first. Outside a repository only `from` itself is looked in. None is
 * created: a project without one has not asked for agent instructions.
 */
export function agentRulesFile(from: string): string | undefined {
  const dirs: string[] = [];
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (existsSync(path.join(dir, ".git"))) break;
    if (dir === path.dirname(dir)) {
      dirs.length = 1;
      break;
    }
  }
  for (const dir of dirs) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const file = path.join(dir, name);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

/** Puts AGENT_RULES in `file`, in place of an earlier copy between the markers, or at the end. Leaves the rest of the file as it was. */
export function writeAgentRules(file: string): "added" | "updated" | "unchanged" {
  const text = readFileSync(file, "utf8");
  const start = text.indexOf(BEGIN);
  const end = start === -1 ? -1 : text.indexOf(END, start);
  let next: string;
  if (end !== -1) {
    const after = text.slice(end + END.length).replace(/^\r?\n/, "");
    next = text.slice(0, start) + AGENT_RULES + after;
  } else {
    next = text === "" ? AGENT_RULES : `${text.replace(/\s*$/, "")}\n\n${AGENT_RULES}`;
  }
  if (next === text) return "unchanged";
  writeFileSync(file, next);
  return end !== -1 ? "updated" : "added";
}
