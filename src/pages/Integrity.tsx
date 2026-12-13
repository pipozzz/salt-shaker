import clsx from 'clsx'
import { Activity, CalendarClock, Check, Fingerprint, KeyRound, Play, RotateCcw, ScanEye, ServerCrash, ShieldAlert, ShieldBan, ShieldCheck, X, Zap } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { FalcoEvent, IntegrityFinding, IntegrityMinion } from '../api/server'
import type { TargetType } from '../api/types'
import { TargetField } from '../components/TargetField'
import { Badge, Button, Card, CardHeader, CopyButton, Empty, ErrorBox, Modal, PageHeader, PermNote, Select, Spinner, Stat, Tabs, type Tone } from '../components/ui'
import { useAutomationApi, useCanSchedule } from '../lib/automation'
import { relTime } from '../lib/format'
import { useAsync } from '../lib/hooks'
import { atLeast, FALCO_INSTALL_KWARG, FALCO_PRIORITIES, falcoInstallScript, INTEGRITY_CHECKS, integrityCheck, type FalcoPriority } from '../lib/integrity'
import { actionResult, findingActions, INTEGRITY_ACTION_KWARG, MINION_ACTIONS, type IntegrityAction } from '../lib/integrity-actions'
import { useIntegrityApi } from '../lib/integrityapi'
import { useCan, useSession } from '../lib/session'
import { useJob } from '../lib/useJob'

const ago = (iso: string | null) => (iso ? relTime(new Date(iso)) : '—')

const PRIORITY_TONE: Record<FalcoPriority, Tone> = { emergency: 'red', alert: 'red', critical: 'red', error: 'red', warning: 'amber', notice: 'blue', informational: 'zinc', debug: 'zinc' }
const label = (p: string) => p.charAt(0).toUpperCase() + p.slice(1)

export function FalcoPriorityBadge({ priority }: { priority: FalcoPriority }) {
  return <Badge tone={PRIORITY_TONE[priority] ?? 'zinc'}>{label(priority)}</Badge>
}

/** the schedule the notice offers: every minion, every six hours */
const CHECK_SCHEDULE = { name: 'Integrity check', kind: 'integrity', target: '*', targetType: 'glob', cron: '0 */6 * * *' } as const

type Tab = 'findings' | 'minions' | 'falco'

