# Release engineering work log

## 2026-11-29 — Resume continuous delivery

- Started from candidate branch `forge/business-owner-delivery-2026-11-29`, commit `cab05be`; base candidate `7cb8ac5` is an 11-commit descendant of `main`.
- Confirmed `main` is clean at `ccecb6a`; no merge or push performed.
- Previous check on `main`: TypeScript typecheck and ESLint passed. The whole Vitest run was stopped after more than three minutes because the restricted Windows test environment caused local HTTP failures, symlink/junction `EPERM`, cleanup errors, and long waits. This is not a passing test result.
- Focused tests with a short temporary path: command policy 11/11 passed; Forge tool server 7/7 passed. OpenCode server supervisor 0/6 passed in that environment due fixture directory cleanup `EPERM` and child cleanup checks; test-reported child PIDs were absent when checked afterward.
- Candidate worktree had no dependencies. Creating a junction to the existing `node_modules` was denied. No dependency install or native rebuild had yet occurred.
- Updated README for actual current product scope, Windows setup, safe user-data isolation, and unverified acceptance limits (`cab05be`).
- Requested ongoing independent reviews from architecture, security, and client acceptance specialists. They are read-only and will report evidence against this candidate.
- Next: candidate `npm ci --ignore-scripts`; lifecycle scripts remain disabled to avoid an unauthorized native SQLite rebuild.

## 2026-11-29 — Candidate toolchain and blockers

- `npm ci --ignore-scripts` completed in the delivery worktree: 548 packages added, 549 audited. It did not run native or package postinstall scripts. npm reported 24 advisories: 11 moderate, 10 high, 3 critical; dependency remediation is assigned in a separate worktree.
- Candidate `npx tsc --noEmit` passed.
- Candidate `npm run lint` passed.
- Candidate focused tests passed 54/54 across `forge-tool-server`, execution profiles, UI acceptance render, model picker, and plan merge.
- Candidate `npx vite build` passed for renderer, Electron main bundle, and preload. Rollup emitted two non-fatal PURE-annotation warnings from Zod.
- Candidate installer/runtime checks remain blocked: lifecycle scripts were intentionally skipped, so the SQLite Electron binding and downloaded OpenCode executable are unavailable. Authorization to run these scripts has been requested; no answer has arrived yet.
- Independent security review found a P1 hard-link disclosure: read/search can expose the target of an outside hard link. A focused remediation/test task is assigned in `forge/security-hardlink-reads-2026-11-29`.
- Independent architecture/security review found two further release blockers: OpenCode binary path inside ASAR is not spawnable as-is, and local command cancellation/disposal can leave descendants running. Both fixes are assigned in `forge/runtime-packaging-hardening-2026-11-29`.
- Independent architecture/client review found structured inter-agent message brokering, handoffs, and a communication UI absent; parallel independent tasks exist, but full multi-agent coordination acceptance remains open.
- `npm audit` on the candidate failed (24 advisories); details are being triaged. No `npm audit fix --force` or automatic broad upgrade was run.
