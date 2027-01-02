---
title: Vulnerabilities
description: Known vulnerabilities in the packages installed on minions, from OSV.dev.
sidebar: { order: 3 }
---

**Vulnerabilities** shows which known vulnerabilities (CVEs and distribution advisories) affect the packages installed on your minions, and whether a fixed version is available. It needs the server; the demo shows made-up data.

![Vulnerabilities](../../../../screenshots/vulnerabilities.png)

## How it works

1. **A scan** lists each minion's installed packages. It runs a short shell script with `cmd.run` (`dpkg-query`, `rpm` or `apk`, and `uname -r` for the running kernel's release, all read-only) and shows up in Jobs like any other job. Nothing is installed on the minions.
2. **The server** matches the package versions against [OSV.dev](https://osv.dev), which collects the distributions' own security trackers: the Debian Security Tracker, Ubuntu's CVE tracker, AlmaLinux and Rocky Linux errata and Alpine's secdb. Every package version in the fleet is asked about once, and the answers are cached in the database: package versions for 12 hours, vulnerability records until OSV.dev reports a change. The running kernel's release isn't sent; the server uses it to tell [which installed kernel runs](#kernels).
3. **For Ubuntu**, the server then looks up what Ubuntu itself says about each CVE that has no fix yet, in the files Canonical publishes with its [security notices](https://github.com/canonical/ubuntu-security-notices), and shows it next to *no fix yet* (see [Ubuntu's own status](#ubuntus-own-status)). The report doesn't wait for it.

The first check of a fleet fetches every vulnerability record once and can take a minute; the page shows the progress and fills in when it's done. After that, a new scan is checked in seconds.

Covered: **Debian**, **Ubuntu**, **AlmaLinux**, **Rocky Linux** and **Alpine**. Other systems (e.g. RHEL, CentOS, SUSE, Windows) show as *not covered*.

Operators and admins can scan (it needs `cmd.run`); everyone signed in sees the results. Nothing scans by itself: to keep them current, add a [schedule](/salt-shaker/guide/schedules/) of kind **Vulnerability scan**, for example every night. Until there is an enabled one, the page says so, and an admin can add a nightly scan of every minion there with **Scan every night**. An inventory older than 30 days drops out of the report. Its summary counts the critical and high vulnerabilities it found and how many have a fix, with those only on a [kernel that isn't running](#kernels) named apart, and the **Vulnerabilities** notification event alerts you when an upgrade would fix a critical or high one.

Each minion's latest successful inventory from the last 30 days counts, so scanning the fleet in groups works. Minions not scanned for 30 days and minions whose key was deleted drop out. An inventory older than a week is marked in the *By minion* view, since it misses what was installed or upgraded since.

## Reading the results

- **Fix available**, **No fix yet** and, when there are any, **Kernel not running** above the list add up to every vulnerability found, each with how many are critical and high. A vulnerability with a fix on only some of its minions counts as **Fix available**; the list says on how many, for example *1 with a fix*. **Kernel not running** has the ones that are only in installed kernels that don't run, whether there is a fix or not (see [Kernels](#kernels)).
- Below them is how many distinct CVEs there are in how many **package findings**, for example *2,964 CVEs in 5,668 package findings*. A finding is one vulnerability in one package version (the source package's on Debian, Ubuntu and Alpine) on one minion, which is a row in the CSV export without filters. A CVE counts once however many minions and packages have it, so there are more findings than CVEs when several minions share one, or when a minion still has an older kernel installed next to the current one. An advisory can cover several CVEs, and one that names none counts as one, so the CVEs don't always add up to the two numbers above. The numbers are for the whole report, whatever the filters, with the accepted vulnerabilities left out. The same line is above the list of a single minion.
- **By vulnerability** lists every vulnerability found, worst first, with the affected package, a summary and on how many minions it was found. Open one to see each minion's installed version and the version that fixes it.
- **By minion** shows each minion's counts per severity and how many have a fix; open a minion to see its list.
- Filter by severity, search for a CVE, package or text, and choose **Fix available**, **No fix yet** or **Kernel not running** to see just those. In *By minion*, they show the minions with at least one such vulnerability, and each filter is checked on its own: a minion with an unfixed critical vulnerability and a fix for another one matches both *Critical* and **Fix available**. The filters are kept in the page address (`fix=1`, `fix=0` and `fix=inactive` for the fix).
- **Upgrade on N minions** opens [Run](/salt-shaker/guide/run/) with `pkg.install pkgs=[…] only_upgrade=True` for the minions that have a fix. Nothing runs until you start it there.
- On [Patches](/salt-shaker/guide/patches/#security-fixes), the pending upgrades that fix something are marked, and **Upgrade security fixes** installs just those. After an upgrade there, the minions' inventory is refreshed, so the report catches up right away.

**Export CSV** downloads every finding with the page's filters, one row each: the installed and fixed versions, the vulnerability and its CVEs, the severity and CVSS score, the fix deadline, a summary, when the inventory was taken and, for kernels, `running`, `not running`, `not a kernel` or `running kernel unchecked`. Each row is about one package version on one minion, so with **No fix yet** it also has the minions still without a fix for a vulnerability that others have one for, and with **Kernel not running** every kernel that isn't running, also for a vulnerability that the running one has too. Handy for a ticketing system or a report.

The [Minions](/salt-shaker/guide/minions/) list gets a **Vulnerabilities** column once there is a scan, linking to the **Vulnerabilities** tab of each minion's page, and its CSV export includes the counts.

### Severity

The rating is the distribution's own when it has one: Ubuntu's priority, the Red Hat style rating of AlmaLinux and Rocky Linux advisories, or Debian's urgency. Distributions rate a CVE for how the package is built and used there, so it can be lower than the CVSS score; Debian, for instance, marks disputed issues *unimportant*. Without a distribution rating, the CVSS v3 base score decides (9.0 and up critical, 7.0 high, 4.0 medium). The score is shown next to the rating. *Unrated* means neither is known yet.

### Ubuntu's own status

OSV.dev says that a vulnerability has no fix in an Ubuntu release, but not why. On Ubuntu minions, Ubuntu's own status follows *no fix yet*:

| On the page | Ubuntu's word | What it means |
|---|---|---|
| fix on its way | pending | vulnerable, and a fix is being worked on |
| needs fixing | needed | vulnerable, and needs a fix |
| deferred | deferred | vulnerable, with the fix put off for now |
| won't be fixed | ignored | vulnerable, and Ubuntu decided not to fix it in this release |
| not assessed yet | needs triage | Ubuntu hasn't looked yet at whether the package is vulnerable |
| affected | affected | vulnerable, without a word on when a fix comes |
| Ubuntu says not affected | not affected | OSV.dev lists it for this version all the same |
| Ubuntu says fixed | fixed | OSV.dev names no version with the fix yet |
| status only for Ubuntu Pro | | Ubuntu only has a status for this package in this release under [Ubuntu Pro](https://ubuntu.com/pro); the package may be vulnerable, and if there's a fix, it's only there |
| status unknown | | it couldn't be read yet, or Ubuntu has none for this package in this release |

- The status explains a finding and changes nothing else. Whatever it is, the vulnerability stays in the list and in every count, without a fix. To take one that *won't be fixed* out of the counts, [accept its risk](#accepting-a-risk).
- It's about one source package in one Ubuntu release. In the list, *status differs* means that the findings of a vulnerability don't all have the same one; open it to see each. One with a fix on only some of its minions has no status in the list; open it to see those of the others.
- The lookup starts once the report is there, and the first one can take minutes with an Ubuntu kernel's thousands of CVEs. The page says how far it is and fills in when it's done. A status is kept for 12 hours, then asked for again with the next report.
- When some can't be read, the page says how many and why, and the server tries again with its next report. Until then, a status that was known stays, with its date (*as of …*) once it's older than 12 hours. That's also so when the address has none of the files it's asked for, as when `UBUNTU_VEX_URL` is wrong: only when it has others does a missing file mean that Ubuntu has nothing about a CVE.

The statuses are from [Canonical's Ubuntu security notices](https://github.com/canonical/ubuntu-security-notices), licensed [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). `UBUNTU_VEX_URL=off` turns them off.

### Kernels

A minion often has several kernels installed and runs one of them. The scan asks which (`uname -r`); its release is above the minion's findings, and a label next to a kernel package's version says what it is there, for each vulnerability:

- **running kernel**: the one the minion ran when it was scanned.
- **kernel not running**: installed, but the minion ran another one. That's usually the previous kernel, kept after an upgrade, or a new one that waits for a reboot. Its vulnerabilities stay in the list, with the version that has the fix, but they don't count as fixable: they're not in **Fix available**, the **Upgrade** button, Patches or the alerts, and have no fix deadline. They count again when the minion boots that kernel, and leave the list once the package is removed. A vulnerability only has this label when OSV.dev's records also settle it for the running kernel: they list it there too, where it counts, or the running version has the fix. Otherwise it's *running kernel unchecked*.
- **not a kernel**: headers, tools or `linux-libc-dev`, which come from the kernel's source but don't run as the kernel. They're upgraded like any other package, so a fix counts. On Debian and Ubuntu, packages are listed by their source, so headers and `linux-libc-dev` of the same version as an installed kernel are one entry with it, and are labelled and counted like that kernel, also when it isn't running.
- **running kernel unchecked**: in a kernel that isn't running, but nothing tells whether the running one has the same vulnerability, so this one counts. That's so for all of them when no installed package provides the running kernel, as in a container, which runs its host's kernel, or when OSV.dev can't tell about the package that does; the line with the running kernel's release says which. It can also be a single one, when its record doesn't name the running kernel's package. On AlmaLinux and Rocky Linux many advisories name only `kernel`, which may not be installed at the running version. In a minion's list of packages, a kernel has this label when any of its vulnerabilities does.

A kernel from another repository is recognised as the running one when its package is called `linux-image-…` or `kernel…` like the distribution's. When its source package and version look like the distribution's own too, it's taken for it. A kernel from Debian's backports, an Ubuntu mainline build or one from a later release (any version later than the series the distribution fixes) is told apart: the records aren't about it, so the distribution's kernels next to it still count.

After a kernel upgrade, the old kernel runs until the minion reboots. Until then its vulnerabilities stay where they are, with their deadlines; the first scan after the reboot moves them to **Kernel not running**.

In the list, a vulnerability has the label of the running kernel when any minion has it there, and **kernel not running** only when that's so for every kernel it was found in. One that is also in other packages has no label; open it to see each. Kernels have no label on Alpine, or in an inventory from before Salt Shaker asked for the running kernel, and count like any other package there.

### Installed packages

**Installed packages** searches the same inventories for a package: type part of a name, e.g. `openssl` or `log4j`, and see each installed version with the minions that have it, newest first. The installed package names match too, so `libssl3` finds `openssl`. On Debian, Ubuntu and Alpine the name and version are the source package's (what their security trackers use), so a rebuilt binary's `+b1` suffix isn't shown. The answer is only as fresh as the last scan.

### Trend

With the server, the report's totals are kept for every day: distinct critical and high vulnerabilities, how many have a fix, and how many minions are affected. Once there are two days, **Last 90 days** charts them above the list; hover a day to see its numbers. Accepted vulnerabilities are left out, and a day when OSV.dev couldn't be reached isn't recorded.

## Fix deadlines

With the server, each vulnerability gets a deadline to be fixed by, counted from when a fix is out for it on a minion: by default **7 days for critical** and **30 days for high**. `FIX_DEADLINE_DAYS` on the server sets them, for example `critical:3,high:14,medium:90`, or `off` for none (see [configuration](/salt-shaker/reference/configuration/)).

- The clock starts the first time a report finds the vulnerability on a minion with a fixed version available, and stops once a successful scan no longer finds it there, because the package was upgraded, or finds it only in a [kernel that isn't running](#kernels). When the minion boots that kernel again, its deadlines start anew. A failed scan doesn't stop the clock. Vulnerabilities already in the fleet when you upgrade Salt Shaker start counting then.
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

- Debian and Ubuntu track many CVEs that they decided not to fix in a stable release, or haven't yet; those show *no fix yet*, on Ubuntu with [which of the two it is](#ubuntus-own-status) as far as Ubuntu says. **Fix available** narrows the list to what an upgrade solves, and **No fix yet** to what waits for the distribution. That includes the vulnerabilities of a running kernel whose series is no longer updated, where only moving to a newer one helps; a fix for another installed kernel doesn't make them fixable.
- A kernel upgrade only helps once the minion rebooted into it. The report follows the running kernel, as of the last scan (see [Kernels](#kernels)).
- OSV.dev has no records for some kernels, so a minion that runs one doesn't have its kernel's vulnerabilities in the list, which doesn't mean that there are none. The line above the minion's findings says so. On Ubuntu that's the case for some newer kernels, for example `linux-hwe-7.3` on 26.04. Others are only tracked in part, for example `linux-nvidia-6.14`, so the list may have only some of their vulnerabilities.
- On Debian, the kernel image comes from a source package of its own, such as `linux-signed-amd64`, which has no records. The kernel is checked when `linux-libc-dev` or kernel headers of the same version are installed. A kernel from backports or a later release isn't, even then: OSV.dev compares its version with the fixes of the installed release, so only the vulnerabilities without a fix there are listed. The same goes for Ubuntu's mainline builds.
- Packages on hold (`apt-mark hold`) aren't in the scan. A minion that runs a held kernel shows that no installed package provides it, and its vulnerabilities aren't listed.
- Packages from other repositories (Docker, PostgreSQL's own, PPAs, your own builds) are matched by name against the distribution's data, which may not be right for them.
- The results are only as good as the trackers; treat them as a guide for patching, not as an audit.

## Network access

The server calls `https://api.osv.dev` (no account or key). Behind a proxy, set `HTTPS_PROXY` together with `NODE_USE_ENV_PROXY=1` (Node only reads proxy variables then), and list salt-api and your identity provider in `NO_PROXY` if they're reached directly. `OSV_API_URL` points it at another server with the same API. When OSV.dev can't be reached, the page says so and shows what was cached.

With Ubuntu minions, it also calls `https://raw.githubusercontent.com` for [Ubuntu's own status](#ubuntus-own-status), one file for each CVE without a fix. Only the CVE's number is in the address. The first time, that's about 150 MB for all the CVEs of an Ubuntu kernel; after that, only files that changed are downloaded again. `UBUNTU_VEX_URL` points it at a copy of the files (the server doesn't start when the address has a user name or password in it), and `off` turns the lookup off: nothing is asked for, and no status is shown. If a firewall blocks the address, the report is complete without the statuses; the server stops after 8 failed requests in a row, when a hundred have no file and none has one, or at once when it's told that it asks too often, and tries again with its next report.