/** Signs of a break-in: what the integrity check found new on minions, and what Falco saw happen. */
export function IntegrityPage() {
  const api = useIntegrityApi()
  const { session } = useSession()
  const admin = session?.mode === 'demo' || (session?.mode === 'server' && session.eauth === 'admin')
  const can = useCan()
  // acting on a minion is a cmd.run job, so it takes that permission too
  const canAct = admin && can('local', 'cmd.run')
  const [params, setParams] = useSearchParams()
  const only = params.get('minion') ?? undefined
  const [tab, setTab] = useState<Tab>((params.get('tab') as Tab) || 'findings')
  const data = useAsync(() => api.overview(only), [api, only])
  const o = data.data
  const findings = o?.findings ?? []
  const high = findings.filter((f) => integrityCheck(f.check)?.severity === 'high').length
  const withBaseline = o?.minions.filter((m) => m.baselineAt).length ?? 0
  const troubled = o?.minions.filter((m) => m.error) ?? []

  return (
    <>
      <PageHeader
        title="Integrity"
        description="Signs that someone got into a minion: what the scheduled integrity check finds that's new since a minion's baseline or suspicious anywhere, and what Falco sees happen as it happens. Both run on the minions, so someone with root there can hide from them; they catch the usual break-ins, not a careful one."
      />
      {only && (
        <p className="mb-4 flex items-center gap-2 text-sm">
          Only <span className="font-mono">{only}</span>
          <button
            aria-label="Show every minion"
            className="rounded p-0.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            onClick={() => {
              params.delete('minion')
              setParams(params)
            }}
          >
            <X className="size-3.5" />
          </button>
        </p>
      )}
      {data.error && <ErrorBox error={data.error} onRetry={data.reload} />}
      {!o && !data.error && <Spinner />}
      {o && (
        <div className="space-y-6">
          {o.schedules.length === 0 && <ScheduleNotice onAdded={data.reload} />}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="New findings" value={findings.length} icon={<ShieldAlert className="size-4" />} tone={high ? 'red' : findings.length ? 'amber' : 'green'} hint={findings.length ? `${high} high` : 'nothing new'} />
            <Stat label="Minions with a baseline" value={withBaseline} icon={<Fingerprint className="size-4" />} hint={o.minions.length ? `of ${o.minions.length} checked` : 'none checked yet'} />
            <Stat label="Check failing" value={troubled.length} icon={<ServerCrash className="size-4" />} tone={troubled.length ? 'amber' : 'zinc'} hint={troubled.length ? troubled.slice(0, 3).map((m) => m.minion).join(', ') : undefined} />
            <Stat label="Falco alerts, 24 h" value={o.falco.day} icon={<Activity className="size-4" />} tone={o.falco.urgent ? 'red' : o.falco.day ? 'amber' : 'zinc'} hint={o.falco.day ? `${o.falco.urgent} critical or worse, on ${o.falco.minions} ${o.falco.minions === 1 ? 'minion' : 'minions'}` : o.falco.lastAt ? `last ${ago(o.falco.lastAt)}` : 'none yet'} />
          </div>
          <Tabs
            value={tab}
            onChange={setTab}
            items={[
              { value: 'findings', label: `Findings${findings.length ? ` (${findings.length})` : ''}` },
              { value: 'minions', label: 'Minions' },
              { value: 'falco', label: 'Falco' },
            ]}
          />
          {tab === 'findings' && <Findings findings={findings} admin={admin} canAct={canAct} onChange={data.reload} />}
          {tab === 'minions' && <Minions minions={o.minions} admin={admin} canAct={canAct} onChange={data.reload} />}
          {tab === 'falco' && <Falco minion={only} admin={admin} canAct={canAct} falco={o.falco} onChange={data.reload} />}
        </div>
      )}
    </>
  )
}

function ScheduleNotice({ onAdded }: { onAdded: () => void }) {
  const automation = useAutomationApi()
  const canSchedule = useCanSchedule()
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const add = async () => {
    setAdding(true)
    setError(null)
    try {
      await automation.createSchedule({ ...CHECK_SCHEDULE })
      onAdded()
    } catch (e) {
      setError(e as Error)
    } finally {
      setAdding(false)
    }
  }
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-64 flex-1">
          <strong>No integrity check is scheduled.</strong> It reads accounts, SSH keys, sudo rules, cron jobs, services, ports, logins and processes with{' '}
          <Link to="/query" className="underline underline-offset-2">
            osquery
          </Link>
          ; a minion's first check is its baseline.{' '}
          {canSchedule ? (
            <>
              Check every minion every six hours, or add your own{' '}
              <Link to="/schedules" className="underline underline-offset-2">
                schedule
              </Link>{' '}
              of kind <em>Integrity check</em>.
            </>
          ) : (
            <>Ask an admin to add a schedule of kind <em>Integrity check</em>.</>
          )}
        </p>
        {canSchedule && (
          <Button size="sm" variant="primary" icon={<CalendarClock className="size-4" />} loading={adding} onClick={add}>
            Check every 6 hours
          </Button>
        )}
      </div>
      {error && <p className="mt-2 text-red-700 dark:text-red-400">{error.message}</p>}
    </div>
  )
}

function SeverityBadge({ check }: { check: string }) {
  const c = integrityCheck(check)
  return <Badge tone={c?.severity === 'high' ? 'red' : 'amber'}>{c?.severity === 'high' ? 'High' : 'Medium'}</Badge>
}

