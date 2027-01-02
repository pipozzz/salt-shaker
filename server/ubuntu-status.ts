import type { UbuntuStatus } from '../src/lib/ubuntu'
import type { Fetch, VulnInfo } from './vulns'

/*
 * Ubuntu's own status of a vulnerability without a fix: on its way, deferred, or not coming. OSV.dev
 * doesn't have it. Canonical publishes one VEX file per CVE with its security notices, about every
 * package in every release (CC BY-SA 4.0). The requests name the CVE and nothing else.
 */

export const UBUNTU_VEX_URL = 'https://raw.githubusercontent.com/canonical/ubuntu-security-notices/main/vex/cve'

/** UBUNTU_VEX_URL, or Canonical's address without one; null when it's "off". */
export function parseUbuntuVexUrl(value: string | undefined): string | null {
  const v = (value ?? '').trim().replace(/\/+$/, '')
  if (!v) return UBUNTU_VEX_URL
  if (v.toLowerCase() === 'off') return null
  const url = URL.canParse(v) ? new URL(v) : null
  // fetch refuses a user name or password in an address. The value isn't repeated, as this is logged
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error('UBUNTU_VEX_URL must be an http or https address without a user name or password, or off')
  return v
}

/** The parts of an OpenVEX file we read. */
export interface VexFile {
  statements: {
    status: string
    justification?: string
    action_statement?: string
    impact_statement?: string
    status_notes?: string
    products?: { '@id'?: string }[]
  }[]
}

const PRODUCT = 'pkg:deb/ubuntu/'

/** The release that a product is this source package in, as the file names it. Its version is the release's current one, so it isn't compared. */
function releaseOf(id: string, source: string): string | null {
  const at = id.indexOf('@', PRODUCT.length)
  if (!id.startsWith(PRODUCT) || at < 0) return null
  const name = id.slice(PRODUCT.length, at)
  // names may be encoded: gtk%2B3.0
  if (name !== source && (!name.includes('%') || name.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) !== source)) return null
  const q = new URLSearchParams(id.slice(id.indexOf('?', at) + 1))
  return q.get('arch') === 'source' ? q.get('distro') : null
}

/**
 * Canonical's sentence for each status. A VEX file only says "affected" for most of them, so it's the
 * sentence that tells; when they word it differently, the plain VEX status is shown. What was read is
 * kept until the file changes, so a migration has to empty ubuntu_status when this does.
 */
const WORDING: [string, UbuntuStatus][] = [
  ['decided to not fix it', 'ignored'],
  ['being actively worked on', 'pending'],
  ['is vulnerable to the CVE and needs fixing', 'needed'],
  ['currently deferred', 'deferred'],
]

/**
 * What Ubuntu says about a source package in a release, e.g. linux in resolute, from a CVE's file. Some
 * are only there as part of Ubuntu Pro (esm-apps/noble): what isn't fixed there isn't anywhere, and
 * everything else about them is about updates that a system without it doesn't get.
 */
export function ubuntuStatus(file: VexFile, codename: string, source: string): UbuntuStatus {
  const about = (inRelease: (name: string) => boolean) =>
    file.statements.find((s) =>
      s.products?.some((p) => {
        const name = releaseOf(p['@id'] ?? '', source)
        return !!name && inRelease(name)
      }),
    )
  const own = about((name) => name === codename)
  if (own) return statusOf(own)
  const esm = about((name) => name.startsWith('esm-') && name.endsWith(`/${codename}`))
  const status = esm ? statusOf(esm) : 'unknown'
  return status === 'ignored' || status === 'unknown' ? status : 'pro'
}

function statusOf(s: VexFile['statements'][number]): UbuntuStatus {
  // people's own words follow the sentence, and can have another one's in them
  const worded = (text = '') => WORDING.find(([words]) => text.split('CVE Notes / justification:')[0].includes(words))?.[1]
  switch (s.status) {
    case 'affected':
      return worded(s.action_statement) ?? 'affected'
    case 'under_investigation':
      return worded(s.status_notes) ?? 'needs-triage'
    case 'not_affected':
      // because it isn't in the archive: that says nothing about one that is installed
      return s.justification === 'component_not_present' ? 'unknown' : 'not_affected'
    case 'fixed':
      return 'fixed'
    default:
      return 'unknown'
  }
}

/** The codename that the files know a release by: "24.04.1 LTS (Noble Numbat)" gives noble. */
export const codenameOf = (version: string): string | null => version.match(/[(,]\s*([a-z]+) [a-z]+/i)?.[1].toLowerCase() ?? null

/** The CVE to ask about: a record's only one, or the one in its id when it names several. */
export const cveOf = ({ id, cves }: Pick<VulnInfo, 'id' | 'cves'>): string | null => (cves.length > 1 ? cves.find((c) => id.endsWith(c)) : cves[0]) ?? null

export class UbuntuVexError extends Error {
  constructor(
    message: string,
    /** the server doesn't want more requests now (429); not 403, which some answer for a file that isn't there */
    readonly refused = false,
  ) {
    super(message)
  }
}

/** Reads Canonical's VEX files, one per CVE. */
export class UbuntuVexClient {
  /** what errors call it: everyone who sees the page sees them, and the whole address may not be for them */
  readonly host: string

  constructor(
    private base = UBUNTU_VEX_URL,
    private fetchFn: Fetch = fetch,
  ) {
    this.host = new URL(base).host
  }

  /** The file about a CVE with its ETag, `unchanged` when it's still the one with `etag`, or null when there is none. */
  async file(cve: string, etag: string | null = null): Promise<{ file: VexFile; etag: string | null } | 'unchanged' | null> {
    try {
      return await this.read(cve, etag)
    } catch (e) {
      if (e instanceof UbuntuVexError) throw e
      // "fetch failed" is all that fetch says about a network error; why is in its cause
      const { message, cause } = e as Error & { cause?: Error & { code?: string } }
      const why = cause?.message || cause?.code || message
      // some of its errors quote the address, or the one it was sent on to
      throw new UbuntuVexError(why.includes('://') ? `${this.host} couldn't be read` : why)
    }
  }

  private async read(cve: string, etag: string | null) {
    const res = await this.fetchFn(`${this.base}/${cve.split('-')[1]}/${cve}.json`, { headers: etag ? { 'if-none-match': etag } : {}, signal: AbortSignal.timeout(30_000) })
    if (res.status === 304 && etag) return 'unchanged' as const
    if (res.status === 404) {
      // read, so the connection can be used again
      await res.text()
      return null
    }
    if (!res.ok) throw new UbuntuVexError(`${this.host} answered ${res.status}`, res.status === 429)
    const file = await (res.json() as Promise<VexFile>).catch((e) => {
      if (e instanceof SyntaxError) return null
      throw e
    })
    if (!Array.isArray(file?.statements)) throw new UbuntuVexError(`${this.host} sent something that isn't a VEX file`)
    return { file, etag: res.headers.get('etag') }
  }
}
