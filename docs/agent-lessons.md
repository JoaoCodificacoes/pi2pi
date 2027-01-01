# Agent Lessons — how to work with coding agents in this repo

Distilled from a cross-project analysis of ~1,240 merged PRs across three
agent-driven repos (frontend, backend Go, Rust trading engine). This file
records the project-agnostic lessons worth carrying into π2π from day one,
what the recurring failure modes were, and what guardrails actually paid for
themselves.

## Failure modes that recur everywhere

1. **Merge skew.** The agent works on a stale branch snapshot; `main` moves
   (or the spec changes) and the code no longer compiles or the contract no
   longer matches. Worst case: two PRs independently allocate the same
   unique resource (e.g. duplicate migration versions) and both merge green.
   *Mitigation:* re-verify against latest `main` before merging; make unique
   resource allocation testable offline (e.g. a test asserting protocol
   message IDs / chunk ledger versions are unique).
2. **Flaky tests.** Tests that depend on wall-clock time, real timers,
   network timing, or execution ordering pass on the author's machine and
   fail CI later — often on someone else's PR. *Mitigation:* injected
   clocks, deterministic fakes for the WebRTC channels, no `sleep`-based
   assertions.
3. **Rules exist but aren't run.** Agents push code that violates lint /
   architecture rules that already pass in CI — because the agent never ran
   them locally. *Mitigation:* one `scripts/check.sh` that runs exactly what
   CI runs, and the discipline to run it before every push.
4. **Silent false-green.** Tests pass but assert nothing that matters
   (e.g. acceptance runs that never check the transfer actually copied the
   bytes, or CI gates that skip themselves). *Mitigation:* acceptance tests
   must assert the observable outcome (bytes received = bytes sent, Merkle
   root verified); CI must fail loudly on skip.
5. **Spec/doc drift.** Code changes, `SPEC.md` / `PLAN.md` don't. Later a
   doc checker is bolted on, which itself drifts. *Mitigation:* treat the
   spec as a contract — when the wire protocol changes, the spec, the tests,
   and any docs that reference it change in the same PR.
6. **Guardrail churn (the meta-failure).** Guardrails are code: they have
   bugs, they drift from each other, and over-tight ones block progress. The
   observed pattern across all three projects: bursts of PRs adding ever
   more checkers, followed by bursts relaxing them (WIP/complexity caps had
   to be raised 6 separate times in one case). *Mitigation:* few,
   high-leverage, tested guards; add more only when a failure recurs.

## Guardrails that actually prevented recurrence

- **Secret scanning** in pre-commit + every CI job. Zero leaked secrets in
  ~1,240 merged PRs. Cheap, adopt first.
- **`check.sh` local = CI parity**, with a meta-test asserting the two stay
  in sync. The single highest-leverage practice; when it drifted, main broke.
- **Architecture tests as code** (boundaries, forbidden patterns, file-size
  ratchets, no raw env reads). Enforced by the compiler/test runner, not by
  review memory.
- **Lint rules as migration tools**: "consolidate X onto Y with a lint
  guard" permanently prevented the old pattern from reappearing.
- **Contract parity jobs** between coupled components. For π2π: the wire
  spec and both peers' implementations must be checked against each other
  in CI from the first cross-package PR onward.
- **Fail-loud CI**: any skipped job or `continue-on-error` in a gate job is
  itself a failure.

## What NOT to carry over

- Pre-emptive guardrail mountains. Start with 4–6 guards (secret scan,
  format/lint, spec parity, architecture boundaries, CI parity, flake
  policy) and grow only on actual recurrence.
- Hard WIP/complexity caps with low defaults — they blocked the merge queue
  in every project that tried them.
- Per-doc-type drift checkers — one consolidated docs check beats five
  bespoke ones.
- Untested guard scripts. A guard that can silently pass (or silently
  skip) is worse than no guard.
- Project-specific domain rules from other repos (hot paths, billing,
  request budgets). π2π's domain rules belong in `SPEC.md`/`PLAN.md` and the
  code they govern, not copied from elsewhere.

## PR discipline that worked

- PR descriptions with mandatory **Proof** (before/after, quoted output)
  and **Blast radius** sections.
- Reproduce first, fix second — a fix for an unreproduced failure is a guess.
- Companion PRs instead of pushing to another session's branch.
- Short AGENTS.md (rules) + longer docs/ file (rationale) — the split every
  converged-on project arrived at.
