# Contributing

## Versions

Node.js and Go share the first two numbers, so Pinpoint 2.3 does the same for both. The last number is each one's own.

| Pull request title | Next version |
| --- | --- |
| `fix(go): keep the order of goroutines` | Go 2.3.1; Node.js stays |
| `feat(node): record worker threads` | Node.js 2.3.1; Go stays |
| `feat(go,node): record database calls` | 2.4.0 for both |
| `feat(go,node)!: rename pinpoint.json` | 3.0.0 for both, as for any title with `!` |

- `feat`, `fix`, `perf`, `refactor` and `revert` must say `(go)`, `(node)` or `(go,node)`. The viewer and the reading commands serve both, so they are `(go,node)`.
- `refactor`, `docs`, `test`, `build`, `ci` and `chore` do not release anything.
- Pull requests are squashed, so the title is the commit message and the line in the release notes.

`usepinpoint` 2.3.x uses the newest `pinpoint-go` 2.3.x, so a Go fix needs no npm release.

## Releases

`scripts/release.mjs` runs on every push to `main`. It keeps one release pull request open with the next versions. Merge it to release them:

1. Each new version is tagged, `node/v2.3.1` or `go/v2.3.1`, with a GitHub release. The tag is the whole release for Go.
2. CI packs the npm package, installs both sides the way a user would, and records a Go program.
3. `usepinpoint` is published to npm and copied to GitHub Packages.

A published version can never be changed. If step 2 fails, fix it and release the next one.