function Findings({ findings, admin, canAct, onChange }: { findings: IntegrityFinding[]; admin: boolean; canAct: boolean; onChange: () => void }) {
  const api = useIntegrityApi()
  const [acting, setActing] = useState<{ minion: string; action: IntegrityAction; finding?: IntegrityFinding } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const accept = async (key: string, sel: { ids?: number[]; minion?: string }) => {
    setBusy(key)
    setError(null)
    try {
      await api.accept(sel)
      onChange()
    } catch (e) {
      setError(e as Error)
    } finally {
      setBusy(null)
    }
  }
  if (!findings.length)
    return (
      <Card>
        <Empty icon={<ShieldCheck />} title="Nothing new">
          No minion has anything its baseline didn't, and nothing suspicious turned up. New findings also go to the <em>Integrity check</em> notification.
        </Empty>
      </Card>
    )
  const order = new Map(INTEGRITY_CHECKS.map((c, i) => [c.id, i]))
  const byMinion = new Map<string, IntegrityFinding[]>()
  for (const f of findings) byMinion.set(f.minion, [...(byMinion.get(f.minion) ?? []), f])
  return (
    <div className="space-y-4">
      {error && <ErrorBox error={error} />}
      {[...byMinion].map(([minion, list]) => (
        <Card key={minion}>
          <CardHeader
            title={
              <Link to={`/minions/${encodeURIComponent(minion)}`} className="font-mono hover:text-accent-600">
                {minion}
              </Link>
            }
            subtitle={`${list.length} new ${list.length === 1 ? 'finding' : 'findings'}`}
            actions={
              <>
                {canAct && (
                  <Button size="sm" variant="danger" icon={<ShieldBan className="size-3.5" />} onClick={() => setActing({ minion, action: MINION_ACTIONS.isolate })} aria-label={`Isolate ${minion}`}>
                    Isolate
                  </Button>
                )}
                {admin && list.length > 1 && (
                  <Button size="sm" icon={<Check className="size-3.5" />} loading={busy === minion} onClick={() => void accept(minion, { minion })}>
                    Accept all
                  </Button>
                )}
              </>
            }
          />
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800/70" aria-label={`Findings on ${minion}`}>
            {[...list]
              .sort((a, b) => (order.get(a.check) ?? 99) - (order.get(b.check) ?? 99))
              .map((f) => {
                const c = integrityCheck(f.check)
                return (
                  <li key={f.id} className="flex flex-wrap items-start gap-x-4 gap-y-1 px-4 py-3 text-sm">
                    <div className="min-w-64 flex-1">
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        <SeverityBadge check={f.check} />
                        <span title={c?.why}>{c?.title ?? f.check}</span>
                        {f.goneAt && (
                          <Badge title={`Not there since ${new Date(f.goneAt).toLocaleString()}; kept until someone looks at it`}>gone {ago(f.goneAt)}</Badge>
                        )}
                      </p>
                      <p className="mt-1 font-mono text-xs break-all">{f.item}</p>
                      {f.detail && <p className="mt-0.5 font-mono text-xs break-all text-zinc-500 dark:text-zinc-400">{f.detail}</p>}
                      {c && <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">{c.why}</p>}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {canAct &&
                        !f.goneAt &&
                        findingActions(f).map((a) => (
                          <Button key={a.id} size="sm" variant="danger" icon={<Zap className="size-3.5" />} onClick={() => setActing({ minion, action: a, finding: f })} aria-label={`${a.label}: ${c?.title ?? f.check} on ${minion}`}>
                            {a.label}
                          </Button>
                        ))}
                      <span className="text-xs whitespace-nowrap text-zinc-500 dark:text-zinc-400" title={new Date(f.firstSeen).toLocaleString()}>
                        found {ago(f.firstSeen)}
                      </span>
                      {admin && (
                        <Button size="sm" icon={<Check className="size-3.5" />} loading={busy === String(f.id)} onClick={() => void accept(String(f.id), { ids: [f.id] })} aria-label={`Accept ${c?.title ?? f.check} on ${minion}`}>
                          Accept
                        </Button>
                      )}
                    </div>
                  </li>
                )
              })}
          </ul>
        </Card>
      ))}
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        {admin
          ? 'Accept what you know about: it joins the baseline and isn’t reported again. A finding that’s gone goes away when accepted.'
          : 'An admin accepts what is known to be fine.'}
        {canAct && ' The red buttons act on the minion, each after you confirm it: what they change is kept under /var/lib/salt-shaker/quarantine there.'}
      </p>
      {acting && <ActionModal {...acting} onClose={() => setActing(null)} onChange={onChange} />}
    </div>
  )
}

