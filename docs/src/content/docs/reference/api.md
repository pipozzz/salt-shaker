---
title: API and tokens
description: Call Salt Shaker from scripts and CI with a personal API token.
---

Everything the web UI does goes through Salt Shaker's HTTP API, and scripts or CI jobs can use it too, with a **personal API token**.

## Tokens

On **API tokens**, name a token after the job that uses it, pick when it expires (30 days, 90 days, a year or never) and **Make a token**. It's shown once; Salt Shaker keeps only a hash. **Revoke** stops it right away.

A token acts as you: your role, the minions you're [limited to](/salt-shaker/reference/roles/#limiting-what-someone-can-run-on), the [approvals](/salt-shaker/guide/changes/#approvals) your commands need, and the [audit log](/salt-shaker/guide/users-audit/#audit-log) shows what it did under your name. It stops working when your account is disabled or loses its role. A token can't be used to make or list tokens; that takes signing in.

Send it as a bearer token:

```bash
curl -s https://salt.example.com/api/me -H "Authorization: Bearer $SALT_SHAKER_TOKEN"
```

## Examples

Run something, as on [Run](/salt-shaker/guide/run/) (a lowstate, as salt-api takes it):

```bash
curl -s https://salt.example.com/api/salt \
  -H "Authorization: Bearer $SALT_SHAKER_TOKEN" -H "Content-Type: application/json" \
  -d '{"client":"local","tgt":"web-*","fun":"state.apply","kwarg":{"test":true}}'
```

Roll a change out in batches, from a deploy pipeline (see [Changes](/salt-shaker/guide/changes/)):

```bash
curl -s https://salt.example.com/api/changes \
  -H "Authorization: Bearer $SALT_SHAKER_TOKEN" -H "Content-Type: application/json" \
  -d '{"reason":"Deploy '"$CI_COMMIT_SHORT_SHA"'","target":"web-*","targetType":"glob","fun":"state.apply","arg":["webserver"],"kwarg":{},"batchSize":"25%","maxFailures":0}'
```

It answers with the change (`{"change":{"id":42,"status":"queued",…}}`); `GET /api/changes/42` reports its status (`running`, `done`, `stopped`, `failed`, or `pending` while it waits for approval) and each minion's outcome.

Read the vulnerability report, or export it as CSV:

```bash
curl -s "https://salt.example.com/api/vulns?wait=0" -H "Authorization: Bearer $SALT_SHAKER_TOKEN"
curl -s "https://salt.example.com/api/vulns/export?severity=critical,high&fix=1" -H "Authorization: Bearer $SALT_SHAKER_TOKEN" -o vulns.csv
```

In the report, `totals` has the number of distinct CVEs (`cves`) and of findings (`findings`), and each entry of `minions` has the same two for that minion. A finding is one vulnerability in one package version on one minion, which is a row of the export without filters. A vulnerability that names no CVE counts as one.

The export has a row per finding. `fix=1` keeps the rows with a fixed version to install, `fix=0` those without one on that minion and `fix=inactive` those in a [kernel that isn't running](/salt-shaker/guide/vulnerabilities/#kernels), with a fix or without; leave it out for all of them. The last column, `kernel`, is `running`, `not running`, `not a kernel` or `running kernel unchecked`, and empty for other packages.

In the JSON, `kernel` on a finding, a vulnerability or a minion's package is `running`, `not-running`, `not-a-kernel`, `unmatched` (another kernel than the running one, but nothing tells whether that one has the same vulnerability, so this one counts) or `null`. On a vulnerability it's `not-running` only when that's so for all its findings, and on a package `unmatched` when that's so for any of them. On a minion, `kernel` is the running kernel's release, `kernelInstalled` says whether an installed package provides it, and `kernelChecked` whether its own vulnerabilities are among the findings; `false` doesn't mean that it has none. All three are `null` in a scan from before it asked for the running kernel. On systems without kernel labels (Alpine, and those OSV.dev doesn't cover), `kernel` still has the release and the other two are `null`. `fixable` leaves out the kernels that aren't running, and `counts.inactive` is the number of vulnerabilities found only in those.

`ubuntu` on a finding is [Ubuntu's own status](/salt-shaker/guide/vulnerabilities/#ubuntus-own-status) of one without a fix on an Ubuntu release: `pending`, `needed`, `deferred`, `ignored`, `needs-triage`, `affected`, `not_affected`, `fixed`, `pro` (Ubuntu only has one under Ubuntu Pro) or `unknown`. It's `null` for every other finding, and everywhere when the server has it turned off. On a vulnerability it's the status its findings share, or `differs`. `ubuntuAsOf` is when the status was read, if it couldn't be read again for too long, and otherwise `null`. No status changes `fixable` or a count. The statuses are looked up after the report is ready, which `updating` and `wait` don't cover: `ubuntu` on the report has `lookingUp`, its `progress`, and how many CVEs couldn't be read and why (`failed`, `error`; `failed` is 0 when the lookup stopped before it could count them); it's `null` when the lookup is turned off. The export doesn't have the statuses.

## Endpoints

| Endpoint | What it does |
| --- | --- |
| `GET /api/me` | who the token belongs to, their role and limit |
| `POST /api/salt` | one salt-api lowstate (`local`, `local_async`, `runner`, `wheel`), checked against your role and limit |
| `GET /api/history/jobs`, `GET /api/history/jobs/:jid` | the job history, and one job with every minion's return |
| `POST /api/changes`, `GET /api/changes/:id`, `POST /api/changes/:id/stop` | batched rollouts and approvals |
| `GET /api/vulns`, `GET /api/vulns/export`, `GET /api/vulns/packages?q=` | the vulnerability report, its CSV, and where a package is installed |
| `GET /api/integrity`, `GET /api/falco/events` | the [integrity check](/salt-shaker/guide/integrity/)'s new findings and each minion's last check, and Falco's alerts (`?minion=`, `?priority=`, `?before=<id>`) |
| `GET /api/minions` | every accepted minion as the server keeps it: the grains the fleet pages use, whether it answered the last status check (`up`, with `statusAt` for when that was), and its latest compliance check and patch scan |
| `POST /api/minions/refresh` | the same, after asking the master for keys, grains and who answers right now |
| `GET /api/history/compliance/minions`, `GET /api/history/updates/minions` | each minion's latest compliance check and patch scan |
| `GET /api/audit`, `GET /api/audit/export` | the audit log (admins and operators) |

Errors come back as JSON, `{"error": "…"}`, with 401 for a missing, unknown or expired token and 403 for what your role or limit doesn't allow.
