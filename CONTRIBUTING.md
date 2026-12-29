# Contributing to Cleo

Issues and pull requests are welcome, in English or Chinese.

## Report a problem or suggest a change

Open an [issue](https://github.com/StDoses72/Cleo-AI-agent/issues) with:

- your platform and Cleo version (**Settings → About and updates**)
- the client and model in use
- the steps, what you expected, and what happened

Remove API keys and private code from logs and screenshots before attaching them.

## Set up

Follow [Run from source](docs/guide/getting-started.en.md#run-from-source). You need Python 3.12 and Node.js 24. To work on the interface without a client account, use the [demo data](docs/guide/getting-started.en.md#browse-the-interface-with-demo-data).

## Find your way around

| Area | Start with |
| --- | --- |
| System overview | [Architecture](docs/development/architecture.en.md) |
| Python backend, `cleo/` | [Backend guide](docs/development/backend.md) (Chinese) |
| Desktop client, `ui/` | [Desktop client](ui/README.md) (Chinese) |
| Reasons behind a design | [Decision records](docs/adr/README.md) (Chinese) |
| Tests, conventions, dependencies | [Development guide](docs/development/README.md) (Chinese) |
| Guidance for coding agents | [AGENTS.md](AGENTS.md) |

## Make a change

1. Branch from `main`.
2. Add a regression test for new behavior. Changes to sessions, provider protocols, or the desktop protocol also need a test of restart and recovery.
3. Update the Chinese and English documentation in the same pull request when users will see the change.
4. Run the checks:

   ```sh
   python -m ruff check cleo tests
   python -m pytest -q
   npm --prefix ui run typecheck
   npm --prefix ui run test:backend
   npm --prefix ui run test:context
   npm --prefix ui run smoke
   ```

5. Review `git status --short` and `git diff --check`, and leave out local configuration, credentials, logs, and caches.
6. Open a pull request that says what changes for the user and which checks you ran.

Cleo is released under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). See [NOTICE](NOTICE) for earlier MIT-licensed contributions.
