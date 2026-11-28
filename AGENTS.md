# Agent notes for this fork

## Where work goes

This checkout is the `izjenie/open-higgsfield` fork. All commits, merges and pushes go
to `origin` (`https://github.com/izjenie/open-higgsfield.git`) only.

- Do not open pull requests, and do not push or propose changes to `upstream`
  (`TechBeme/open-higgsfield`), the original project.
- `upstream` may exist as a remote for fetching reference; never push to it.

## Never push directly to `main`

`main` is never a working branch. Every change goes on its own branch and is pushed
there (`git push origin <branch>`).

Only merge into `main` when the user asks with the exact message **"merge dengan main"**.
Until then, `main` is read-only for the agent: no direct commits, no direct pushes.

When that request arrives, do it this way:

1. Verify on the branch: typecheck, full test suite, `next build`.
2. Fast-forward or merge the branch into `main` locally.
3. Re-run verification on `main`.
4. Push `main` to `origin`.