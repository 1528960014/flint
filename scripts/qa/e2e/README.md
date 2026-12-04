# Flint browser smoke harness

`flint_e2e.py` drives a **built** Web UI over a local static server with a mocked Tauri bridge. It is a
visual and runtime smoke test for the surfaces that static checks cannot see: console errors, page
exceptions, legacy brand copy, horizontal overflow, broken images, and light/dark capture coverage.

It is not a replacement for Desktop IPC tests. The mocked bridge returns fixtures, so an IPC mismatch
still has to be caught by `scripts/qa/ipc-dangling-check.mjs` and the Rust test suite.

## Prerequisites

- Python 3.11+ with Playwright installed (`python -m pip install playwright`).
- Google Chrome, or pass `--chrome` / set `FLINT_CHROME`.
- A built frontend directory containing `index.html`. The default is
  `<repo>/dist` (or `FLINT_E2E_DIST`); use `--dist` for any other build.

The harness does not run `pnpm build` and does not need a running Vite server.

## Run

```powershell
python scripts/qa/e2e/flint_e2e.py
python scripts/qa/e2e/flint_e2e.py --dist path/to/dist --out tmp/flint-qa-shots/gate/e2e
python scripts/qa/e2e/flint_e2e.py --headed
```

Screenshots and `audit_telemetry.json` are written to `--out`
(default `tmp/flint-qa-shots/e2e`).

Assert an existing telemetry file without launching a browser:

```powershell
python scripts/qa/e2e/flint_e2e.py --assert-only --telemetry tmp/flint-qa-shots/e2e/audit_telemetry.json
```

## Assertions

The run fails when any of these are true:

- a console `error` or uncaught page exception was recorded;
- a captured page contains the retired product name or `任务看板` text;
- a captured page has horizontal overflow, a broken image, or a capture is missing;
- a required surface is missing its light or dark capture;
- the core Automations, Sparks, Subagents, or Items navigation did not open;
- dark mode was never verified.

Required light/dark pairs are listed in `REQUIRED_DARK_PAIRS` in the script. Add a pair there when a
new user-facing surface becomes part of the smoke contract.

Exit codes: `0` passed, `1` assertions failed, `2` setup failed (missing dist or Chrome).

## Gate integration

`pnpm flint:gate --e2e` runs this harness after the static gate. The default gate skips E2E because it
needs a built dist and Chrome; a skipped E2E step is reported as `SKIPPED`, not `PASS`.
