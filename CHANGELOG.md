# Changelog

## Unreleased

**Vulnerabilities**

- **What you can fix now, apart from what has no fix yet**: the Vulnerabilities page starts with **Fix available** and **No fix yet**, each with its critical and high counts, in place of **Critical**, **High** and **With a fix available**. With **Kernel not running**, below, they add up to every vulnerability found; one with a fix on only some of its minions counts as **Fix available**. The **Fix available** checkbox is now a choice that also has **No fix yet**, for the list and the CSV export (`fix=0`). Old links with `fix=1` keep working. See [Reading the results](https://pipozzz.github.io/salt-shaker/guide/vulnerabilities/#reading-the-results).
- **Kernels that aren't running no longer count as fixable**: a scan now also asks each minion which kernel it runs (`uname -r`), and kernel packages on Ubuntu, Debian, AlmaLinux and Rocky Linux are labelled *running kernel*, *kernel not running*, *not a kernel* (headers, tools or `linux-libc-dev`) or *running kernel unchecked*. Vulnerabilities that are only in a kernel that isn't running, such as the one kept after an upgrade, stay listed under **Kernel not running**, with a count and a filter of their own (`fix=inactive`). They're out of **Fix available**, the **Upgrade** button, Patches, fix deadlines and alerts; a scheduled scan's summary and message name them apart. After a kernel upgrade, the old kernel counts until the minion reboots. A vulnerability of another kernel counts as before unless OSV.dev's records settle it for the running one: in a container, for example, or when OSV.dev has no records for the running kernel. The minion's page says so when its running kernel can't be checked. See [Kernels](https://pipozzz.github.io/salt-shaker/guide/vulnerabilities/#kernels).
- **Why there is no fix yet, on Ubuntu**: *no fix yet* is now followed by Ubuntu's own status: *fix on its way*, *needs fixing*, *deferred*, *won't be fixed* or *not assessed yet*, for example. It's in the list, in an opened vulnerability and on each minion. The server reads it from the files Canonical publishes with its [security notices](https://github.com/canonical/ubuntu-security-notices) (CC BY-SA 4.0), after the report is ready, and keeps it for 12 hours. It changes no count, and nothing is hidden by it. When a status can't be read, the page says so and keeps the last known one with its date. The API has `ubuntu` and `ubuntuAsOf` on findings and vulnerabilities. See [Ubuntu's own status](https://pipozzz.github.io/salt-shaker/guide/vulnerabilities/#ubuntus-own-status).
- The CSV export has a new last column, `kernel`. The API has `kernel` on findings, vulnerabilities and packages, and each minion's running kernel with whether it's installed and checked (`kernelInstalled`, `kernelChecked`).
- **How many CVEs, and how many findings**: the Vulnerabilities page says above the list how many distinct CVEs there are in how many package findings, for example *2,964 CVEs in 5,668 package findings*, and so does each minion's list. A finding is one vulnerability in one package version on one minion, a row in the CSV export, so a second installed kernel adds many findings but few CVEs. `GET /api/vulns` has both numbers, in `totals` and for each minion.
- When a record names no CVE, its CVE is read from its id, such as `UBUNTU-CVE-2024-2511`, so the export's `cves` column has it, and a CVE that several distributions list counts once.
- With two versions of a package installed on a minion, such as two kernels, the lists of its findings no longer risk repeated or missing rows.
- The Overview's **Critical & high vulns** is now **Critical & high to fix**: it counts the ones with a fix and takes its colour from them, with how many have none below. It's grey, not green, while some are left without a fix or on a kernel that isn't running.
- A minion's count of vulnerabilities with a fix no longer misses one that is in several packages and fixed in only some of them.
- **Less to download for packages with thousands of matches**: when one package matches thousands of vulnerabilities, as an Ubuntu kernel does, the server now gets the whole list from OSV.dev as ids. Before, everything after the first 1,000 came as full records, about 77 MB for every 150, each time the package was checked. The list for Ubuntu's `linux` 7.0.0-48.48 (2,964 matches) is now three requests and 217 KB. The details of each vulnerability are still downloaded the first time it turns up, then cached.

**Upgrading**

- Adds the `ubuntu_status` table; the migrations run on start.
- With Ubuntu minions, the server now also calls `https://raw.githubusercontent.com`, for Ubuntu's own status of CVEs without a fix. Only CVE numbers are sent. The first lookup downloads about 150 MB for all the CVEs of an Ubuntu kernel, later ones only what changed. `UBUNTU_VEX_URL=off` turns it off, or point it at a copy of the files. Where a firewall blocks the address, everything else works as before.
- Kernels are labelled after each minion's next vulnerability scan, and count as before until then. The number of vulnerabilities with a fix, its line in the trend and the fix deadlines may step down with that scan. So may **No fix yet**: unfixed ones only on a kernel that isn't running move to **Kernel not running**.
- For packages with more than 1,000 matches, the details of some vulnerabilities are downloaded once more after upgrading.

## 1.56.0

**Integrity**

- **Signs of a break-in**: a new **Integrity** page and schedule kind **Integrity check**, which reads each minion with one osquery query. A minion's first check is its baseline. Later checks report new SSH keys, accounts that can log in, sudo rules, cron jobs, running services, listening ports, logins from new places and processes whose program was deleted. A second uid 0 account, `/etc/ld.so.preload`, programs running from `/tmp`, `/var/tmp` or `/dev/shm` and setuid files there are reported from the first check. A finding stays, marked *gone*, after it disappears from the minion, until an admin accepts it. **New baseline** starts a minion over. The page offers to schedule the check every six hours. See [Integrity](https://pipozzz.github.io/salt-shaker/guide/integrity/).
- **Falco**: **Install on minions** installs [Falco](https://falco.org) with its modern eBPF probe (apt or dnf/yum) and has it post its alerts to `/api/ingest/falco/<token>`. The alerts are listed by minion and filtered by priority. Alerts from `FALCO_MIN_PRIORITY` (default `notice`) are kept, and from `FALCO_NOTIFY_PRIORITY` (default `warning`) they notify, once per rule and minion every 15 minutes. **New token** replaces the token.
- **Act on what turned up**: admins who may run `cmd.run` can act on a finding from its row: **Kill process**, **Quarantine file**, **Lock account**, **Remove key**, **Disable job**, **Stop service**, **Kill listener** or **Block address**. **Isolate**, on a minion's findings, on Falco alerts of `error` or worse and on **Minions**, cuts a minion off from everything but the Salt master; **Lift isolation** and **Lift blocks** undo it. Each action asks first, shows its script and runs as a `cmd.run` job on that minion, so it's in the job history and the audit log. What it changes is kept under `/var/lib/salt-shaker/quarantine` on the minion. Firewall rules last until a reboot.
- New notification events **Integrity check** and **Falco alerts**. The Overview lists findings as signs of a break-in and critical Falco alerts from the last day, and a minion's page says when it has either.

**Upgrading**

- Adds the `integrity_item`, `integrity_minion`, `falco_event` and `ingest_token` tables; the migrations run on start.
- The integrity check needs osquery on the minions. Falco needs a kernel with BTF (usually 5.8 or newer), and the minions must reach the server's `PUBLIC_URL`.

## 1.55.0

**Results**

- **Known errors explained, with the repair**: when a minion returns "dpkg was interrupted", the results of Run, a job, Patches and runbooks say so above the list, with the minions it hit. **Repair dpkg on N** opens Run with `cmd.run 'dpkg --force-confold --configure -a'` (with `DEBIAN_FRONTEND=noninteractive`) on just those minions, for those who may run `cmd.run`. When another apt holds the dpkg lock, the note says to wait and run again. A change's page shows the same note, and a minion's page has a **Repair dpkg** button when its last package or state run failed on it, with a badge on that job. See [Run](https://pipozzz.github.io/salt-shaker/guide/run/).
- A job's page now counts a command that exits with a non-zero code as failed, also for **Retry failed**.
- **Run again** and **Retry** keep JSON arguments with spaces, such as `env`, as one argument.

**Vulnerabilities**

- The Vulnerabilities page says which fix deadlines the server sets, or that they are off, and that `FIX_DEADLINE_DAYS` changes them.

**Upgrading**

- No database migrations.

## 1.54.0

**Vulnerabilities**

- **Fix deadlines**: a fixable vulnerability now has a deadline to be fixed by, counted from when a report first finds it on a minion with a fixed version available: 7 days for critical and 30 for high by default. Set `FIX_DEADLINE_DAYS` (for example `critical:7,high:30,medium:90`, or `off`) to change them. The Vulnerabilities page has a **Fix due** column, a **Past fix deadline** count and a filter for what is overdue or due within 3 days. A minion's row says how many are overdue, and the CSV export has a `fix_due` column. See [Fix deadlines](https://pipozzz.github.io/salt-shaker/guide/vulnerabilities/#fix-deadlines).
- The **Fix deadlines** notification tells you once when a fix is due within 3 days, and once when it's past its deadline. The Overview shows overdue fixes, as critical when a critical one is overdue, and the weekly report counts them.

**Upgrading**

- Adds the `vuln_fix` table; the migrations run on start. Deadlines count from the first scan after upgrading.

## 1.53.0

**Changes**

- **Run a finished change again, or retry it where it didn't get through**: a finished change's page has a **Run again** button, for those who may run its function. It opens Run with the change's target, function, arguments, batches and reason filled in, so you can look it over before running it. When a change failed or a rollout stopped, **Retry on N** opens Run on just the minions that didn't succeed, with the reason "Retry of change #id: …". Run's confirmation and an admin's approval, when the policy asks for it, apply as always.

**Upgrading**

- No database migrations.

## 1.52.0

**Notifications**

- **Browser notifications** (Web Push): admins get alerts as notifications from their browser, on a computer or a phone, even with Salt Shaker closed. Under **Browser notifications** on the Notifications page, tick the events and click **Turn on in this browser**; **Test** sends one and **Turn off** stops them. Every admin's other browsers are listed, with a button to stop notifications to one. Clicking a notification opens the page it's about. See [Browser notifications](https://pipozzz.github.io/salt-shaker/guide/schedules/#browser-notifications).
- They need Salt Shaker on https (`PUBLIC_URL`), and the server needs to reach the browsers' push services (Google, Mozilla, Apple) over https. On iPhone and iPad, add Salt Shaker to the Home Screen first. Messages are encrypted for the browser, and the server makes its own VAPID key on first use.

**Upgrading**

- Adds the `push_key` and `push_subscription` tables; the migrations run on start.

## 1.51.0

**Minions**

- **Upgrade a minion's packages from its page**: a minion's page has an **Upgrade packages** button, for those who may run `pkg.upgrade`. It opens Run with `pkg.upgrade` on that minion, so Run's confirmation, an admin's approval when the policy asks for it, and **Roll out in batches** apply. Once a patch scan reached the minion, the button says how many packages it found, and its tooltip says when.

**Upgrading**

- No database migrations.

## 1.50.0

**Overview**

- **Runbook runs that need someone are on the Overview**: admins see the runs waiting for their approval, other than their own. Whoever started a run paused before a step that asks first, and admins, see that it waits to go on, at which step. Runs that failed or stopped in the last day, other than ones someone stopped, show as critical, with their error, like changes.

**Upgrading**

- No database migrations.

## 1.49.0

**Runbooks**

- **Runs that wait for someone have their own card, and older runs load**: on Runbooks, **Waiting for someone** lists every run waiting for an admin's approval or for a step to go on, however old it is; a paused run is marked "waiting to go on". **Recent runs** shows the newest 50 and **Load older** brings the ones before them; it used to show the newest 50 and nothing older. `GET /api/runbook-runs` takes `before=<id>` for older pages, and answers with `more` and `waiting`.

**Upgrading**

- No database migrations.

## 1.48.0

**Changes**

- **The Changes page loads older changes**: it shows the newest 100 changes, and **Load older** brings the ones before them; it used to show the newest 200 and nothing older. Changes waiting for approval are always listed under **Waiting for approval**, and counted on the Overview, however old they are; before, one that fell past the newest 200 disappeared from both. `GET /api/changes` takes `before=<id>` for older pages, and answers with `more` and `waiting`.

**Upgrading**

- No database migrations.

## 1.47.0

**Access**

- **Changes and runbook runs show a limited operator only their minions**: an operator limited by **Can run on** still sees every change and runbook run, with who started it and how it ended. The minions in its target, in each batch and step, and among those that failed, didn't return or never started are now only theirs. A step's ok count is counted on their minions. A batch with none of their minions isn't shown, and a running step's "batch X of Y" still counts all its minions. See [Roles](https://pipozzz.github.io/salt-shaker/reference/roles/).

**Development**

- `npm run test:later` runs the unit tests with the clock a year ahead, and CI runs it after `npm test`, so a test that depends on today's date fails when it's added. The history catch-up test no longer depends on it.

**Upgrading**

- No database migrations.

## 1.46.1

**Dependencies**

- Updated better-auth and its passkey plugin to 1.7.29, `@simplewebauthn/browser` to 14, Hono to 4.13.23, React Router to 7.18.7 and lucide-react to 1.84, plus build and test tooling (Vite 8.4, Vitest 5.1.2, oxlint 1.95).

**Development**

- The history storage tests no longer fail once their dated events fall past the 30-day retention.

**Upgrading**

- No database migrations.

## 1.46.0

**Access**

- **Limited operators see only their minions**: an operator limited by **Can run on** used to act only on their minions but still saw the whole fleet. Now they see only their minions' data:
  - the live event stream, with no runner or wheel jobs;
  - jobs, their returns and CSV export;
  - Minions, Map and Overview;
  - compliance, failures, patches and vulnerabilities. The fleet-wide 90-day vulnerability trend is hidden.

  Salt reads about minions (`manage.status`, `cache.grains`, key lists, `jobs.lookup_jid` and others) are narrowed to their minions. `pillar.show_pillar` works only for their minions, and other fleet-wide runner and wheel reads are refused. The visible set is recalculated about every minute. The audit log, changes and runbook runs stay as they were. See [Roles](https://pipozzz.github.io/salt-shaker/reference/roles/).

**Upgrading**

- No database migrations.

## 1.45.2

**Jobs**

- **Pruning no longer stalls the server**: jobs and their returns older than `JOB_RETENTION_DAYS`, and audit log entries past their retention, are deleted a few thousand rows at a time with short pauses in between, every hour instead of every six. On SQLite with a large backlog the server stayed unresponsive for seconds while pruning; it now pauses for at most a few milliseconds at a time.

**Upgrading**

- No database migrations.

## 1.45.1

**Compliance**

- **History** comes after the current check's results instead of between the form and them, so the stats and the minion list are the first thing under the form. Opening an earlier check from History scrolls back up to its results.

**Upgrading**

- No database migrations.

## 1.45.0

**Jobs**

- **No holes in the job history**: jobs that ran while the server wasn't following the event bus (salt-api restarted, the connection dropped, the server was restarted or upgraded, or another instance held the lease) are now read back from the master's job cache once the stream is back, up to the 200 newest, and recorded with their returns. They don't send notifications, and their returns carry the job's start time. See [Jobs and events](https://pipozzz.github.io/salt-shaker/guide/jobs-events/).

**Deployment**

- The arm64 image is built on a native arm64 runner instead of under QEMU, so images are published sooner after a release.

**Development**

- `npm run release -- X.Y.Z` cuts a release through a pull request from the notes at the top of `CHANGELOG.md`. See [Development](https://pipozzz.github.io/salt-shaker/reference/development/#releases).

**Upgrading**

- No database migrations.

## 1.44.1

**States & Pillar**

- **Pillar files** with git_pillar open in about half the time. The page waited on six calls to the master, one after another, before showing `top.sls`; it now waits on three. The checkouts are looked up while `ext_pillar` is read, a checkout's `.git/config` and `HEAD` are read only when `remote_map.txt` doesn't name its remote, and `top.sls` is read alongside the file listing.
- Answers are kept for the session: remotes and checkouts for 10 minutes, file listings and contents for a minute, so coming back to the tab is instant. **Update** drops them all.

**Upgrading**

- No database migrations.

## 1.44.0

**Users**

- **Invite links** replace made-up initial passwords: **Invite user** on the Users page takes a username, a role and, for an operator, the minions they're limited to, and gives you a link to pass on. Whoever opens it chooses their own password and is signed in. A link works once, for 1, 7 or 30 days, and only its hash is stored. Pending invitations are listed with **New link** and **Revoke**.
- **Two-step verification**: under **Sign-in security**, add an authenticator app. Sign-in then asks for a code after the password, with backup codes and an option to trust the browser for 30 days.
- **Passkeys**: register a fingerprint, face, device PIN or security key under **Sign-in security** and use **Sign in with a passkey** instead of the password. The passkey is tied to the host name of `PUBLIC_URL`.
- Admins see who has either on the Users page, and **Reset sign-in** removes them for someone who lost their device.

**Vulnerabilities**

- **Vulnerabilities** and **Overview** open right away while the vulnerability report is being rebuilt: the server sends the saved report at once and builds the next one in the background.

**Dependencies**

- `@hono/node-server` 2.1.11 (security fixes for WebSocket upgrades), Better Auth 1.7.27, Hono 4.13.19, nodemailer 10.6.1 and smaller updates; the docs use Starlight 0.43 and the lab's mock OAuth server 7.0.1.

**Upgrading**

- Adds the `user_invite`, `two_factor` and `passkey` tables and a `user.two_factor_enabled` column; the migrations run on start.

## 1.43.0

**Vulnerabilities**

- **A missing scan schedule is noticed**: packages are only listed when a scan runs, so without a schedule new installs and upgrades never show up, and an inventory drops out of the report after 30 days. When no enabled schedule of kind *Vulnerability scan* exists, **Vulnerabilities** now says so. Admins can add a nightly scan of every minion there with **Scan every night**; others are told to ask an admin. See [Vulnerabilities](https://pipozzz.github.io/salt-shaker/guide/vulnerabilities/).
- `GET /api/vulns/scheduled` tells whether such a schedule exists, for everyone signed in.

**Upgrading**

- No database migrations.

## 1.42.1

**Fixes**

- **Map networks**: the map's **Network (/24)** grouping used the first address in the `ipv4` grain. Salt sorts that list alphabetically, so a VPN gateway was grouped under its WireGuard network and a Docker host under `172.17.0.0/24`. The grouping now uses the address of a real interface from `ip4_interfaces`, skipping loopback, container bridges, tunnels and link-local addresses. A minion with only virtual interfaces falls back to `ipv4`. Minions keep their old grouping until their grains are next read into the fleet.

**Upgrading**

- No database migrations.

## 1.42.0

**Monitoring**

- **A missing worker is noticed**: when no instance follows the event bus, so jobs aren't recorded and schedules don't run, a `ROLE=web` instance logs a warning after two minutes and again once a worker is back. **System** shows the instance's role and says what to start. `/metrics` reports `salt_shaker_events_followed`, which a web instance can alert on. See [Monitoring](https://pipozzz.github.io/salt-shaker/deploy/monitoring/).
- `/metrics` reports `salt_shaker_event_loop_delay_max_seconds`: the longest the process kept every request and the event stream waiting since the last scrape. The monitoring page has an example alert.

**Minions**

- Under **Responding**, Minions shows when the server last asked the master who answers ("checked 15s ago").

**Fixes**

- After an event, a quiet event stream could go up to about 40 seconds without a keepalive. It now gets one about every 20 seconds of silence, so proxies with a 30 second idle timeout don't close it.

**Upgrading**

- No database migrations.

## 1.41.0

**Users**

- **Email addresses as usernames**: a local account's username can be an email address, besides a short name of letters, digits, `.`, `_` and `-`. The address becomes the account's email. Existing accounts keep their usernames.
- An SSO sign-in never takes over a local account with the same email address; the login page now says so instead of a generic *account not linked*.

**Compliance**

- **Failures** lists what fails in the recent state runs (highstates, `state.apply`, `state.sls`, real or dry) across the fleet, grouped by state and error, so a broken repository on 40 minions is one line. A failure drops off once a later run gets that state through. Open a line for each minion's own message and job. **Dry run** and **Run again on N** apply the state's SLS to just those minions. See [Failures](https://pipozzz.github.io/salt-shaker/guide/compliance/#failures).

**Keys**

- **Whole fingerprints**: click a key's fingerprint to see it in full, or copy it with the button next to it, to compare it with `salt-call --local key.finger` on the minion. A row used to show only the first 8 bytes.
- **A reinstalled minion's two keys together**: a denied key whose id also has an accepted key shows both fingerprints, labelled "new" and "accepted". Its Accept button reads **Replace accepted key** and shows both fingerprints before it does.

**Performance**

- **Watching a running job no longer asks the master**: while a job runs, the browser reads its returns from the server's job history instead of calling `jobs.lookup_jid` on the master every few seconds, once per open tab. The master is still asked for jobs the history doesn't keep, such as `test.ping`.
- **Job returns are written in batches**: a job returning from thousands of minions is recorded with a handful of database statements instead of several per minion. On Postgres the history no longer falls tens of seconds behind on big jobs, and recording takes a fraction of the CPU it did.
- **The event stream stays open behind proxies**: when the event bus is quiet, each browser's stream gets a keepalive every 20 seconds, so a proxy or load balancer doesn't close it as idle.

**Deployment**

- **Web and worker**: `ROLE=web` serves the UI and the API from the database and does no background work; `ROLE=worker` records jobs, runs schedules, runbooks and changes, checks who responds and keeps the fleet table, and answers only `/healthz` and `/metrics`. The default, `ROLE=all`, does both as before. `deploy/compose.worker.yml` adds a worker next to the web container. Run at least one instance that is not `web`, or nothing gets recorded. See [Web and worker](https://pipozzz.github.io/salt-shaker/deploy/docker/#web-and-worker).
- The vulnerability report is built by the instance doing the background work as soon as new inventories arrive, instead of on the first visit to **Vulnerabilities**.

**Upgrading**

- No database migrations.
- An empty `DATABASE_URL` now counts as unset (SQLite in `DATA_DIR`), as it does for the other settings.

## 1.40.1

**Fixes**

- On **Keys**, accepting, rejecting or deleting a key touched every key of that minion id. When a reinstalled minion had an accepted key and a newer denied one, deleting the denied key also deleted the accepted one. Each action now names the list the key is in, and the delete dialog says which key it removes ("The denied key for web-01…").
- Picking keys for a bulk action ticked the same id in every card. An id with keys in two cards is now picked in one card at a time, and a finished bulk action clears only the card it came from.

**Upgrading**

- Keys calls `key.accept_dict`, `key.reject_dict` and `key.delete_dict` instead of `key.accept`, `key.reject` and `key.delete`. Salt Shaker's admin role has all of `@wheel`, so nothing changes for the built-in roles. In direct mode, an `external_auth` that lists wheel functions one by one needs the three `_dict` functions, or Keys shows its keys read-only.

## 1.40.0

**Performance**

- **Pages read the fleet from the database**: opening Minions, Map or Overview no longer asks the master for every minion's grains and pings every minion, for each user and each time. The server keeps the fleet in its own table, refreshed every five minutes and when a key changes, and a minion that returns a job or starts is marked up right away. **Refresh** still asks the master first.
- **A slow master no longer slows everyone down**: calls to salt-api are given up on after `SALT_API_TIMEOUT` (120 s) instead of hanging. Users' calls and background work (schedules, presence checks, runbooks) wait in separate lines, limited by `SALT_API_CONCURRENCY` (8) and `SALT_API_BACKGROUND_CONCURRENCY` (2). Identical reads made at the same moment share one call. See [Configuration](https://pipozzz.github.io/salt-shaker/reference/configuration/).
- **One event stream for all tabs**: the server holds a single connection to salt-api's `/events` and fans it out to the job recorder and every browser, instead of one connection per open tab.
- **Faster job lists**: a job's returned and failed counts are kept as returns come in, so job history, its CSV export and the failed-jobs filter on Overview no longer add them up on every read. While a job runs, the master is asked for it every 15 seconds instead of every 3; returns arrive over the event stream.
- **Smaller first load**: pages other than Login and Overview load when opened, so the first load carries 416 KB of JavaScript instead of 942 KB (135 KB instead of 274 KB gzipped). The server gzips responses for setups without a compressing proxy.
- A Salt event no longer re-renders the whole app.

**Fixes**

- On **Keys**, a minion id with keys in two lists (an accepted key and a newer denied one after a reinstall) showed the same fingerprint on both rows. Each list now shows its own.
- The server no longer logs `Error: aborted` every time a browser tab closes or reloads.

**Monitoring**

- `/metrics` reports calls to salt-api running and waiting per lane (`salt_shaker_salt_api_calls_running`, `salt_shaker_salt_api_calls_waiting`). See [Monitoring](https://pipozzz.github.io/salt-shaker/deploy/monitoring/).

**Upgrading**

- Two database migrations run on start: one adds the `minion` table, the other adds `returned` and `failed` columns to `job` and fills them in for jobs already recorded. Each minion's latest compliance check and patch scan are filled in once from history.
- `GET /api/minions` and `POST /api/minions/refresh` replace `/api/fleet`, which only the UI used.
- With `PRESENCE_CHECK_MINUTES=0`, who responds is still checked every 5 minutes for Minions, Map and Overview; only the alert and the last-answered dates are off.
- Dependencies are updated, among them better-auth 1.7.25, better-sqlite3 13.2.0, hono 4.13.18 and nodemailer 10.5.0.

## 1.39.0

**States & Pillar**

- **git_pillar on Pillar files**: on masters whose pillar comes from `git_pillar`, Pillar files lists the repositories from `ext_pillar` and browses the master's checkouts of them, each from its `root`. Pick between repos (and `pillar_roots`, when it has files too); **Update** runs `git_pillar.update`. `top.sls` opens by default only when there is one, instead of a blank file that made it look like there was no pillar at all.

**Fixes**

- Building the vulnerability report no longer stalls the server. On large fleets it held up every API call, so pages loaded slowly or failed with `Unexpected token '<'` (the proxy's error page). The last report is now kept in the database and shown right after a restart while a new one is built in the background.

**Upgrading**

- A database migration adds the `vuln_report` table; it runs on start.
- Browsing git_pillar repos reads files on the master through `salt.cmd`, which only admins may use that way; operators and viewers still see `pillar_roots` and **Pillar by minion**.

## 1.38.0

**Enrollment**

- `SALT_MASTER` sets the master's address in the bootstrap command. Without it, the host in `SALT_API_URL` is used (unless that's `127.0.0.1` or `localhost`), instead of the host Salt Shaker is opened on, which was wrong whenever the two run under different names.

**Fixes**

- With newer Salt masters, which stamp events with a time zone (`…+00:00`), no job was recorded: every event failed with `NOT NULL constraint failed: job.started_at`. Event times on **Events** and the master's clock offset were also off. All three now read stamps with or without a zone.

## 1.37.0

**States & Pillar**

- **States from gitfs**: the States tab lists what the master's fileserver serves (`file_roots` and gitfs merged), with every gitfs branch as an environment to pick, and reads files as minions get them. Admins can fetch the repositories now with **Update** (`fileserver.update`). Pillar files explain that `git_pillar` isn't readable through salt-api and point to **Pillar by minion**.

**Upgrading**

- Operators and viewers get the runner `fileserver.file_list`, and `salt.cmd` now also allows `cp.get_file_str` of a single `salt://` file. If you mirror these roles in your own `external_auth` for direct mode, add `fileserver.file_list` and `salt.cmd`; without them the tab falls back to `file_roots`.

## 1.36.0

**Enrollment**

- **Several keys at once**: tick keys, or a whole list, and accept, reject or delete them together. A dialog lists them first, with fingerprints when accepting; each key is its own call and audit line, and if one fails the dialog says which, while the others stay done. See [Enrollment](https://pipozzz.github.io/salt-shaker/guide/enrollment/).

**Upgrading**

- Nothing to do.

## 1.35.0

**Minions**

- **Notes**: operators and admins can keep a note on a minion for the team, such as who owns it, what it's for or what not to do to it. It shows at the top of the minion's page and under its name on the Minions list, the search finds it, and **Export CSV** has it. Every change is in the audit log. See [Notes](https://pipozzz.github.io/salt-shaker/guide/minions/#notes).

**Upgrading**

- The database gains a table for notes on minions when the server starts; nothing to do.

## 1.34.0

**Jobs**

- **Compare with…** on a job puts it next to another run of the same function, minion by minion: how each ended (ok, changed, would change, failed, no return), the states that ended differently with their comments, and for other functions the lines or values that differ. Yesterday's highstate against today's, or the dry run against the real one. See [Jobs](https://pipozzz.github.io/salt-shaker/guide/jobs-events/#jobs).

**Fixes**

- A job page for a jid the master no longer keeps says so instead of showing an empty page.

**Upgrading**

- Nothing to do: comparing reads the jobs already kept.

## 1.33.0

**Minions**

- **Save as target…** names what the Minions list shows: a role, OS or Salt version from the fleet breakdown saves as those grains, so minions that match later count too, or just the minions shown as a list. It's a saved target like the ones on Run, so Run, schedules and the other pages that take a target list it. A **saved target** picker filters the list to the minions one matches, and **Run on it** opens Run with it. See [Minions](https://pipozzz.github.io/salt-shaker/guide/minions/).

**Upgrading**

- Nothing to do: targets saved from Minions are saved targets, in the existing table.

## 1.32.0

**Runbooks**

- A step can run **in batches**, a number of minions or a share like `25%` at a time: it starts the next batch only when the last went well, and when a minion fails it stops there and leaves the rest alone, as a rollout on Run does. Each batch is its own job, listed under the step with its output. See [Writing one](https://pipozzz.github.io/salt-shaker/guide/runbooks/#writing-one).

**Upgrading**

- Nothing to do: a step's batches are kept with the run, in the existing tables.

## 1.31.0

**Runbooks**

- **History**: every save of a runbook is a version, with who saved it and when. Open one to see what it changed, line by line, and admins can restore an earlier one (it's saved as the newest, so nothing is lost). A run says which version it ran with. See [History](https://pipozzz.github.io/salt-shaker/guide/runbooks/#history).

**Upgrading**

- The database gains a table for runbook versions when the server starts; nothing to do. Each existing runbook starts its history with the version it has when you upgrade, and runs from before don't say which version they ran.

## 1.30.0

**Runbooks**

- **Export** a runbook, or all of them, as YAML, to keep in git or carry to another Salt Shaker, and **Import…** them back: the dialog shows what's new, what it replaces and what's wrong before anything is saved, and a file goes in whole or not at all. See [In a file](https://pipozzz.github.io/salt-shaker/guide/runbooks/#in-a-file).

**Upgrading**

- Nothing to do: export and import use the existing tables.

## 1.29.0

**Runbooks**

- **Who may run it**: a runbook can name the operators who may run it, for example only the DBAs for a database restart. Others see it but can't run it, continue its runs or run them again; admins always may. Name no one, as before, and every operator may. See [Writing one](https://pipozzz.github.io/salt-shaker/guide/runbooks/#writing-one).

**Upgrading**

- The database gains a column for whom a runbook names when the server starts; nothing to do. Existing runbooks name no one, so every operator may still run them.

## 1.28.0

**Runbooks**

- **Run again** on a finished run opens the form with its values. A run that stopped or failed can **Continue from step N**: a new run, as you, from the step that stopped it, with the same values; the steps before it stay as they ran, linked to their run. See [Running one](https://pipozzz.github.io/salt-shaker/guide/runbooks/#running-one).
- A runbook can end with **steps for a failure**: they run only when a step stops the run, to put things back (start the service again, roll back), and are skipped when all goes well. The run then ends with the error of the step that stopped it. See [Writing one](https://pipozzz.github.io/salt-shaker/guide/runbooks/#writing-one).
- A step can **wait for someone to go on** before it runs, for example **Apply** after a dry run: the run stops there and sends a notification, and whoever started it, or an admin, lets it go on with **Go on with step N**. Who did shows on the step and in the audit log. See [Writing one](https://pipozzz.github.io/salt-shaker/guide/runbooks/#writing-one).

**Upgrading**

- Nothing to do: the new step options are kept with each runbook's steps. A run that waits for someone to go on counts as running, so a schedule or webhook whose runbook has such a step starts no new run until someone lets it go on or stops it.

## 1.27.0

**Runbooks**

- A run's page shows what each minion returned under each step, failures first, without opening the job; a step that failed shows it right away, and a running one fills in as minions return.

**Upgrading**

- Nothing to do: the step output comes from the job history the server already keeps.

## 1.26.0

**Runbooks from a webhook**

- Monitoring, CI or a ticket system can start a runbook: admins add a webhook under **Runbooks → Webhooks**, choose which values it sets and which a call may set, and get a secret shown once. A call sends it as a bearer token or signs its body like Salt Shaker's own webhooks. The run acts as the webhook with an operator's rights, so approvals apply; one runs at a time, and **Test call…** tries it from the page. See [From a webhook](https://pipozzz.github.io/salt-shaker/guide/runbooks/#from-a-webhook).

**Upgrading**

- The database gains a table for runbook webhooks when the server starts; nothing to do. Calls to `/api/hooks/` don't sign in, so if a reverse proxy in front of Salt Shaker limits who reaches it, let the tools that call webhooks through to that path.

## 1.25.0

**Runbooks on a schedule**

- A schedule can run a runbook with set values, for example *Sync and apply the highstate* on `web-*` every Tuesday night inside a maintenance window. The run acts as the schedule, a new one waits until the last has finished, and the schedule links to its runs; how they ended goes to **Runbook runs**. A runbook a schedule runs can't be deleted from under it. See [On a schedule](https://pipozzz.github.io/salt-shaker/guide/runbooks/#on-a-schedule).

**Upgrading**

- Nothing to do: runbook schedules use the existing tables.

## 1.24.0

**Runbooks**

- Save a procedure your team repeats as a **runbook**: a few steps, each a function on a target, with values asked for each time (`{{host}}`, `{{service}}`). Operators run it from **Runbooks**; each step runs as them, through the same role, scope and audit checks as Run, waits for its minions, and stops the run when it fails unless it may. With `APPROVAL_REQUIRED=risky`, an operator's run with a risky step waits for an admin. A new **Runbook runs** notification says how runs ended. See [Runbooks](https://pipozzz.github.io/salt-shaker/guide/runbooks/).

**Upgrading**

- The database gains tables for runbooks and their runs when the server starts; nothing to do. Runbooks show up in the menu once you upgrade; there are none until an admin writes one.

## 1.23.0

**Fixing drift**

- A compliance schedule can fix the drift it finds: with **Fix the drift it finds** ticked, a check that finds drifted minions starts a change that applies the highstate to just those, in batches and stopped by failures. Minions with errors are left for a person, one fix runs at a time, and with a maintenance window both the check and the fix stay inside it. See [Fixing drift](https://pipozzz.github.io/salt-shaker/guide/schedules/#fixing-drift).

**Upgrading**

- Schedules gain a column for their fix when the server starts; nothing to do. Existing compliance schedules don't fix anything until you tick **Fix the drift it finds**.

## 1.22.0

**Fleet report**

- A **Report** page for admins puts the last seven days on one page to hand on: the weekly report's numbers with the change since last week, compliance and who needs a look, minions not answering, the 30-day vulnerability trend and the most exposed minions. **Print or save as PDF** prints it without the menus, on white. See [Printable report](https://pipozzz.github.io/salt-shaker/guide/schedules/#printable-report).

**Email notifications**

- A notification channel can now be **Email**: up to 20 recipients, each message as a plain email with a link back, so the weekly report and alerts reach people outside chat. Set `SMTP_URL` (and `SMTP_FROM`) on the server; see [Email](https://pipozzz.github.io/salt-shaker/guide/schedules/#email).

**Maintenance windows**

- Admins set when changes are expected on **System → Maintenance windows** (weekdays, a local start time, how long, a time zone). A schedule tied to a window waits for it to open instead of running at its cron slot, and Run and Changes say when you're outside every window and when the next opens. See [Maintenance windows](https://pipozzz.github.io/salt-shaker/guide/schedules/#maintenance-windows).

**Upgrading**

- The database gains a table for maintenance windows, and schedules a column for theirs, when the server starts; nothing to do. Email stays off until you set `SMTP_URL`.

## 1.21.0

**Several masters**

- Link the Salt Shaker of each master (**System → Other masters**, with a viewer's API token from each): the overview shows **All masters** side by side (minions, not answering, failed jobs, critical vulnerabilities, pending keys, approvals), and a switcher in the sidebar opens another one. Each instance is named with `INSTANCE_NAME` and sums itself up at `GET /api/summary`. See [Several masters](https://pipozzz.github.io/salt-shaker/deploy/masters/).

**Deploying**

- `deploy/` starts from a plain `compose.yml`: Salt Shaker alone with SQLite on port 8080. Caddy with automatic HTTPS, Postgres and an existing Traefik are add-on files chosen with one line in `.env` (`COMPOSE_FILE=compose.yml:compose.caddy.yml`), and every setting in `.env` reaches the container, so any variable from the configuration reference works there without editing a compose file. Needs Docker Compose 2.24 or newer.

**Upgrading**

- `deploy/docker-compose.yml`, `docker-compose.sqlite.yml` and `Caddyfile` are gone. In your `.env`, add `PUBLIC_URL=https://<your DOMAIN>` and the line that picks your old setup: `COMPOSE_FILE=compose.yml:compose.caddy.yml:compose.postgres.yml` (was `docker-compose.yml`) or `COMPOSE_FILE=compose.yml:compose.caddy.yml` (was `docker-compose.sqlite.yml`). Volume names stay the same, so data and certificates carry over. Until `PUBLIC_URL` is set, `docker compose up` stops with a message instead of starting an empty instance.
- The database gains a table for the other instances when the server starts; nothing to do.

## 1.20.1

**Fixes**

- The Slack **/salt** command answered every request with "Not signed in": its endpoint sat behind the check for a signed-in user. Slack's signed requests now reach it.

## 1.20.0

**Map**

- A **Map** of the fleet: every minion as a tile, grouped by network, role, operating system or platform (two levels), and coloured by whether it answers, its compliance, its vulnerabilities or its Salt version, with a legend and a bar per group. A tile opens the minion.

**Slack**

- A **/salt** command for Slack (`SLACK_SIGNING_SECRET`): `status`, `highstate <target> [test]` and `run <target> <function> [args]`. Each Slack user links their Salt Shaker user once (`/salt link`, confirmed in the browser) and acts with its role, limits and approvals; commands are audited under their name, posted in the channel with a link to the job, and followed by how the job went. See [Slack](https://pipozzz.github.io/salt-shaker/guide/slack/) for setting up the app.

## 1.19.1

**Fixes**

- The 1.19.0 build stopped at a flaky end-to-end test, so its image wasn't published; 1.19.1 is the same release with the test fixed.

## 1.19.0

**Compliance**

- **Hardening checks**: 15 common Linux hardening checks of the kind CIS benchmarks recommend (SSH, accounts, file permissions, network and kernel settings, auditd, time sync), read with osquery in one query per minion. Each minion gets a score, each check lists the minions that fail it, and **Evidence (CSV)** saves the results with the time and job for an audit.

## 1.18.0

**Enrollment**

- **Quiet for a while** on the Keys page lists the accepted minions that don't answer and haven't for 7 to 180 days, usually machines that are gone, and deletes their keys together. The server now keeps when each minion last answered the presence check.

**Notifications**

- A **Weekly report** for channels that tick it, on Mondays at 8:00: minions accepted, not answering and quiet for long, jobs run and failed, changes, critical and high vulnerabilities with the change over the week, and commands by how many people. The Notifications page shows it as it stands and can send it now.

## 1.17.0

**Enrollment**

- **Enrollment windows**: while bringing up servers, an admin accepts new minions whose id matches a pattern (e.g. `web-2026-*`) as they arrive, for 1 to 72 hours and up to a number, instead of one by one. Windows always end, `*` alone isn't allowed, and every accept is audited and notified.

**Minions**

- **Compare** two minions: select them on the list to see the grains that differ (names, addresses and ids set apart) and the packages that differ in version or are on only one of them. Nothing runs on the minions.

## 1.16.0

**Changes: batched rollouts and approvals**

- On **Run**, **Roll out in batches** sends a command to a few minions at a time (a number, or a share like 25%) and stops when more minions fail than allowed; minions that don't answer within 15 minutes count as failed. Each rollout is a **change** with a reason, on the new **Changes** page: its batches, each minion's outcome as it goes, and a **Stop** button.
- With `APPROVAL_REQUIRED=risky`, an operator's command that changes minions isn't run directly: it becomes a change that an admin other than the requester approves (or rejects with a reason) first. Requests, decisions and stops are audited, and the new **Approvals** and **Changes** notifications say when one waits or a rollout stopped. The overview lists changes waiting for approval and rollouts that stopped.
- The demo has a change from Olga waiting for approval, and a rollout from earlier.

**API tokens**

- Personal **API tokens** for scripts and CI: a token acts as its user (role, limits, approvals) and everything it does is audited under their name. It's shown once, only its hash is kept, it can expire, and it stops when the user is disabled. The new [API reference](https://pipozzz.github.io/salt-shaker/reference/api/) shows how to run commands, roll out changes from a pipeline and read the vulnerability report.

**Compliance**

- **Preview a branch** shows what a branch of your states (a gitfs saltenv) would change before you merge it: the highstate is dry-run from the branch and from base on the same minions, and only the states whose outcome differs are listed (would fail, would change, new, not applied any more, no longer changes). Operators and viewers may now list salt environments (`fileserver.envs`).

**Fixes**

- The sidebar scrolls when the screen is too short for every page, instead of hiding the last ones (Users, System) below the edge.

**Users & roles**

- Admins can limit an operator to some minions (**Can run on** on the Users page, e.g. `G@roles:db`). The server checks every call they make against it: a target that reaches other minions is refused and audited, the rest runs on exactly the matching minions, and runners that change something (orchestrations) are refused. The target field shows limited users what they can run on.

## 1.15.0

**Overview**

- A new **Overview** home page shows how the fleet is doing: minions responding, drifted or failing minions, minions to patch, critical and high vulnerabilities and failed jobs of the last day, each opening its page. **Needs attention** lists what to look at, worst first (minions down, highstate errors, fixable critical vulnerabilities, keys waiting, drift, failed jobs, stale checks, risk acceptances ending), with a button to where it gets fixed, next to the 90-day vulnerability trend.
- The minions list moved to **Minions** (`/minions`); old links with its filters still open it.

**Docs**

- A new landing page for the docs site: what Salt Shaker does, with a screenshot of each part, how it talks to your master, and how to try or deploy it, in light and dark.

**Minions**

- A **Packages** tab on each minion's page lists everything installed according to its latest vulnerability scan, with each package's version and its known vulnerabilities; filter by name or show only the vulnerable ones.

## 1.14.0

**Demo**

- The demo has **Users** (a made-up team with every role, to try role changes and locking accounts) and a **System** page, so every page can be tried without a server.

**Fixes**

- On a phone, audit log entries show the call and its target on their own line instead of a few letters of it.
- Links inside sentences are underlined, the **Upgrade on N minions** button has enough contrast, and the selected library query is readable in dark mode. The new pages (vulnerabilities, Query, schedules, notifications, audit log, users, system) are now part of the accessibility and phone-width checks.

**Docs**

- Screenshots for Compliance, Patches, Run, Users and the audit log, a gallery on the landing page, and a sharp, uncropped picture at the top of it.

## 1.13.0

**Notifications**

- Generic JSON webhooks are signed: each gets a secret when it's added (shown once), and every request carries `X-Salt-Shaker-Timestamp` and an HMAC-SHA256 `X-Salt-Shaker-Signature`, so the receiver can tell it's from Salt Shaker. **New secret** replaces it; webhooks added before stay unsigned until you click **Sign**. The docs show how to verify it in Node.js and Python.

**Demo**

- The demo has an **Audit log**: what you change in the demo (commands, schedules, channels, accepted risks), what its schedules start, and a few earlier entries including denied attempts, with the same filters and CSV export as the server's.

## 1.12.0

**Vulnerabilities**

- A new **Risk acceptances** notification says when an accepted risk ends within 3 days, and again when it has ended and the vulnerability counts again. Accepting it again starts over.

**Query**

- A watched query's schedule lists what changed in its last run (**What changed in the last run**), and **Query** on a minion's page opens the Query page on that minion.

**Demo**

- The demo's schedules run real jobs on the simulated master: their past runs and **Run now** are in the job history, and the links to them open the job.

## 1.11.0

**Demo**

- The demo has **Schedules** and **Notifications** too, with a few made up to try: a nightly compliance check, a weekly patch scan, a vulnerability scan and a watched osquery query. They're kept in the browser; nothing runs on a schedule and nothing is sent.

**Vulnerabilities**

- **Installed packages** searches the package inventories across the fleet: each installed version of a package with the minions that have it, from the latest scans and without running anything on the minions.

## 1.10.0

**Query**

- New **Query** page: run an [osquery](https://osquery.io) SQL query on a target and see every minion's rows in one table, filter them and export them as CSV. A library has ready-made queries (listening ports, logged-in users, SSH keys, SUID binaries, cron jobs, kernel modules, processes, OS); with the server, operators and admins save queries for the team. Only one SELECT runs at a time, through `cmd.run`.
- The last query's results are still there after opening a minion and coming back. Click a column header to sort.
- **Copy link** shares a query and its target as a link, and ⌘K finds library and saved queries by name.
- **Group identical rows** shows each distinct row once with the minions that have it, rarest first, so what only a few minions have stands out.
- **Watch a query**: a new **osquery query** schedule kind runs a query and compares its rows with the previous run, minion by minion. The new **Query changes** notification lists what appeared or went away (a new port, account or SSH key); the first run is the baseline. **Watch…** on the Query page starts one.
- Minions without osquery are listed with **Install osquery…**, which adds the official `pkg.osquery.io` repository and installs it with apt or dnf/yum.

**Vulnerabilities**

- Risk can be accepted for 7 days too, and acceptances ending within a week are flagged on the **Accepted** tab.
- A **Last 90 days** chart on the Vulnerabilities page shows how the critical, high and fixable vulnerabilities changed, from totals the server keeps for every day.

## 1.9.0

**Vulnerabilities**

- New **Vulnerabilities** page: a scan lists the packages installed on each minion (`dpkg`, `rpm` or `apk`, read-only), and the server checks them against [OSV.dev](https://osv.dev), which gathers the Debian, Ubuntu, AlmaLinux, Rocky Linux and Alpine security trackers. See every vulnerability by severity or by minion, with the installed and the fixed version, filter to the ones with a fix, and open Run with the upgrade for the affected minions.
- A **Vulnerability scan** schedule keeps the results current: its summary counts the critical and high vulnerabilities and how many have a fix, and the new **Vulnerabilities** notification event alerts when an upgrade fixes a critical or high one. The Minions list shows each minion's counts and its CSV export includes them.
- Each minion's latest inventory from the last 30 days counts; minions whose key was deleted drop out, and inventories older than a week are marked.
- Each minion's page has a **Vulnerabilities** tab, and **Export CSV** downloads every finding with the page's filters, one row per minion and package.
- **Patches** marks the pending upgrades that fix a known vulnerability (when the version on offer reaches the fixed one), with the worst severity, sorts them first and can show only them; **Upgrade security fixes** upgrades only those, only on the minions they fix. After an upgrade, those minions' package inventory is refreshed so the vulnerability report is current.
- **Accept risk** on a vulnerability, with a reason and for 30 days, 90 days, a year or until withdrawn, leaves it out of the counts, alerts, export and Patches; the **Accepted** tab lists them and withdraws them. Operators and admins can accept; the audit log records each acceptance with its reason, each withdrawal, and denied attempts.
- The server needs to reach `https://api.osv.dev`; `OSV_API_URL` points it elsewhere.

**Minions**

- **Export CSV** downloads the minions the search and filters match as an inventory spreadsheet: status, OS, kernel, IPs, CPUs, memory, roles and Salt version, plus the latest compliance result and pending upgrades with the server.

## 1.8.0

**Jobs**

- **Export CSV** on the Jobs history downloads every job matching the search and result filter, with who started it and how many minions returned and failed.

**Saved targets**

- With the server, saved targets are shared with the whole team instead of living in one browser: operators and admins save them, everyone picks them on Run, Schedules and in ⌘K, and only whoever saved one (or an admin) can replace or remove it. Targets you saved in your browser before show a dashed outline and **Share with the team** moves them over.

## 1.7.0

**Results**

- **By output** groups a job's results by identical output, with the minions that returned each one, biggest group first, so the few minions with another package version or kernel stand out. Each group has **Run on these**, which fills in Run with its minions, and **Copy IDs**. It's on Run, job details and orchestration results; state runs keep their per-minion view.

## 1.6.0

**Minions**

- Tick minions on the Minions page and **Run on selected** opens Run with them as a list target. The header box picks every minion the filter shows, and the selection stays while you search.

**Jobs**

- A **Result** filter in the Jobs history shows only jobs where a minion failed, or only dry runs. It combines with the search and is kept in the address.

**Schedules**

- Each schedule shows its last 10 runs as a strip of bars, colored by how they went and linked to their jobs, with a link to all of its jobs in the history (only the failed ones when some failed). A schedule that keeps failing now stands out even when its latest run was fine.

**Fixes**

- Schedules running `test.ping`, `grains.*` or other functions the history skips as noise reported every minion as *no return* after 15 minutes. Their jobs and returns are now recorded.

## 1.5.0

**System page**

- A **System** page for admins shows whether this install works: whether salt-api answers the service account (and why not), which instance follows the event bus and when it last got an event, the database, schedules, notification channels whose last delivery failed, and the settings the server picked up (public URL, SSO, time zone, metrics). It also tells when the instance holding the event bus crashed and when another takes over.

**Minions**

- A minion's page keeps its tab (Grains, Pillar, Jobs) and key filter in the address, so going back from one of its jobs returns to the Jobs tab, and a link can open the pillar directly.
- The **Minions** link on a minion's page returns to the list with the search and filters it had.

**Schedules**

- **Schedule…** on the Run page (admins, with the server) opens a new schedule with the function, arguments and target from the form, so a command you tried by hand can run every night.

**Users**

- The Users page shows when each user last signed in, with a password or through SSO, to spot accounts nobody uses. Sign-ins are recorded from this version on.

**Audit log**

- `AUDIT_RETENTION_DAYS` deletes audit entries older than that many days, e.g. `365`. Without it entries are kept forever, as before. The System page shows the setting.

**Notifications**

- Alerts can go to **Microsoft Teams**: a new channel format sends an Adaptive Card with a link back, for the *Post to a channel when a webhook request is received* workflow. See [Schedules & notifications](https://pipozzz.github.io/salt-shaker/guide/schedules/#notifications).

## 1.4.0

**Connecting to salt-api**

- When salt-api can't be reached, the server says why instead of "fetch failed": an untrusted or expired TLS certificate, a refused connection, a host name that doesn't resolve, a timeout, or `http://` and `https://` mixed up.
- [Prepare the master](https://pipozzz.github.io/salt-shaker/deploy/master/) shows how to trust a self-signed or internal-CA certificate with `NODE_EXTRA_CA_CERTS`.

**Minions**

- An **Updates** column on the Minions page (with the server) shows how many package upgrades each minion had in its latest patch scan, linked to that scan.

**Searches you can share**

- The Jobs history and the Audit log keep their search in the address, like the Minions page. Going back from a job returns to the same results, and a search can be bookmarked or sent, e.g. every denied attempt since a given day.

## 1.3.1

**Fixes**

- Usernames with a `-`, or of 31–32 characters, could not be created or sign in, although the setup and Users pages accept them. Setup failed with a server error.

## 1.3.0

**Minions**

- A **Drifted** filter on the Minions page (with the server) shows only the minions that drifted or failed in their latest compliance check.
- The page keeps its search and filters in the address, so they survive opening a minion and going back, and a filtered list can be bookmarked or shared.

**Jobs**

- **Running now** on the Jobs page lists the jobs minions are still running, and **Stop** kills one on those minions (`saltutil.kill_job`) after a confirmation. Viewers can see running jobs but not stop them.
- A job's page tells minions that are still running it apart from those that never returned, and can stop it there too.

## 1.2.0

**Monitoring and alerts**

- Prometheus endpoint `/metrics`, enabled with `METRICS_TOKEN`: master reachability, minion keys by status, the latest compliance check, job failures in the last 24 hours and the state of each schedule. See [Monitoring](https://pipozzz.github.io/salt-shaker/deploy/monitoring/) for the metrics and example alerts.
- New notification event *Minions down*: the server checks every 5 minutes which minions respond and alerts when one misses two checks in a row, and again when it is back. `PRESENCE_CHECK_MINUTES` sets the interval.

**Minion history**

- A **Compliance** column on the Minions page shows each minion's result in the latest compliance check it answered, linked to that check.
- A **Jobs** tab on each minion's page lists the recorded jobs that targeted it, with how each ended on that minion (ok, changed, drift, failed or no return).

**Job follow-ups**

- "Retry N failed" on run results and job details fills in Run with the minions that failed or never returned, as a list target, with the original function and arguments. You review it and start it.
- Download a job's results as CSV (one row per minion, with state counts) or JSON.

**Audit log**

- Filter by outcome and by date (whole days in UTC), alongside the text search.
- **Export CSV** downloads every entry that matches the filter, for reviews and auditors.

**Accessibility**

- Text and buttons meet WCAG 2.1 AA contrast in both themes. An axe check in the E2E suite keeps it that way.
- Dark mode no longer flashes light while the app loads.
- Code panels that scroll can be focused and scrolled from the keyboard.

**Large fleets**

- Enrollment, run results and the compliance list show long lists in pages, so pages with hundreds of minions stay responsive.

**Fixes**

- The Minions page no longer fails to show who is responding while a minion is down. The timeout for `manage.status` now goes to the runner instead of capping salt-api's request.

**Quality**

- The server's database tests run on Postgres as well as SQLite in CI.

## 1.1.0

**Faster with large fleets**

- The Minions page reads grains from the master's minion data cache instead of running `grains.items` on every minion. It shows up at once, puts no load on the minions, and offline minions keep their last known OS and IPs. With one minion offline in the lab: 15.1 s before, 0.19 s now.
- The server sends only the grains the overview uses, cached for 15 seconds and shared by all users.
- Up/down status fills in when `manage.status` answers, instead of holding up the page. The table shows 100 minions at a time.
- `?demo=large` opens the demo with 606 minions.

**Images and runtime**

- Docker images for `linux/amd64` and `linux/arm64` (Apple Silicon, Graviton, Raspberry Pi).
- Node 26 in the image and in CI.

**Deploying**

- Documentation site at https://pipozzz.github.io/salt-shaker/, covering setup, single sign-on, schedules, roles and configuration.
- Compose setups in `deploy/` for Postgres and for SQLite, both behind Caddy with automatic HTTPS.
- `sharedsecret` is the recommended eauth for the service account and the Compose default.

**Quality**

- Browser tests (Playwright) run in CI before an image is published.
- Lint fails on any warning, and all of them are fixed.
- Dependabot keeps npm packages, GitHub Actions and images up to date. It leaves Postgres major versions, which need a dump/restore, to you.

## 1.0.0

The first release.

**Console**

- Minions overview with a fleet breakdown (OS, Salt version, roles) that flags minions behind the master; per-minion grains and compiled pillar.
- Compliance: dry-run highstate across a target, grouped into in compliance / drifted / errors / no return, with diffs, one-click remediation and history.
- Patches: pending upgrades by package or by minion, with upgrades after confirmation.
- Enrollment: fingerprint-checked key management and bootstrap commands, including pre-seeded keys.
- Run: any function on any target type, with a target preview, live results over the event bus, rendered state output and confirmation for risky commands on many minions.
- Orchestrate: `state.orchestrate` with dry runs, pillar overrides and step-by-step results.
- Jobs, States & Pillar browser, live Events, toasts, ⌘K palette, saved targets, dark mode, demo mode.

**Server**

- One container (Hono, Better Auth, Drizzle) with SQLite by default or Postgres.
- Local users with admin / operator / viewer / none roles, enforced on the server, plus single sign-on via OIDC with roles from IdP groups.
- A single salt-api service account; every call is checked against the user's role and tagged with the user in Salt's job metadata.
- Audit log of every change and every denied attempt.
- Job history recorded from the event bus, kept beyond the master's job cache (90 days by default).
- Schedules (compliance checks, patch scans, any function) and notifications to Slack-format or JSON webhooks.
- Several instances can share one Postgres database: scheduled runs start once, and one elected instance follows the event bus.

**Also**

- Direct mode: the static UI can still talk to salt-api without the server.
- Docker image on GHCR, a production compose example with Postgres and Caddy (`deploy/`), and a local Salt lab with a mock OIDC provider (`lab/`).