/**
 * Confirms an action, runs it on the one minion as a cmd.run job, and says what it did; after one
 * that dealt with a finding, offers to accept it (else the next check marks it gone).
 */
function ActionModal({ minion, action, finding, onClose, onChange }: { minion: string; action: IntegrityAction; finding?: IntegrityFinding; onClose: () => void; onChange: () => void }) {
  const api = useIntegrityApi()
  const job = useJob()
  const [error, setError] = useState<Error | null>(null)
  const [accepted, setAccepted] = useState(false)
  const run = async () => {
    setError(null)
    try {
      await job.start(minion, 'list', 'cmd.run', [action.script], { ...INTEGRITY_ACTION_KWARG })
    } catch (e) {
      setError(e as Error)
    }
  }
  const accept = async () => {
    if (!finding) return
    try {
      await api.accept({ ids: [finding.id] })
      setAccepted(true)
      onChange()
    } catch (e) {
      setError(e as Error)
    }
  }
  const r = job.run
  const ret = r?.results[minion]
  const res = ret === undefined ? null : actionResult(ret)
  const lost = !!r && ret === undefined && (r.done || r.gaveUp.includes(minion))
  return (
    <Modal open onClose={onClose} title={`${action.label} on ${minion}`}>
      <div className="space-y-4 text-sm">
        <p>{action.what}</p>
        {finding && (
          <p className="font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">
            {integrityCheck(finding.check)?.title ?? finding.check}: {finding.item}
          </p>
        )}
        <details className="text-xs">
          <summary className="cursor-pointer text-zinc-500 dark:text-zinc-400">The script it runs</summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded-lg bg-zinc-50 p-3 font-mono whitespace-pre-wrap dark:bg-zinc-950">{action.script}</pre>
        </details>
        {error && <ErrorBox error={error} />}
        {res && (
          <p role="status" className={clsx('rounded-lg p-3 font-mono text-xs break-all', res.failed ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-400' : 'bg-green-50 text-green-800 dark:bg-green-950/40 dark:text-green-300')}>
            {res.failed ? 'Failed: ' : ''}
            {res.text}
          </p>
        )}
        {lost && <p className="text-amber-700 dark:text-amber-400">{minion} didn&apos;t answer: look in the job history for the job {r.jid}.</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {!r ? (
            <>
              <Button onClick={onClose}>Cancel</Button>
              <Button variant="danger" icon={<Zap className="size-4" />} onClick={() => void run()}>
                {action.label}
              </Button>
            </>
          ) : !r.done && !res ? (
            <Button variant="danger" loading>
              {action.label}
            </Button>
          ) : (
            <>
              {finding && res && !res.failed && !accepted && (
                <Button icon={<Check className="size-4" />} onClick={() => void accept()}>
                  Accept finding
                </Button>
              )}
              {accepted && <span className="self-center text-xs text-zinc-500 dark:text-zinc-400">Accepted.</span>}
              <Button variant="primary" onClick={onClose}>
                Done
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}

function Minions({ minions, admin, canAct, onChange }: { minions: IntegrityMinion[]; admin: boolean; canAct: boolean; onChange: () => void }) {
  const api = useIntegrityApi()
  const [acting, setActing] = useState<{ minion: string; action: IntegrityAction } | null>(null)
  const [showing, setShowing] = useState<string | null>(null)
  const [resetting, setResetting] = useState<string | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const reset = async (minion: string) => {
    if (!window.confirm(`Forget ${minion}'s baseline and findings? Its next check takes a new baseline, so whatever is on it then counts as normal.`)) return
    setResetting(minion)
    setError(null)
    try {
      await api.reset(minion)
      onChange()
    } catch (e) {
      setError(e as Error)
    } finally {
      setResetting(null)
    }
  }
  if (!minions.length)
    return (
      <Card>
        <Empty icon={<Fingerprint />} title="No minion checked yet">
          Once a scheduled integrity check runs, each minion it reaches shows here with its baseline.
        </Empty>
      </Card>
    )
  return (
    <Card>
      {error && (
        <div className="p-4">
          <ErrorBox error={error} />
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-zinc-500 dark:text-zinc-400">
            <tr className="border-b border-zinc-100 dark:border-zinc-800">
              <th className="px-4 py-2 font-medium">Minion</th>
              <th className="px-4 py-2 font-medium">Last check</th>
              <th className="px-4 py-2 font-medium">Baseline</th>
              <th className="px-4 py-2 font-medium">Accepted</th>
              <th className="px-4 py-2 font-medium">New</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
            {minions.map((m) => (
              <tr key={m.minion}>
                <td className="px-4 py-2 font-mono">
                  <Link to={`/minions/${encodeURIComponent(m.minion)}`} className="hover:text-accent-600">
                    {m.minion}
                  </Link>
                </td>
                <td className="px-4 py-2">
                  {m.error ? (
                    <span className="text-amber-700 dark:text-amber-400" title={m.error}>
                      {m.error.length > 60 ? `${m.error.slice(0, 60)}…` : m.error}
                    </span>
                  ) : (
                    <span title={new Date(m.checkedAt).toLocaleString()}>{ago(m.checkedAt)}</span>
                  )}
                </td>
                <td className="px-4 py-2">{m.baselineAt ? <span title={`Taken ${new Date(m.baselineAt).toLocaleString()}`}>{m.baseline} items</span> : <span className="text-zinc-400">none yet</span>}</td>
                <td className="px-4 py-2">{m.accepted || '—'}</td>
                <td className="px-4 py-2">{m.findings ? <Badge tone="red">{m.findings}</Badge> : '—'}</td>
                <td className="px-4 py-2 text-right whitespace-nowrap">
                  {canAct && (
                    <Select
                      aria-label={`Act on ${m.minion}`}
                      className="mr-2 w-auto py-1 text-xs"
                      value=""
                      onChange={(e) => {
                        const a = MINION_ACTIONS[e.target.value as keyof typeof MINION_ACTIONS]
                        if (a) setActing({ minion: m.minion, action: a })
                      }}
                    >
                      <option value="">Act…</option>
                      {Object.values(MINION_ACTIONS).map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </Select>
                  )}
                  {m.baselineAt && (
                    <Button size="sm" variant="ghost" onClick={() => setShowing(m.minion)}>
                      Show items
                    </Button>
                  )}
                  {admin && m.baselineAt && (
                    <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} loading={resetting === m.minion} onClick={() => void reset(m.minion)}>
                      New baseline
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {showing && <ItemsModal minion={showing} onClose={() => setShowing(null)} />}
      {acting && <ActionModal {...acting} onClose={() => setActing(null)} onChange={onChange} />}
    </Card>
  )
}

const STATE_TONE: Record<IntegrityFinding['state'], Tone> = { baseline: 'zinc', accepted: 'green', new: 'red' }

function ItemsModal({ minion, onClose }: { minion: string; onClose: () => void }) {
  const api = useIntegrityApi()
  const items = useAsync(() => api.items(minion), [api, minion])
  return (
    <Modal open onClose={onClose} title={`What the check knows on ${minion}`} wide>
      {items.loading && <Spinner />}
      {items.error && <ErrorBox error={items.error} />}
      {items.data && (
        <ul className="max-h-[60vh] divide-y divide-zinc-100 overflow-y-auto text-sm dark:divide-zinc-800/70" aria-label={`Items on ${minion}`}>
          {items.data.items.map((it) => (
            <li key={it.id} className="flex items-start gap-3 py-2">
              <Badge tone={STATE_TONE[it.state]}>{it.state}</Badge>
              <div className="min-w-0 flex-1">
                <p className="text-xs text-zinc-500 dark:text-zinc-400">{integrityCheck(it.check)?.title.replace(/^New /, '') ?? it.check}</p>
                <p className="font-mono text-xs break-all">{it.item}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}

function Falco({ minion, admin, canAct, falco, onChange }: { minion?: string; admin: boolean; canAct: boolean; falco: { setUp: boolean; lastAt: string | null; keep: FalcoPriority; notify: FalcoPriority }; onChange: () => void }) {
  const api = useIntegrityApi()
  const [priority, setPriority] = useState<FalcoPriority | ''>('')
  const [isolating, setIsolating] = useState<string | null>(null)
  const [pages, setPages] = useState<FalcoEvent[][]>([])
  const first = useAsync(() => api.falcoEvents({ minion, priority: priority || undefined, limit: 50 }), [api, minion, priority])
  const [more, setMore] = useState<boolean | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const events = [...(first.data?.events ?? []), ...pages.flat()]
  const hasMore = more ?? first.data?.more ?? false
  const loadMore = async () => {
    setLoadingMore(true)
    try {
      const res = await api.falcoEvents({ minion, priority: priority || undefined, before: events[events.length - 1]?.id, limit: 50 })
      setPages((p) => [...p, res.events])
      setMore(res.more)
    } finally {
      setLoadingMore(false)
    }
  }
  return (
    <div className="space-y-6">
      {admin && <FalcoSetup falco={falco} onChange={onChange} />}
      <Card>
        <CardHeader
          title="Falco alerts"
          subtitle={`Kept from ${label(falco.keep)} up; ${label(falco.notify)} and up notify (the Falco alert notification), once per rule and minion in 15 minutes.`}
          actions={
            <Select
              aria-label="Priority"
              value={priority}
              onChange={(e) => {
                setPriority(e.target.value as FalcoPriority | '')
                setPages([])
                setMore(null)
              }}
            >
              <option value="">Every priority</option>
              {FALCO_PRIORITIES.filter((p) => atLeast(p, falco.keep)).map((p) => (
                <option key={p} value={p}>
                  {label(p)} and up
                </option>
              ))}
            </Select>
          }
        />
        {first.loading && !first.data && <Spinner />}
        {first.error && <ErrorBox error={first.error} onRetry={first.reload} />}
        {first.data && !events.length && (
          <Empty icon={<ScanEye />} title={falco.lastAt ? 'No alerts here' : 'No alerts yet'}>
            {falco.lastAt ? 'Nothing matches the filter.' : 'Once Falco runs on minions and posts here, what it sees shows up as it happens.'}
          </Empty>
        )}
        {events.length > 0 && (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800/70" aria-label="Falco alerts">
            {events.map((e) => (
              <li key={e.id} className="px-4 py-3 text-sm">
                <p className="flex flex-wrap items-center gap-2">
                  <FalcoPriorityBadge priority={e.priority} />
                  <span className="font-medium">{e.rule}</span>
                  <Link to={`/minions/${encodeURIComponent(e.minion)}`} className="font-mono text-xs text-zinc-600 hover:text-accent-600 dark:text-zinc-400">
                    {e.minion}
                  </Link>
                  <span className="ml-auto text-xs text-zinc-500 dark:text-zinc-400" title={new Date(e.at).toLocaleString()}>
                    {ago(e.at)}
                  </span>
                  {canAct && atLeast(e.priority, 'error') && (
                    <Button size="sm" variant="danger" icon={<ShieldBan className="size-3.5" />} onClick={() => setIsolating(e.minion)} aria-label={`Isolate ${e.minion}: ${e.rule}`}>
                      Isolate
                    </Button>
                  )}
                </p>
                <p className="mt-1 font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">{e.output}</p>
              </li>
            ))}
          </ul>
        )}
        {hasMore && (
          <div className="border-t border-zinc-100 p-3 text-center dark:border-zinc-800">
            <Button size="sm" loading={loadingMore} onClick={() => void loadMore()}>
              Older alerts
            </Button>
          </div>
        )}
      </Card>
      {isolating && <ActionModal minion={isolating} action={MINION_ACTIONS.isolate} onClose={() => setIsolating(null)} onChange={onChange} />}
    </div>
  )
}

/** Installs Falco on minions and points it at this server; the URL holds the token that lets it post. */
function FalcoSetup({ falco, onChange }: { falco: { setUp: boolean; lastAt: string | null }; onChange: () => void }) {
  const api = useIntegrityApi()
  const can = useCan()
  const canRun = can('local', 'cmd.run')
  const job = useJob()
  const [open, setOpen] = useState(!falco.lastAt)
  const [tgt, setTgt] = useState('*')
  const [tgtType, setTgtType] = useState<TargetType>('glob')
  const [error, setError] = useState<Error | null>(null)
  const [url, setUrl] = useState<string | null>(null)
  const [rotated, setRotated] = useState(false)
  const [rotating, setRotating] = useState(false)

  const install = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    try {
      const setup = await api.falcoSetup()
      setUrl(setup.url)
      await job.start(tgt, tgtType, 'cmd.run', [falcoInstallScript(setup.url)], { ...FALCO_INSTALL_KWARG })
      onChange()
    } catch (err) {
      setError(err as Error)
    }
  }
  const rotate = async () => {
    if (!window.confirm('Make a new token? Minions keep posting with the old one, and are turned away, until you set Falco up on them again.')) return
    setRotating(true)
    setError(null)
    try {
      setUrl((await api.rotateFalcoToken()).url)
      setRotated(true)
    } catch (err) {
      setError(err as Error)
    } finally {
      setRotating(false)
    }
  }
  const r = job.run
  return (
    <Card>
      <CardHeader
        title="Set up Falco"
        subtitle={falco.lastAt ? `Falco posted last ${ago(falco.lastAt)}.` : 'No minion has posted yet.'}
        actions={
          <>
            {falco.setUp && (
              <Button size="sm" variant="ghost" icon={<KeyRound className="size-3.5" />} loading={rotating} onClick={() => void rotate()}>
                New token
              </Button>
            )}
            <Button size="sm" onClick={() => setOpen((v) => !v)}>
              {open ? 'Hide' : 'Install on minions'}
            </Button>
          </>
        }
      />
      {rotated && <p className="px-4 pb-3 text-sm text-amber-700 dark:text-amber-400">New token made: install on the minions again so Falco posts with it.</p>}
      {open && (
        <div className="space-y-3 px-4 pb-4 text-sm">
          <p className="text-zinc-600 dark:text-zinc-400">
            Installs Falco from the falcosecurity packages (apt or dnf/yum) with its modern eBPF probe, which needs a kernel with BTF (5.8 or newer, x86_64 or aarch64), and has it post every alert to this server. Running it again on a minion that has Falco only points it here again. The minions must reach this server&apos;s address over http, or https with a valid certificate.
          </p>
          <form onSubmit={install} className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-1">
              <TargetField
                tgt={tgt}
                tgtType={tgtType}
                onChange={(t, tt) => {
                  setTgt(t)
                  setTgtType(tt)
                }}
              />
            </div>
            <Button type="submit" variant="primary" icon={<Play className="size-4" />} disabled={!canRun || !tgt.trim()} loading={!!r && !r.done}>
              Install Falco
            </Button>
          </form>
          {!canRun && <PermNote>Installing needs permission for cmd.run.</PermNote>}
          {error && <ErrorBox error={error} />}
          {url && (
            <p className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              Falco posts to <span className="font-mono break-all">{url.replace(/(fal_[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/, '$1…')}</span>
              <CopyButton text={url} label="Copy URL" />
            </p>
          )}
          {r && (
            <ul className="divide-y divide-zinc-100 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800" aria-label="Falco install">
              {r.minions.map((m) => {
                const out = r.results[m]
                const text = typeof out === 'string' ? out : out === undefined ? '' : JSON.stringify(out)
                const failed = out !== undefined && (/^ERROR|error|denied|not found|needs a kernel/i.test(text) || typeof out !== 'string')
                return (
                  <li key={m} className="flex items-start gap-3 px-3 py-2">
                    <span className="w-32 shrink-0 font-mono text-xs">{m}</span>
                    <span className={clsx('min-w-0 flex-1 font-mono text-xs break-all', failed ? 'text-red-700 dark:text-red-400' : 'text-zinc-600 dark:text-zinc-400')}>
                      {out === undefined ? (r.gaveUp.includes(m) ? 'no answer' : r.done ? 'no answer' : 'installing…') : text.split('\n').filter(Boolean).slice(-1)[0] || 'done'}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </Card>
  )
}
