---
title: Integrity
description: Signs that someone got into a minion, from a scheduled osquery check and from Falco.
sidebar: { order: 3 }
---

**Integrity** answers "has someone got into one of our machines?" in two ways:

- **The integrity check**, run on a [schedule](/salt-shaker/guide/schedules/), reads each minion with [osquery](/salt-shaker/guide/query/) and reports what's new since the minion's baseline, or suspicious wherever it is.
- **[Falco](https://falco.org)** watches the system calls on a minion as they happen and posts an alert when one of its rules matches: a shell in a container, a read of `/etc/shadow`, a program written to `/usr/bin`, a connection to a known command-and-control server.

The check catches what an intruder leaves behind, such as a key, a cron job, an account or a service. Falco catches what they do, even when it leaves nothing behind, such as a shell that runs a command and exits.

It needs the server; the demo shows a made-up break-in on db-01 and web-02.

:::caution[What this can't do]
Both run on the minion. An intruder who has root there can stop Falco, change osquery's answers or hide behind a kernel rootkit. They catch the usual break-ins: a planted SSH key, a miner, a cron job that downloads something, a second root account. They don't catch a careful attacker. When something turns up, treat the minion as compromised and look at it from the outside, for example from a snapshot or with your provider's console.
:::

## The integrity check

Add a schedule of kind **Integrity check**. Until there is one, the page offers **Check every 6 hours**, which checks every minion every six hours. The minions need osquery; [Query](/salt-shaker/guide/query/) installs it where it's missing. Each run is one `osqueryi` query through `cmd.run`, and changes nothing on the minions.

A minion's first successful check is its **baseline**: what it has then counts as normal. From then on, each check compares:

| Check | Severity | A finding is |
| --- | --- | --- |
| Another account with user id 0 | high | any account other than root with uid 0 |
| `/etc/ld.so.preload` is in use | high | the file exists and isn't empty (userland rootkits use it) |
| A program runs from a temporary directory | high | a process started from `/tmp`, `/var/tmp` or `/dev/shm` |
| A setuid program in a temporary directory | high | a setuid binary in those directories |
| New authorized SSH key | high | a key in an `authorized_keys` file that the baseline didn't have |
| New account that can log in | high | a local account with a login shell |
| New sudo rule | high | a sudoers line |
| New cron job | high | a crontab entry |
| New process whose program is gone | high | a process whose program was deleted, or that runs from memory, outside the system directories |
| New running service | medium | an active systemd service |
| New listening port | medium | a program accepting connections from the network (not from localhost) |
| Login from a new place | medium | a user logging in from an address that never logged in as them |

The first four are suspicious anywhere, so they're findings from the first check on. The others are compared with the baseline.

A finding stays until an admin looks at it, also after it's gone from the minion: an intruder covering their tracks doesn't clear the alert. It's marked *gone* with when it went.

- **Accept** says a finding is fine, such as the new service you installed or the colleague's key. It joins the baseline and isn't reported again. A finding that's gone is forgotten when accepted. **Accept all** does this for every finding on a minion.
- **Minions** lists each minion's last check, how many items its baseline has and its findings. Minions where the check failed show why, for example *osquery is not installed*. **Show items** lists everything the check knows on a minion. **New baseline** forgets it all, so the next check takes a fresh baseline; use it after rebuilding a minion.

Something that leaves the baseline is forgotten, so it's new again if it comes back. Logins are the exception: they're kept, since the login records rotate.

Each run's summary on Schedules says how many findings were new. The **Integrity check** notification event alerts with the findings. High-severity findings are sent as errors.

## Acting on what turned up

An admin who may run `cmd.run` can deal with a finding from where it's listed. The red buttons next to it fit what it is:

| Finding | Action | What it does on the minion |
| --- | --- | --- |
| A program running from a temporary directory, or a process whose program is gone | **Kill process** | Kills every process running that program. |
| A setuid program in a temporary directory, `/etc/ld.so.preload`, a program in a temporary directory, a sudo rule in `/etc/sudoers.d` | **Quarantine file** | Moves the file into the quarantine, unreadable. A sudo rule goes with its whole file. |
| An account, a second uid 0 account, a login from a new place | **Lock account** | Turns its password off, expires the account (which also stops SSH key logins), sets its shell to nologin and kills its processes. Never root. For a uid 0 account its processes are root's, so they keep running: isolate the minion to cut them off. |
| An authorized SSH key | **Remove key** | Takes the key out of its `authorized_keys`, keeping the old file. |
| A cron job | **Disable job** | Comments out its line, keeping the old file; a user's crontab is changed with `crontab`, so cron sees it. |
| A service | **Stop service** | Stops and disables it. Never `salt-minion`. |
| A listening port | **Kill listener** | Kills the process listening on it, unless that's systemd's socket activation or `salt-minion`. |
| A login from a new address | **Block address** | Drops everything from that address, with nftables or iptables. |

**Isolate**, next to a minion's findings, on a Falco alert of priority `error` or worse, and in the **Act…** menu on **Minions**, cuts the minion off from everything but the Salt master and itself, SSH included. Whoever is on it can't reach anything else, and Salt still can, so you can look at it, take files off it and run the actions above. The master's address is the one the minion is connected to on 4505 or 4506; when it can't tell, isolation is refused rather than risk losing the minion. **Lift isolation** and **Lift blocks** in the same menu undo it.

Every action asks first and shows the script it runs. It runs on that one minion as a `cmd.run` job, so it's in the job history and the [audit log](/salt-shaker/guide/users-audit/) with its script, and it prints what it did. What it moves or changes is kept under `/var/lib/salt-shaker/quarantine/<time>/` on the minion, at its original path. After a successful action you can accept the finding; otherwise the next check marks it *gone*.

:::caution
Firewall rules from **Block address** and **Isolate** aren't saved, so a reboot lifts them. That's a way back if isolation cuts off more than it should, and a reason to rebuild a compromised minion rather than reboot it. None of the actions remove what an intruder may have hidden elsewhere: they stop the damage while you look.
:::

## Falco

The **Falco** tab lists the alerts Falco posted, newest first, with their priority, rule and Falco's own description. Filter by priority, or open the page from a minion to see that minion's alerts.

### Setting it up

Admins set Falco up from the **Falco** tab with **Install on minions**. Pick the minions and click **Install Falco**. On each minion, `cmd.run` runs a script that:

1. adds the falcosecurity package repository (apt, or dnf/yum) and installs `falco` with its **modern eBPF** probe, which needs no kernel headers or module;
2. writes `/etc/falco/config.d/salt-shaker.yaml`, which turns on JSON output and `http_output` to this server's URL;
3. enables and restarts `falco-modern-bpf.service`.

The modern eBPF probe needs a kernel with BTF, usually 5.8 or newer, on x86_64 or aarch64. Falco's own rules come with the package, and `falcoctl` keeps them up to date.

The URL Falco posts to is `PUBLIC_URL/api/ingest/falco/<token>`. Falco can't send headers, so the token is in the path. It's made the first time an admin opens the setup. The minions need to reach that URL over http, or https with a certificate they trust.

Running the install again on a minion that has Falco only rewrites the URL. **New token** turns the old URL away: run the install again on the minions so they post with the new one. The token is also in the install job's arguments, which the job history keeps. Make a new token if you'd rather the old one stopped working.

Already running Falco or falcosidekick? Point its `http_output` (or falcosidekick's webhook output) at the URL from **Copy URL**. It takes one alert per request, an array of alerts, or one alert per line.

### Which alerts are kept and which notify

The alert's hostname is matched to a minion by its id, its `host` or `fqdn` grain, or the first part of its id. An alert from a host that isn't a minion is kept under its hostname.

| Setting | Default | |
| --- | --- | --- |
| `FALCO_MIN_PRIORITY` | `notice` | alerts below this are dropped |
| `FALCO_NOTIFY_PRIORITY` | `warning` | alerts at or above this send the **Falco alerts** notification |

The priorities, most urgent first, are `emergency`, `alert`, `critical`, `error`, `warning`, `notice`, `informational` and `debug`.

A noisy rule doesn't flood the channels: each rule notifies once per minion every 15 minutes, and the next notification says how many came in between. Critical and worse are sent as errors. Alerts are kept as long as the job history (`JOB_RETENTION_DAYS`).

## Elsewhere

- The [Overview](/salt-shaker/guide/overview/) lists findings as *signs of a break-in*, critical when one is high severity, and critical Falco alerts of the last day.
- A minion's page says when it has findings or Falco alerts from the last day, with a link here.
- Accepting findings, new baselines and new Falco tokens are in the [audit log](/salt-shaker/guide/users-audit/), and so is every action, as the `cmd.run` job it runs.
