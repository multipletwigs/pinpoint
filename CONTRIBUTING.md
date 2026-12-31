# Contributing

## Pull request titles

Pull requests are squashed, so the title becomes the commit message and decides the next version. Start it with a type:

| Title | Next release |
| --- | --- |
| `fix: keep the last trace when clearing`, or `perf:`, `revert:` | patch |
| `feat: add clear --except` | minor |
| `feat!: drop Node 22` | major |
| `refactor:`, `docs:`, `test:`, `build:`, `ci:`, `chore:` | none on its own |

## Releases

A release pull request opens by itself after the first merge that needs one and changes a package, and is updated with every merge after that. `packages/pinpoint` (npm) and `packages/pinpoint-go` (Go) each have their own version, tagged `node/v<version>` and `packages/pinpoint-go/v<version>` (Go requires the directory in its tag). Merge one to release it:

- **usepinpoint:** CI runs, then the version is published to npm, and copied to GitHub Packages as `@multipletwigs/usepinpoint`.
- **Go recorder:** the tag is the release. A published Go version can never be changed. A second pull request then makes `usepinpoint` use it; merge that too. From v2 the Go module path has to end in `/v2`, so do not merge a 2.0.0 release without that change.
