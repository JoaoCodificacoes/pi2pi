# AGENTS.md — π2π

Working rules for coding agents in this repo. Detail and rationale live in
[docs/agent-lessons.md](docs/agent-lessons.md); keep this file short.

## Verification

- Run `scripts/check.sh` before pushing. It must run everything CI runs and
  list anything it could not run. A check nobody has seen fail proves nothing.
- Drive the changed feature end-to-end and quote what you saw (logs, transfer
  output, assertion output). "Tests pass" is not proof.
- Prove the failure first: reproduce the bug or the failing check before
  writing the fix. No repro, no fix.
- Prefer offline/deterministic tests. No wall-clock, no real timers, no
  dependence on test ordering. Inject clocks and fakes.

## PRs

- Branch off the latest `main`; re-verify if `main` moved under you.
- Every PR description states: why, what, proof (before/after), and blast
  radius (what else this can break).
- CI must be green with no skipped jobs. A silently skipped job is a red job.
- Never force-push, rewrite, or commit to a branch another session owns; open
  a companion PR instead.

## Guardrails

- Start with the few high-leverage checks (see agent-lessons.md). Add a new
  guard only after a failure actually recurs — never pre-emptively.
- Every guard script gets its own test. An untested guardrail is worse than
  none: it breaks silently.
- Treat specs and docs as contracts: when `SPEC.md` or `PLAN.md` changes,
  update the code/tests that reference them in the same PR.

## Secrets

- Secrets never appear in code, logs, commits, or PR bodies. Encrypted at
  rest only; owner approval required to apply any secret.
