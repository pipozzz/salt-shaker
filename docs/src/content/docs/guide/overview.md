---
title: Overview
description: How the fleet is doing, and what needs attention, on one page.
sidebar: { order: 0 }
---

**Overview** is the home page: how the fleet is doing at a glance, and a short list of what needs someone's attention, worst first.

![Overview](../../../../screenshots/overview.png)

## The numbers

Each one opens the page behind it:

- **Minions responding**: accepted minions that answered the last `manage.status`, how many didn't, and new keys waiting for approval. It fills in once the slow minions have answered.
- **Drifted or failing**: minions whose latest [compliance check](/salt-shaker/guide/compliance/) found drift or an error, and when that was.
- **Minions to patch**: minions with pending upgrades from their latest [patch scan](/salt-shaker/guide/patches/).
- **Critical & high to fix**: the critical and high vulnerabilities in the [vulnerability report](/salt-shaker/guide/vulnerabilities/) that have a fix, also when only some of their minions do. Below it: how many have none yet, how many are only on a [kernel that isn't running](/salt-shaker/guide/vulnerabilities/#kernels), how many of any severity are past their fix deadline, and how many minions have any vulnerability at all. It's red when a critical one can be fixed, amber for a high one, grey when the ones left have no fix or are on a kernel that isn't running, and green when there are none. Accepted risks are left out.
- **Failed jobs, last day**: jobs that failed on at least one minion.

## Needs attention

What to look at, critical first, each with a button to the page where it's dealt with:

| Level | When |
| --- | --- |
| Critical | minions aren't responding; the highstate fails on a minion; the [integrity check](/salt-shaker/guide/integrity/) found a high-severity sign of a break-in; Falco posted critical alerts in the last day; a critical vulnerability has a fix; a critical vulnerability is past its [fix deadline](/salt-shaker/guide/vulnerabilities/#fix-deadlines) |
| Warning | new minions wait for approval; the integrity check found medium-severity signs of a break-in; minions drifted from their states; a high vulnerability has a fix; other vulnerabilities are past their fix deadline; jobs failed in the last day |
| Info | no compliance check or vulnerability scan in a week; accepted risks end within a week; fix deadlines within 3 days; minions have pending upgrades (when no fixable vulnerability is listed already) |

When nothing is listed, it says *All clear*. The 90-day vulnerability trend is next to the list.

Compliance, patches, vulnerabilities and failed jobs are recorded by the server. Without it ([direct mode](/salt-shaker/deploy/direct-mode/)), the overview shows minions and keys only. The minions list itself moved to **Minions** (`/minions`); old links with its filters still open it.
