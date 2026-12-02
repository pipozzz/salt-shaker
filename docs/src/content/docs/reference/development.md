---
title: Development
description: Run the server and UI locally, and the commands you'll need.
---

```bash
cp .env.example .env    # points at the lab's salt-api
cd lab && docker compose up -d master web-01 web-02 db-01 && cd ..
npm run dev:server      # API on :3100
npm run dev             # UI on :5173, proxies /api to the server
```

| Command | |
| --- | --- |
| `npm test` | unit tests (vitest); the database tests also run on Postgres when `TEST_POSTGRES_URL` is set, as in CI |
| `npm run test:later` | the unit tests again with the clock a year ahead, as CI runs them, to catch tests that depend on today's date |
| `npm run lint` / `npm run typecheck` | oxlint / TypeScript |
| `npm run build` / `npm run build:server` | UI → `dist/`, server bundle → `dist-server/` |
| `npm run db:generate` | after changing `server/db/schema.*.ts` (keep the SQLite and Postgres schemas in sync), generates migrations for both |
| `npm run release -- X.Y.Z` | cuts a release from the notes at the top of `CHANGELOG.md`: see [Releases](#releases) |

The stack is React 19, Vite, TypeScript and Tailwind CSS 4 on the front end, and Hono, Better Auth and Drizzle on the server.

- `src/api/`: salt-api client, the transports (server, direct, demo mock) and SSE.
- `src/pages/`, `src/components/`: the UI.
- `src/lib/`: session, permissions, job tracking and risk rules.
- `server/`: config, auth, request policy (`policy.ts`), roles, the salt-api service client and the database.

## Releases

Write the notes at the top of `CHANGELOG.md`, under `## X.Y.Z` or `## Unreleased`, then run `npm run release -- X.Y.Z` on an up-to-date `main` (the notes may still be uncommitted). The script needs `gh` signed in. It:

1. puts the notes and the version bump in `package.json` on a `release/X.Y.Z` branch and opens the "Release X.Y.Z" pull request, because `main` only takes changes through pull requests;
2. waits for the required checks and squash-merges it;
3. tags the merge commit `vX.Y.Z` and creates the GitHub release with the same notes.

The tag's CI run then publishes the `X.Y.Z` and `X.Y` images. If a check fails or the script stops, fix what's needed and run the same command again: it continues from where it stopped.

Bump the patch version for fixes only, and the minor version for new features, settings, migrations or API changes.

## These docs

The docs are an [Astro Starlight](https://starlight.astro.build) site in `docs/`.

```bash
cd docs && npm install && npm run dev
```

## salt-api quirks

A few salt-api behaviours (seen on Salt 3007) that the client handles:

- `/events` rejects `?token=`, so the UI reads the SSE stream with `fetch` and an `X-Auth-Token` header.
- `/events` keeps one of salt-api's threads busy per client, and slow runners (`manage.status`, `jobs.list_jobs`) keep a master worker each. So the server holds a single `/events` connection and fans it out to browsers (`server/events.ts`), and every call goes through `SaltService.call`, which limits how many run at once, gives up after `SALT_API_TIMEOUT` and shares identical runner and wheel reads (`server/salt.ts`).
- `jobs.lookup_jid` wraps state returns in `{outputter, data}`. Runner jobs come back under `<master>_master`.
- jids use the master's local time. The UI learns the offset from wheel replies (`_stamp` is UTC).
- `key.gen_accept` replies `success: true` with an empty dict when the key already exists.
