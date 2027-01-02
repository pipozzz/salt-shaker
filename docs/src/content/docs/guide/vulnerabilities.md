---
title: Vulnerabilities
description: Known vulnerabilities in the packages installed on minions, from OSV.dev.
sidebar: { order: 3 }
---

**Vulnerabilities** shows which known vulnerabilities (CVEs and distribution advisories) affect the packages installed on your minions, and whether a fixed version is available. It needs the server; the demo shows made-up data.

![Vulnerabilities](../../../../screenshots/vulnerabilities.png)

## How it works

1. **A scan** lists each minion's installed packages. It runs a short shell script with `cmd.run` (`dpkg-query`, `rpm` or `apk`, read-only) and shows up in Jobs like any other job. Nothing is installed on the minions.
2. **The server** matches the package versions against [OSV.dev](https://osv.dev), which collects the distributions' own security trackers: the Debian Security Tracker, Ubuntu's CVE tracker, AlmaLinux and Rocky Linux errata and Alpine's secdb. Every package version in the fleet is asked about once, and the answers are cached in the database: package versions for 12 hours, vulnerability records until OSV.dev reports a change.

The first check of a fleet fetches every vulnerability record once and can take a minute; the page shows the progress and fills in when it's done. After that, a new scan is checked in seconds.

Covered: **Debian**, **Ubuntu**, **AlmaLinux**, **Rocky Linux** and **Alpine**. Other systems (e.g. RHEL, CentOS, SUSE, Windows) show as *not covered*.

Operators and admins can scan (it needs `cmd.run`); everyone signed in sees the results. Nothing scans by itself: to keep them current, add a [schedule](/salt-shaker/guide/schedules/) of kind **Vulnerability scan**, for example every night. Until there is an enabled one, the page says so, and an admin can add a nightly scan of every minion there with **Scan every night**. An inventory older than 30 days drops out of the report. Its summary counts the critical and high vulnerabilities it found and how many have a fix, and the **Vulnerabilities** notification event alerts you when an upgrade would fix a critical or high one.

Each minion's latest successful inventory from the last 30 days counts, so scanning the fleet in groups works. Minions not scanned for 30 days and minions whose key was deleted drop out. An inventory older than a week is marked in the *By minion* view, since it misses what was installed or upgraded since.

## Reading the results

- **Fix available** and **No fix yet** above the list add up to every vulnerability found, each with how many are critical and high. A vulnerability with a fix on only some of its minions counts as **Fix available**; the list says on how many, for example *1 with a fix*.
- Below them is how many distinct CVEs there are in how many **package findings**, for example *2,964 CVEs in 5,668 package findings*. A finding is one vulnerability in one package version (the source package's on Debian, Ubuntu and Alpine) on one minion, which is a row in the CSV export without filters. A CVE counts once however many minions and packages have it, so there are more findings than CVEs when several minions share one, or when a minion still has an older kernel installed next to the current one. An advisory can cover several CVEs, and one that names none counts as one, so the CVEs don't always add up to the two numbers above. The numbers are for the whole report, whatever the filters, with the accepted vulnerabilities left out. The same line is above the list of a single minion.
- **By vulnerability** lists every vulnerability found, worst first, with the affected package, a summary and on how many minions it was found. Open one to see each minion's installed version and the version that fixes it.
- **By minion** shows each minion's counts per severity and how many have a fix; open a minion to see its list.
- Filter by severity, search for a CVE, package or text, and choose **Fix available** or **No fix yet** to see just those. In *By minion*, they show the minions with at least one such vulnerability, and each filter is checked on its own: a minion with an unfixed critical vulnerability and a fix for another one matches both *Critical* and **Fix available**. The filters are kept in the page address (`fix=1` and `fix=0` for the fix).
- **Upgrade on N minions** opens [Run](/salt-shaker/guide/run/) with `pkg.install pkgs=[…] only_upgrade=True` for the minions that have a fix. Nothing runs until you start it there.
- On [Patches](/salt-shaker/guide/patches/#security-fixes), the pending upgrades that fix something are marked, and **Upgrade security fixes** installs just those. After an upgrade there, the minions' inventory is refreshed, so the report catches up right away.

**Export CSV** downloads every finding with the page's filters, one row each: the installed and fixed versions, the vulnerability and its CVEs, the severity and CVSS score, the fix deadline, a summary and when the inventory was taken. Each row is about one minion, so with **No fix yet** it also has the minions still without a fix for a vulnerability that others have one for. Handy for a ticketing system or a report.

The [Minions](/salt-shaker/guide/minions/) list gets a **Vulnerabilities** column once there is a scan, linking to the **Vulnerabilities** tab of each minion's page, and its CSV export includes the counts.

### Severity

The rating is the distribution's own when it has one: Ubuntu's priority, the Red Hat style rating of AlmaLinux and Rocky Linux advisories, or Debian's urgency. Distributions rate a CVE for how the package is built and used there, so it can be lower than the CVSS score; Debian, for instance, marks disputed issues *unimportant*. Without a distribution rating, the CVSS v3 base score decides (9.0 and up critical, 7.0 high, 4.0 medium). The score is shown next to the rating. *Unrated* means neither is known yet.

### Installed packages

**Installed packages** searches the same inventories for a package: type part of a name, e.g. `openssl` or `log4j`, and see each installed version with the minions that have it, newest first. The installed package names match too, so `libssl3` finds `openssl`. On Debian, Ubuntu and Alpine the name and version are the source package's (what their security trackers use), so a rebuilt binary's `+b1` suffix isn't shown. The answer is only as fresh as the last scan.

### Trend

With the server, the report's totals are kept for every day: distinct critical and high vulnerabilities, how many have a fix, and how many minions are affected. Once there are two days, **Last 90 days** charts them above the list; hover a day to see its numbers. Accepted vulnerabilities are left out, and a day when OSV.dev couldn't be reached isn't recorded.

## Fix deadlines

With the server, each vulnerability gets a deadline to be fixed by, counted from when a fix is out for it on a minion: by default **7 days for critical** and **30 days for high**. `FIX_DEADLINE_DAYS` on the server sets them, for example `critical:3,high:14,medium:90`, or `off` for none (see [configuration](/salt-shaker/reference/configuration/)).

- The clock starts the first time a report finds the vulnerability on a minion with a fixed version available, and stops once a successful scan no longer finds it there, because the package was upgraded. A failed scan doesn't stop it. Vulnerabilities already in the fleet when you upgrade Salt Shaker start counting then.
- **By vulnerability** has a **Fix due** column with the earliest deadline among its minions: *overdue 2 d* in red, *due in 2 d* in amber within 3 days, the date otherwise. Open a vulnerability, or a minion, to see each minion's deadline. **By minion** counts the overdue ones per minion.
- Below the list, the page says which deadlines the server sets, or that they're off.
- **Past fix deadline** counts the overdue vulnerabilities above the list, and the deadline filter shows just those, or those due within 3 days.
- The [Overview](/salt-shaker/guide/overview/) lists overdue vulnerabilities, as critical when a critical one is overdue, and those due within 3 days.
- The **Fix deadlines** [notification](/salt-shaker/guide/schedules/#notifications) tells you 3 days before, and once more when a deadline has passed, per vulnerability and minion. The [weekly report](/salt-shaker/guide/schedules/#weekly-report) counts the overdue ones.

An accepted vulnerability has no deadline while it's accepted. Its clock keeps running, so when the acceptance ends it can be overdue right away; the **Risk acceptances** notification warns 3 days before that.

## Accepting a risk

Some vulnerabilities don't matter where you run the package: the service isn't exposed, or the fix comes with the next image rebuild. Open the vulnerability and choose **Accept risk…**, say why, and pick how long: 7 days, 30 days, 90 days, a year or until withdrawn. Operators and admins can do this.

An accepted vulnerability drops out of the counts, the Minions column, the CSV export, the scheduled scan alerts and Patches, on every minion. The **Accepted** tab lists them with the reason, who accepted them and until when; **Withdraw** brings one back. Acceptances ending within a week are flagged there and counted on the tab; accept again to extend one. When an acceptance expires, the vulnerability counts again. The **Risk acceptances** [notification](/salt-shaker/guide/schedules/#notifications) tells you three days before, and once more when it has ended, with the reason and how many minions it covers. Accepting and withdrawing, and attempts by anyone not allowed to, are in the [audit log](/salt-shaker/guide/users-audit/#audit-log).

### Things to know

- Debian and Ubuntu track many CVEs that they decided not to fix in a stable release, or haven't yet; those show *no fix yet*. **Fix available** narrows the list to what an upgrade solves, and **No fix yet** to the rest.
- The installed kernel package is checked, not the running kernel: after a kernel upgrade, a minion is only safe once it rebooted.
- Packages from other repositories (Docker, PostgreSQL's own, PPAs, your own builds) are matched by name against the distribution's data, which may not be right for them.
- The results are only as good as the trackers; treat them as a guide for patching, not as an audit.

## Network access

The server calls `https://api.osv.dev` (no account or key). Behind a proxy, set `HTTPS_PROXY` together with `NODE_USE_ENV_PROXY=1` (Node only reads proxy variables then), and list salt-api and your identity provider in `NO_PROXY` if they're reached directly. `OSV_API_URL` points it at another server with the same API. When OSV.dev can't be reached, the page says so and shows what was cached.
