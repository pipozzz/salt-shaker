import { ArrowLeft, Cpu, ShieldAlert, Database, HardDrive, History, Network, Package, Pencil, Play, Search, StickyNote, Terminal, Wrench } from 'lucide-react'
import { useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { demoOverview } from '../api/demo-overview'
import { formatArgs } from '../api/salt'
import { history, minionOutcome, parseStoredArgs, type MinionJob } from '../api/server'
import type { Grains } from '../api/types'
import { JsonView } from '../components/JsonView'
import { Badge, Button, Card, CardHeader, Empty, ErrorBox, Input, Spinner, StatusDot, Tabs, type Tone } from '../components/ui'
import { useAsync } from '../lib/hooks'
import { useCan, useSalt, useSession } from '../lib/session'
import { useMinionNotes } from '../lib/notes'
import { KNOWN_ERRORS, repairUrl } from '../lib/known-errors'
import { integrityCheck } from '../lib/integrity'
import { useIntegrityApi } from '../lib/integrityapi'
import { OsIcon } from './Minions'
import { fmtMem, funTone, relTime } from '../lib/format'
import { MinionPackagesList, MinionVulnerabilities } from './Vulnerabilities'

const TABS = ['grains', 'pillar', 'jobs', 'vulns', 'packages'] as const

export function MinionDetailPage() {
  const { id = '' } = useParams()
  const salt = useSalt()
  const navigate = useNavigate()
  const { session } = useSession()
  const location = useLocation()
  // the tab and the filter live in the address, so going back from a job returns to the Jobs tab
  const [params, setParams] = useSearchParams()
  const tab = TABS.find((t) => t === params.get('tab') && (t !== 'jobs' || session?.mode === 'server') && (t !== 'vulns' || session?.mode !== 'live')) ?? 'grains'
  const filter = params.get('q') ?? ''
  const update = (k: 'tab' | 'q', value: string) =>
  {
    // from the address bar, not the last render: typing right after switching tabs must keep the tab
    const next = new URLSearchParams(window.location.search)
    if (value && !(k === 'tab' && value === 'grains')) next.set(k, value)
    else next.delete(k)
    setParams(next, { replace: true, state: location.state })
  }
  // the Minions list with the filters it had when this minion was opened
  const back = (location.state as { back?: string } | null)?.back

  const grains = useAsync(async () => {
    const [g, status] = await Promise.all([salt.grains(id, 'list'), salt.status()])
    return { grains: g[id] as Grains | undefined, up: status.up.includes(id) }
  }, [salt, id])
  const pillar = useAsync(() => (tab === 'pillar' ? salt.pillar(id) : Promise.resolve(undefined)), [salt, id, tab])

  const g = grains.data?.grains
  const filtered = (obj: Record<string, unknown> | undefined) =>
    obj && filter ? Object.fromEntries(Object.entries(obj).filter(([k, v]) => k.includes(filter) || JSON.stringify(v).includes(filter))) : obj

  // what the last patch scan found on it; the server records scans (the demo has its own), live mode doesn't
  const mode = session?.mode
  const can = useCan()
  const updates = useAsync(
    () => (mode === 'server' ? history.minionUpdates() : mode === 'demo' ? demoOverview.updates() : Promise.resolve(null)).then((r) => r?.minions[id] ?? null).catch(() => null),
    [mode, id],
  )
  const pending = updates.data?.packages ?? 0
  // the last package or state run here failed on a known error that a command repairs, such as an interrupted dpkg
  const lastRun = useAsync(
    () => (mode === 'server' ? history.minionJobs(id, { limit: 20 }).then((r) => r.rows.find((j) => j.returnedAt && !j.dryRun && /^(pkg|state)\./.test(j.fun)) ?? null) : Promise.resolve(null)).catch(() => null),
    [mode, id],
  )
  const broken = lastRun.data?.known ? KNOWN_ERRORS[lastRun.data.known] : null
  const repair = broken?.repair && can('local', broken.repair.fun) ? broken.repair : null

  const run = (fun: string, args = '') => navigate(`/run?tgt=${encodeURIComponent(id)}&tgt_type=list&fun=${encodeURIComponent(fun)}&args=${encodeURIComponent(args)}`)

  return (
    <>
      <Link to={back ? `/minions?${back}` : '/minions'} className="mb-4 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 dark:text-zinc-400">
        <ArrowLeft className="size-4" /> Minions
      </Link>

      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <StatusDot up={grains.data?.up} />
          <div>
            <h1 className="font-mono text-xl font-semibold tracking-tight">{id}</h1>
            <p className="text-sm text-zinc-500 dark:text-zinc-400">{g?.fqdn as string | undefined}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon={<Play className="size-4" />} onClick={() => run('test.ping')}>
            Ping
          </Button>
          <Button icon={<Play className="size-4" />} onClick={() => run('state.apply', 'test=True')}>
            Dry-run highstate
          </Button>
          {can('local', 'pkg.upgrade') && (
            <Button
              icon={<Package className="size-4" />}
              onClick={() => run('pkg.upgrade')}
              title={
                updates.data
                  ? `The last scan, ${relTime(new Date(updates.data.checkedAt))}, found ${pending ? `${pending} ${pending === 1 ? 'package' : 'packages'}` : 'nothing'} to upgrade. Opens Run with pkg.upgrade on this minion.`
                  : 'Opens Run with pkg.upgrade on this minion: it upgrades every package that has an upgrade.'
              }
            >
              {pending ? `Upgrade ${pending} ${pending === 1 ? 'package' : 'packages'}` : 'Upgrade packages'}
            </Button>
          )}
          {repair && lastRun.data && (
            <Button
              icon={<Wrench className="size-4" />}
              onClick={() => navigate(repairUrl(repair, [id], `${repair.reason}, after ${lastRun.data!.fun} failed`))}
              title={`${broken!.title} when ${lastRun.data.fun} ran ${relTime(new Date(lastRun.data.startedAt))}. Opens Run with ${repair.fun} ${repair.args} on this minion.`}
            >
              {repair.label}
            </Button>
          )}
          <Button icon={<Database className="size-4" />} onClick={() => navigate(`/query?${new URLSearchParams({ tgt: id, tgt_type: 'list' })}`)} title="Ask this minion a question in SQL with osquery">
            Query
          </Button>
          <Button variant="primary" icon={<Terminal className="size-4" />} onClick={() => run('cmd.run', "'uptime'")}>
            Run command
          </Button>
        </div>
      </div>

      <NoteCard id={id} />
      {mode !== 'live' && <IntegrityNote id={id} />}

      {grains.error && <ErrorBox error={grains.error} onRetry={grains.reload} />}
      {grains.loading && !grains.data && <Spinner />}
      {grains.data && !g && (
        <Card className="mb-6 p-4 text-sm text-zinc-500 dark:text-zinc-400">This minion did not return grains — it is probably offline. Its key is still accepted.</Card>
      )}

      {g && (
        <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Fact icon={<OsIcon os={g.os} />} label="Operating system" value={`${g.os} ${g.osrelease}`} sub={`${g.kernel} ${g.kernelrelease}`} />
          <Fact icon={<Cpu className="size-4 text-zinc-500 dark:text-zinc-400" />} label="Hardware" value={`${g.num_cpus} vCPU · ${fmtMem(g.mem_total)}`} sub={`${g.cpu_model ?? ''}`} />
          <Fact icon={<Network className="size-4 text-zinc-500 dark:text-zinc-400" />} label="Addresses" value={g.ipv4?.filter((ip) => ip !== '127.0.0.1').join(', ') || '—'} sub={`virtual: ${g.virtual ?? '—'}`} />
          <Fact
            icon={<HardDrive className="size-4 text-zinc-500 dark:text-zinc-400" />}
            label="Salt"
            value={g.saltversion ?? '—'}
            sub={
              <span className="flex flex-wrap gap-1">
                {(Array.isArray(g.roles) ? g.roles : []).map((r) => (
                  <Badge key={r}>{r}</Badge>
                ))}
              </span>
            }
          />
        </div>
      )}

      <Card>
        <CardHeader
          title={
            <Tabs
              value={tab}
              onChange={(t) => update('tab', t)}
              items={[
                { value: 'grains', label: 'Grains' },
                { value: 'pillar', label: 'Pillar' },
                // job history is recorded by the server
                ...(session?.mode === 'server' ? [{ value: 'jobs' as const, label: 'Jobs' }] : []),
                // the vulnerability report is built by the server (the demo has a made-up one)
                ...(session && session.mode !== 'live' ? [{ value: 'vulns' as const, label: 'Vulnerabilities' }, { value: 'packages' as const, label: 'Packages' }] : []),
              ]}
            />
          }
          actions={
            (tab === 'grains' || tab === 'pillar') && (
            <div className="relative">
              <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-zinc-500 dark:text-zinc-400" />
              <Input value={filter} onChange={(e) => update('q', e.target.value)} placeholder="Filter keys…" className="w-56 pl-9" />
            </div>
            )
          }
        />
        {tab === 'jobs' && <MinionJobs id={id} />}
        {tab === 'vulns' && <MinionVulnerabilities id={id} />}
        {tab === 'packages' && <MinionPackagesList id={id} />}
        <div className={tab === 'jobs' || tab === 'vulns' || tab === 'packages' ? 'hidden' : 'p-4 pl-8'}>
          {tab === 'grains' && g && <JsonView value={filtered(g)} openDepth={1} />}
          {tab === 'pillar' && (
            <>
              {pillar.error && <ErrorBox error={pillar.error} onRetry={pillar.reload} />}
              {pillar.loading && <Spinner label="Compiling pillar…" />}
              {pillar.data && !pillar.loading && <JsonView value={filtered(pillar.data)} openDepth={3} />}
            </>
          )}
        </div>
      </Card>
    </>
  )
}

const OUTCOME: Record<ReturnType<typeof minionOutcome>, { tone: Tone; label: string }> = {
  ok: { tone: 'green', label: 'ok' },
  changed: { tone: 'blue', label: 'changed' },
  drift: { tone: 'amber', label: 'drift' },
  failed: { tone: 'red', label: 'failed' },
  noreturn: { tone: 'zinc', label: 'no return' },
}

const JOBS_PAGE = 50

/** Recorded jobs that ran on this minion, each with how it ended here. */
function MinionJobs({ id }: { id: string }) {
  const navigate = useNavigate()
  const [older, setOlder] = useState<MinionJob[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const first = useAsync(() => history.minionJobs(id, { limit: JOBS_PAGE }), [id])
  const rows = [...(first.data?.rows ?? []), ...older]
  const more = (first.data?.rows.length ?? 0) === JOBS_PAGE && older.length % JOBS_PAGE === 0

  const loadMore = async () => {
    const last = rows[rows.length - 1]
    if (!last) return
    setLoadingMore(true)
    try {
      const res = await history.minionJobs(id, { before: Date.parse(last.startedAt), limit: JOBS_PAGE })
      setOlder((o) => [...o, ...res.rows])
    } finally {
      setLoadingMore(false)
    }
  }

  if (first.error) return <div className="p-4"><ErrorBox error={first.error} onRetry={first.reload} /></div>
  if (!first.data) return <Spinner />
  if (rows.length === 0)
    return (
      <Empty icon={<History />} title="No jobs recorded for this minion">
        Jobs that target it show up here for {first.data.retentionDays} days.
      </Empty>
    )
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-200 text-left text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              <th className="py-2.5 pr-3 pl-4 font-medium">Function</th>
              <th className="hidden px-3 py-2.5 font-medium md:table-cell">By</th>
              <th className="px-3 py-2.5 font-medium">Result here</th>
              <th className="px-3 py-2.5 pr-4 font-medium">Started</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
            {rows.map((j) => {
              const o = OUTCOME[minionOutcome(j)]
              const at = new Date(j.startedAt)
              return (
                <tr key={j.jid} onClick={() => navigate(`/jobs/${j.jid}`)} className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/30">
                  <td className="py-2.5 pr-3 pl-4">
                    <div className="flex items-center gap-2">
                      <Link to={`/jobs/${j.jid}`} onClick={(e) => e.stopPropagation()} className="rounded-md focus-visible:outline-2 focus-visible:outline-accent-500">
                        <Badge tone={funTone(j.fun)} className="font-mono">
                          {j.fun}
                        </Badge>
                      </Link>
                      {j.dryRun && <Badge tone="amber">dry run</Badge>}
                      <span className="max-w-64 truncate font-mono text-xs text-zinc-500 dark:text-zinc-400">{formatArgs(parseStoredArgs(j.args)).replace(/\s*test=True/, '')}</span>
                    </div>
                  </td>
                  <td className="hidden px-3 py-2.5 md:table-cell">
                    {j.shakerUser ? <span className="font-medium">{j.shakerUser}</span> : <span className="text-zinc-500 dark:text-zinc-400">{j.saltUser ?? '—'} <span className="text-xs">(salt)</span></span>}
                  </td>
                  <td className="px-3 py-2.5">
                    <Badge tone={o.tone}>{o.label}</Badge>
                    {j.known && (
                      <Badge tone="amber" className="ml-1" title={KNOWN_ERRORS[j.known].detail}>
                        {KNOWN_ERRORS[j.known].title}
                      </Badge>
                    )}
                  </td>
                  <td className="px-3 py-2.5 pr-4 whitespace-nowrap text-zinc-600 dark:text-zinc-400" title={at.toLocaleString()}>
                    {relTime(at)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {more && (
        <div className="border-t border-zinc-100 p-3 text-center dark:border-zinc-800">
          <Button size="sm" loading={loadingMore} onClick={loadMore}>
            Load older
          </Button>
        </div>
      )}
    </>
  )
}

function Fact({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub?: React.ReactNode }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">
        {icon}
        {label}
      </div>
      <p className="mt-2 truncate font-medium" title={value}>
        {value}
      </p>
      {sub && <div className="mt-0.5 truncate text-xs text-zinc-500 dark:text-zinc-400">{sub}</div>}
    </Card>
  )
}

/** The team's note on this minion: who owns it, what it's for. Operators and admins edit it. */
function NoteCard({ id }: { id: string }) {
  const { notes, available, canWrite, save } = useMinionNotes()
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!available || !notes) return null
  const note = notes[id]
  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (draft === null) return
    setBusy(true)
    setError(null)
    save(id, draft).then(
      () => {
        setBusy(false)
        setDraft(null)
      },
      (err: unknown) => {
        setBusy(false)
        setError(err instanceof Error ? err.message : String(err))
      },
    )
  }
  if (draft !== null)
    return (
      <Card className="mb-6 p-4">
        <form onSubmit={submit} className="space-y-2">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">Note for the team</span>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              maxLength={2000}
              autoFocus
              placeholder="Who owns it, what it's for, what not to do to it"
              className="w-full rounded-lg border border-zinc-200 bg-white p-2 text-sm focus:border-accent-500 focus:outline-none dark:border-zinc-800 dark:bg-zinc-900"
            />
          </label>
          {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {note && <span className="mr-auto text-xs text-zinc-500 dark:text-zinc-400">Clear it and save to remove the note.</span>}
            <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy}>
              Save note
            </Button>
          </div>
        </form>
      </Card>
    )
  if (!note)
    return canWrite ? (
      <div className="-mt-3 mb-4">
        <Button variant="ghost" size="sm" icon={<StickyNote className="size-3.5" />} onClick={() => setDraft('')}>
          Add a note
        </Button>
      </div>
    ) : null
  return (
    <div className="mb-6 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/60 p-4 shadow-xs dark:border-amber-900/60 dark:bg-amber-950/20">
      <StickyNote className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm whitespace-pre-wrap" aria-label="Note">{note.note}</p>
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400" title={new Date(note.updatedAt).toLocaleString()}>
          {note.updatedBy ?? 'someone'}, {relTime(new Date(note.updatedAt))}
        </p>
      </div>
      {canWrite && (
        <Button variant="ghost" size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setDraft(note.note)}>
          Edit note
        </Button>
      )}
    </div>
  )
}

/** Says when the integrity check found something new here, or Falco raised alerts in the last day. */
function IntegrityNote({ id }: { id: string }) {
  const api = useIntegrityApi()
  const o = useAsync(() => api.overview(id).catch(() => null), [api, id])
  const findings = o.data?.findings ?? []
  const falco = o.data?.falco
  if (!findings.length && !falco?.day) return null
  const high = findings.some((f) => integrityCheck(f.check)?.severity === 'high') || !!falco?.urgent
  const parts = [
    findings.length ? `${findings.length} ${findings.length === 1 ? 'sign' : 'signs'} of a break-in: ${[...new Set(findings.map((f) => integrityCheck(f.check)?.title ?? f.check))].slice(0, 3).join(', ').toLowerCase()}` : null,
    falco?.day ? `${falco.day} Falco ${falco.day === 1 ? 'alert' : 'alerts'} in the last day${falco.urgent ? `, ${falco.urgent} critical or worse` : ''}` : null,
  ].filter(Boolean)
  return (
    <div
      role="note"
      aria-label="Integrity"
      className={
        high
          ? 'mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300'
          : 'mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300'
      }
    >
      <ShieldAlert className="size-4 shrink-0" />
      <p className="min-w-64 flex-1">{parts.join(' · ')}</p>
      <Link to={`/integrity?minion=${encodeURIComponent(id)}${findings.length ? '' : '&tab=falco'}`} className="font-medium underline underline-offset-2">
        Look into it
      </Link>
    </div>
  )
}
