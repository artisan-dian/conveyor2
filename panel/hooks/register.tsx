import { atom, read, update } from 'claude-code'
/* This pane displays runs and never approves, stops or changes one. It can start one (a ticket typed
 * into a free slot goes to conveyor_start) and set up a project (a folder typed into the + box goes to
 * conveyor_init). Its other actions are Conveyor's own update (the Update button), the Review switch, which
 * writes ~/.conveyor2/settings.json (every run re-reads it before each review round), and
 * Open PR / Open MR, which opens a finished run's pull request in the default browser. */
import type { Register } from 'claude-code'

import type { AddProject, AddTask, Expanded, Layout, ProjectView, RunView, SlotView, UpdateView } from '../types'

const PANE = 'conveyor-runs'
const TITLE = 'Conveyor'
const SLOTS_PANE = 'conveyor-slots'
const SLOTS_TITLE = 'Conveyor slots'
const POLL_MS = 3000
const SHOWN_PER_PROJECT = 3
const LOG_KEEP = 20
const TAIL_BYTES = 24 * 1024

const runsAtom = atom({ plugin: 'conveyor-panel', key: 'runs' } as const, [] as RunView[], { shape: 'runs-2' })
const slotsAtom = atom({ plugin: 'conveyor-panel', key: 'slots' } as const, [] as SlotView[], { shape: 'slots-1' })
const expandedAtom = atom({ plugin: 'conveyor-panel', key: 'expanded' } as const, {} as Expanded, { shape: 'expanded-1' })
const checkedAtom = atom({ plugin: 'conveyor-panel', key: 'checkedAt' } as const, 0, { shape: 'checked-1' })
const updateAtom = atom({ plugin: 'conveyor-panel', key: 'update' } as const, null as UpdateView | null, { shape: 'update-1' })
const reviewAtom = atom({ plugin: 'conveyor-panel', key: 'review' } as const, true as boolean, { shape: 'review-1' })
/* The project whose details the pane shows, by name; '' shows the list of projects. */
const detailAtom = atom({ plugin: 'conveyor-panel', key: 'detail' } as const, '' as string, { shape: 'detail-1' })
const noPrOpenAtom = atom({ plugin: 'conveyor-panel', key: 'noPrOpen' } as const, false as boolean, { shape: 'no-pr-open-1' })
const updateBusyAtom = atom({ plugin: 'conveyor-panel', key: 'updateBusy' } as const, '' as '' | 'check' | 'install', { shape: 'update-busy-1' })
const projectsAtom = atom({ plugin: 'conveyor-panel', key: 'projects' } as const, [] as ProjectView[], { shape: 'projects-2' })
const layoutAtom = atom({ plugin: 'conveyor-panel', key: 'layout' } as const, 'list' as Layout, { shape: 'layout-1' })
const addTaskAtom = atom({ plugin: 'conveyor-panel', key: 'addTask' } as const, null as AddTask | null, { shape: 'add-task-1' })
const addProjectAtom = atom({ plugin: 'conveyor-panel', key: 'addProject' } as const, null as AddProject | null, { shape: 'add-project-1' })

/* The installer's lock, as in mcp/autoupdate.js. */
export const UPDATE_LOCK_MS = 10 * 60000

/* Mirror of status() in mcp/autoupdate.js: keep the two in step. */
export const updateStatus = (s: any, now: number): UpdateView['status'] => {
  s = s || {}
  if (s.installing_at && now - s.installing_at < UPDATE_LOCK_MS) return 'installing'
  if (s.updated_at && s.loaded_at && s.updated_at > s.loaded_at) return 'restart'
  if (s.available_sha && s.available_sha !== s.installed_sha) return 'available'
  return 'current'
}

/* update.json as the pane shows it; null when Conveyor never checked. */
export const updateView = (s: any, now: number): UpdateView | null => {
  if (!s || typeof s !== 'object' || !Object.keys(s).length) return null
  const runner = s.runner && typeof s.runner.node === 'string' && typeof s.runner.script === 'string' ? { node: s.runner.node, script: s.runner.script } : null
  return {
    status: updateStatus(s, now),
    installedSha: s.installed_sha || null,
    availableSha: s.available_sha || null,
    checkedAt: Number(s.checked_at) || null,
    lastError: s.last_error || null,
    runner,
  }
}

/* Mirror of reviewEnabled() in engine/lib/settings.js for every project: on unless switched off. */
export const reviewOn = (s: any): boolean => {
  const v = s && s.review
  if (typeof v === 'boolean') return v
  if (v && typeof v === 'object' && typeof v.enabled === 'boolean') return v.enabled
  if (v === 'off') return false
  return true
}

/* The settings CLI beside the updater: <pkg>/mcp/autoupdate.js → <pkg>/engine/lib/settings.js. */
export const settingsScript = (updaterScript: string): string =>
  fwd(updaterScript).replace(/\/mcp\/[^/]+$/, '/engine/lib/settings.js')

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : 'unknown')

/* The run skill's stages, grouped into the steps the pane shows. */
export const STEPS: { label: string; stages: string[] }[] = [
  { label: 'Task', stages: ['PREFLIGHT', 'TASK'] },
  { label: 'Classify', stages: ['CLASSIFY'] },
  { label: 'Slot', stages: ['CLAIM', 'CLAIMED'] },
  { label: 'Plan', stages: ['PLAN', 'PLAN_GATE'] },
  { label: 'Build', stages: ['IMPLEMENT', 'TESTS', 'GOALS'] },
  { label: 'Review', stages: ['REVIEW'] },
  { label: 'Test', stages: ['SUITE'] },
  { label: 'MR', stages: ['OPEN_ITEMS', 'NEEDS_HELP', 'SHIP'] },
]

/* Index of the step a stage belongs to; -1 when unknown. OPEN_ITEMS (NEEDS_HELP in older
   runs) is step 10, right before the MR is opened, so it shows under MR. */
export const stepIndex = (stage: string | null): number =>
  stage ? STEPS.findIndex(s => s.stages.includes(stage)) : -1

export const isActive = (r: RunView) => r.state === 'running' || r.state === 'starting'

/* The launcher touches launcher.alive every 30 s; this much silence means it is gone. */
export const HEARTBEAT_STALE_MS = 3 * 60000
/* A run with no heartbeat file (launched before heartbeats) is certainly over this long after its hard time limit. */
export const NO_HEARTBEAT_GRACE_MIN = 30

/*
 * Why a run recorded as running is not: its launcher died without recording an
 * outcome (killed, app or machine restarted). The pane cannot check a pid and
 * writes nothing, so it goes by the launcher's heartbeat, or, for a run
 * launched before heartbeats, by its hard time limit. conveyor_status records
 * such a run as interrupted on disk. null while the run may still be working.
 */
export const lostReason = (
  run: { state?: string; started_at?: string },
  heartbeatMs: number | null,
  limitMin: number,
  now: number,
): string | null => {
  if (run.state !== 'running' && run.state !== 'starting') return null
  if (heartbeatMs != null && heartbeatMs > 0) {
    return now - heartbeatMs > HEARTBEAT_STALE_MS
      ? `Its launcher stopped ${ageText(new Date(heartbeatMs).toISOString(), now) || 'a while'} ago without recording an outcome.`
      : null
  }
  const started = Date.parse(run.started_at || '')
  if (Number.isFinite(started) && now - started > (limitMin + NO_HEARTBEAT_GRACE_MIN) * 60000) {
    return `Past its ${limitMin}-minute limit with no outcome recorded: its launcher is gone.`
  }
  return null
}

/* run.json as the pane shows it: a run whose launcher is gone reads as interrupted, never active. */
async function seenRun($: any, dir: string, run: any): Promise<any> {
  if (!run || (run.state !== 'running' && run.state !== 'starting')) return run
  const beat = await $.fs.stat(`${dir}/launcher.alive`).then((st: any) => st && st.mtimeMs, () => null)
  const cfg = await readJson($, `${dir}/resolved-config.json`)
  const limit = cfg && cfg.runner && Number(cfg.runner.hard_timeout_minutes) > 0 ? Number(cfg.runner.hard_timeout_minutes) : 120
  const why = lostReason(run, beat, limit, Date.now())
  if (!why) return run
  const journal = (await readJson($, `${dir}/journal.json`)) || {}
  const recorded = run.outcome || journal.outcome
  return {
    ...run,
    state: recorded && recorded.status !== 'interrupted' ? 'finished' : 'interrupted',
    outcome: recorded ? { ...recorded, summary: `${recorded.summary || recorded.status} (${why})` } : { status: 'interrupted', reason: 'launcher_died', summary: why, pr_url: null },
  }
}

export const ageText = (fromIso: string, toMs: number): string => {
  const ms = toMs - Date.parse(fromIso)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const min = Math.floor(ms / 60000)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h} h ${min % 60} min`
  return `${Math.floor(h / 24)} d`
}

/* A finished run's outcome in words. */
const OUTCOME_LABEL: Record<string, string> = {
  pr_opened: 'PR opened',
  needs_help: 'Needs help',
  env_failed: 'Setup failed',
  usage_limit: 'Usage limit',
  plan_approved: 'Plan approved',
}
export const outcomeLabel = (status: string): string =>
  OUTCOME_LABEL[status] || (status.charAt(0).toUpperCase() + status.slice(1)).replace(/_/g, ' ')

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/* A run's day in local time, e.g. 23 Dec; '' when unknown. */
export const dayText = (iso: string | null): string => {
  const d = new Date(iso || '')
  return Number.isFinite(d.getTime()) ? `${d.getDate()} ${MONTHS[d.getMonth()]}` : ''
}

/* The ticket's title from ticket.txt ("KB-1: [BE] Fix the cart" → "Fix the cart"); null when there is none. */
export const ticketTitle = (text: string, key: string): string | null => {
  const line = text.split(/\r?\n/).find(l => l.trim()) || ''
  if (!line.startsWith(`${key}:`)) return null
  const full = line.slice(key.length + 1).trim()
  return full.replace(/^(\[[^\]]*\]\s*)+/, '') || full || null
}

/* What a PR link is called: GitLab says MR !12, GitHub PR #12. */
export const prName = (url: string): { kind: 'MR' | 'PR'; ref: string } => {
  const mr = /\/merge_requests\/(\d+)/.exec(url)
  if (mr) return { kind: 'MR', ref: `MR !${mr[1]}` }
  const pr = /\/pull\/(\d+)/.exec(url)
  return { kind: 'PR', ref: pr ? `PR #${pr[1]}` : 'PR' }
}

/* The command that opens a web page in the default browser; null for anything but an http(s) URL.
 * No shell is involved (`cmd /c start` would act on an & in the URL). */
export const browserCommand = (url: string, platform: string | undefined): string[] | null => {
  if (!/^https?:\/\/[^\s"]+$/i.test(url)) return null
  if (platform === 'windows' || platform === 'wsl') return ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
  return [platform === 'macos' ? 'open' : 'xdg-open', url]
}

async function openInBrowser($: any, url: string) {
  try {
    const cmd = browserCommand(url, (await $.session.info()).platform)
    if (!cmd) throw new Error('not a web link')
    const r = await $.process.run(cmd, { timeoutMs: 15000 })
    if (r.exitCode !== 0) throw new Error((r.stderr || `exit ${r.exitCode}`).trim())
  } catch (err: any) {
    $.ui.toast(`Could not open ${url}: ${String((err && err.message) || err).slice(0, 200)}`)
  }
}

/* Last complete lines of a log chunk read from somewhere inside the file. */
export const tailLines = (chunk: string, isFromStart: boolean, keep: number): string[] => {
  const lines = chunk.split(/\r?\n/)
  if (!isFromStart) lines.shift() // the first line was cut by the range read
  return lines.map(l => l.trimEnd()).filter(l => l !== '').slice(-keep)
}

/* The plan the run recorded at its gate, as readable text. */
export const planText = (plan: unknown): string | null => {
  if (plan == null) return null
  if (typeof plan === 'string') return plan
  if (typeof plan === 'object') {
    const p = plan as Record<string, unknown>
    const parts: string[] = []
    for (const k of ['summary', 'approach', 'goal']) if (typeof p[k] === 'string') parts.push(p[k] as string)
    for (const k of ['steps', 'tasks', 'changes', 'touch_set', 'files']) {
      const v = p[k]
      if (Array.isArray(v) && v.length) {
        parts.push(`${k.replace('_', ' ')}:`)
        for (const item of v) parts.push(`- ${typeof item === 'string' ? item : JSON.stringify(item)}`)
      }
    }
    return parts.length ? parts.join('\n') : JSON.stringify(plan, null, 2)
  }
  return String(plan)
}

const sep = (p: string) => p.replace(/[\\/]+$/, '')

async function readJson($: any, path: string): Promise<any> {
  try { return JSON.parse(await $.fs.read(path)) } catch { return null }
}

async function readTail($: any, path: string): Promise<string[]> {
  try {
    const { size } = await $.fs.stat(path)
    const offset = Math.max(0, size - TAIL_BYTES)
    const chunk = size === 0 ? '' : await $.fs.read(path, { offset, length: size - offset })
    return tailLines(chunk, offset === 0, LOG_KEEP)
  } catch { return [] }
}

async function runsRoot($: any): Promise<string | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return home ? `${sep(home)}/.conveyor2/runs` : null
}

/* What a finished run left behind. It no longer changes, so each is read once, not at every poll. */
const finishedCache = new Map<string, { journal: any; title: string | null }>()
async function readFinished($: any, dir: string, run: any): Promise<{ journal: any; title: string | null }> {
  const id = `${dir}|${run.finished_at}`
  const known = finishedCache.get(id)
  if (known) return known
  const j = (await readJson($, `${dir}/journal.json`)) || {}
  const title = ticketTitle(await $.fs.read(`${dir}/ticket.txt`).catch(() => ''), String(run.key || ''))
  const kept = { journal: { stage: j.stage, workspace: j.workspace, outcome: j.outcome }, title }
  if (run.finished_at) finishedCache.set(id, kept)
  return kept
}

/* Reads every project's runs: the active ones in full, every ticket with a PR and the latest without one briefly. */
async function scan($: any): Promise<RunView[]> {
  const root = await runsRoot($)
  if (!root || !(await $.fs.exists(root).catch(() => false))) return []
  const found: { dir: string; run: any }[] = []
  for (const project of await $.fs.list(root).catch(() => [])) {
    if (project.kind !== 'dir') continue
    const pdir = `${root}/${project.name}`
    for (const entry of await $.fs.list(pdir).catch(() => [])) {
      if (entry.kind !== 'dir') continue
      const run = await seenRun($, `${pdir}/${entry.name}`, await readJson($, `${pdir}/${entry.name}/run.json`))
      if (run && run.id) found.push({ dir: `${pdir}/${entry.name}`, run })
    }
  }
  found.sort((a, b) => String(b.run.started_at).localeCompare(String(a.run.started_at)))
  // An approved plan continues as a new run naming the old one in resume_of.
  const resumed = new Set(found.map(f => f.run.resume_of).filter(Boolean))

  const out: RunView[] = []
  // A ticket's newest finished run; its older ones only add to `tries`.
  const newest = new Map<string, RunView>()
  const stopCache = new Map<string, boolean>()
  for (const { dir, run } of found) {
    const active = run.state === 'running' || run.state === 'starting'
    const project = projectName(run.repo)
    const ticket = `${project}|${run.key || run.id}`
    const later = newest.get(ticket)
    // A plan still waiting for approval keeps its own card.
    if (!active && later && run.outcome && (run.outcome.status !== 'waiting_plan_approval' || resumed.has(run.id))) {
      later.tries++
      if (!later.prUrl && run.outcome.pr_url) {
        later.prUrl = run.outcome.pr_url
        later.prAt = run.finished_at || run.started_at || null
        later.openItems = run.outcome.open_items || null
      }
      continue
    }
    const needsApproval = run.outcome && run.outcome.status === 'waiting_plan_approval' && !resumed.has(run.id)
    const { journal, title } = active || needsApproval
      ? { journal: (await readJson($, `${dir}/journal.json`)) || {}, title: null }
      : await readFinished($, dir, run)
    let outcome = run.outcome || journal.outcome || null
    if (outcome && outcome.status === 'waiting_plan_approval' && resumed.has(run.id)) {
      outcome = { ...outcome, status: 'plan_approved', summary: 'Plan approved; continued as a new run.' }
    }
    const waiting = outcome && outcome.status === 'waiting_plan_approval'
    const repo = String(run.repo || '')
    if (!stopCache.has(repo)) stopCache.set(repo, repo ? await $.fs.exists(`${sep(repo)}/.conveyor/STOP`).catch(() => false) : false)
    const view: RunView = {
      id: run.id,
      key: run.key || run.id,
      text: run.text || null,
      branch: run.branch || '',
      repo,
      state: run.state || 'unknown',
      stage: journal.stage || null,
      startedAt: run.started_at || '',
      finishedAt: run.finished_at || null,
      outcome: outcome ? outcome.status || null : null,
      summary: outcome ? outcome.summary || null : null,
      prUrl: outcome ? outcome.pr_url || null : null,
      prAt: outcome && outcome.pr_url ? run.finished_at || run.started_at || null : null,
      openItems: outcome && outcome.open_items ? String(outcome.open_items) : null,
      title,
      tries: 1,
      slot: run.slot || (journal.workspace && journal.workspace.slot) || null,
      log: active || waiting ? await readTail($, `${dir}/claude.log`) : [],
      plan: waiting ? planText(journal.plan) : null,
      isStopped: stopCache.get(repo) || false,
    }
    out.push(view)
    if (!active && !waiting && !later) newest.set(ticket, view)
  }
  // Only now is it known which tickets have a PR (an older try may have opened it). Those all stay;
  // the rest are cut per project. A plan waiting for approval needs an answer, so it is never cut.
  const noPrShown = new Map<string, number>()
  return out.filter(r => {
    if (isActive(r) || r.outcome === 'waiting_plan_approval' || r.prUrl) return true
    const project = projectName(r.repo)
    const shown = noPrShown.get(project) || 0
    noPrShown.set(project, shown + 1)
    return shown < SHOWN_PER_PROJECT
  })
}


const fwd = (p: string) => String(p || '').replace(/\\/g, '/')

/* A project is its repo folder's name, so checkouts of one repo in two places count as one. */
const projectName = (repo: string) => sep(fwd(repo)).split('/').pop() || 'Unknown project'

/* A slot's state from its holding run: working, waiting for plan approval, or over (never released). */
export const slotStatus = (
  entry: { status?: string } | undefined,
  run: { state?: string; outcome?: { status?: string } | null } | null,
): { status: SlotView['status']; note: string | null } => {
  if (!entry || entry.status !== 'claimed') return { status: 'free', note: null }
  if (!run) return { status: 'stale', note: 'Claimed, but its run record is missing. Release it to reuse the slot.' }
  if (run.state === 'running' || run.state === 'starting') return { status: 'busy', note: null }
  const outcome = run.outcome && run.outcome.status
  if (outcome === 'waiting_plan_approval') return { status: 'held', note: 'Waiting for plan approval; the slot stays held.' }
  return { status: 'stale', note: `Its run ${run.state === 'interrupted' ? 'was interrupted' : 'ended'}${outcome ? ` (${outcome})` : ''} but the slot was not released.` }
}

/* Every project's slot pool, live from disk: claimed slots joined to their run, plus capacity not created yet. */
async function scanSlots($: any): Promise<SlotView[]> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return []
  const slotsRoot = `${sep(fwd(home))}/.conveyor2/slots`
  const runsRoot = `${sep(fwd(home))}/.conveyor2/runs`
  if (!(await $.fs.exists(slotsRoot).catch(() => false))) return []
  const out: SlotView[] = []
  for (const proj of await $.fs.list(slotsRoot).catch(() => [])) {
    if (proj.kind !== 'dir') continue
    const state = await readJson($, `${slotsRoot}/${proj.name}/state.json`)
    const slots: Record<string, any> = (state && state.slots) || {}

    // Project name and pool size come from the project's latest run; with no run yet, fall back to the folder.
    let name = String(proj.name).replace(/-[0-9a-f]{6}$/, '')
    let count = Object.keys(slots).length
    const runDirs = (await $.fs.list(`${runsRoot}/${proj.name}`).catch(() => []))
      .filter((d: any) => d.kind === 'dir').map((d: any) => d.name).sort().reverse()
    // Newest run folder that has a config (runs/ also holds non-run folders such as tickets/).
    for (const d of runDirs) {
      const dir = `${runsRoot}/${proj.name}/${d}`
      const cfg = await readJson($, `${dir}/resolved-config.json`)
      if (!cfg) continue
      const c = cfg.workspace && cfg.workspace.slots && cfg.workspace.slots.count
      if (Number.isFinite(c)) count = Math.max(count, c)
      const run = await readJson($, `${dir}/run.json`)
      if (run && run.repo) name = fwd(run.repo).replace(/\/+$/, '').split('/').pop() || name
      break
    }

    const names = Object.keys(slots).sort()
    for (const slot of names) {
      const e = slots[slot] || {}
      const runDir = e.run_dir ? fwd(e.run_dir) : null
      const run = runDir ? await seenRun($, runDir, await readJson($, `${runDir}/run.json`)) : null
      const journal = runDir ? await readJson($, `${runDir}/journal.json`) : null
      const { status, note } = slotStatus(e, run)
      out.push({
        project: name, slot, status,
        task: status === 'free' ? null : e.task || null,
        branch: status === 'free' ? null : e.branch || null,
        claimedAt: status === 'free' ? null : e.claimed_at || null,
        stage: status === 'busy' && journal ? journal.stage || null : null,
        note: note || (status === 'free' && e.last_error ? 'Last claim failed; setup will run again.' : null),
        lastError: status === 'free' ? e.last_error || null : null,
      })
    }
    for (let i = names.length; i < count; i++) {
      out.push({ project: name, slot: `slot ${i + 1}`, status: 'unused', task: null, branch: null, claimedAt: null, stage: null, note: 'Not created yet; made on first claim.', lastError: null })
    }
  }
  return out
}

/* Claude Code's list of opened folders is large and changes often: parsed again only when it has. */
let opened: { mtimeMs: number; dirs: string[] } = { mtimeMs: -1, dirs: [] }
async function openedFolders($: any, file: string): Promise<string[]> {
  const stat = await $.fs.stat(file).catch(() => null)
  if (!stat) return []
  if (stat.mtimeMs !== opened.mtimeMs) {
    const json = await readJson($, file)
    if (json) opened = { mtimeMs: stat.mtimeMs, dirs: Object.keys(json.projects || {}) }
  }
  return opened.dirs
}

/* Every project with a .conveyor/config.yml: those conveyor_init recorded, the folders Claude Code
 * has opened and the repos of past runs. Slots and worktrees are copies, not projects. */
async function scanProjects($: any, runs: RunView[]): Promise<ProjectView[]> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return []
  const base = sep(fwd(home))
  const recorded = await readJson($, `${base}/.conveyor2/projects.json`)
  const dirs = [...(Array.isArray(recorded) ? recorded : []), ...(await openedFolders($, `${base}/.claude.json`)), ...runs.map(r => r.repo)]
  // One entry per folder however it is spelled (c:\x and C:/x).
  const byKey = new Map<string, string>()
  for (const d of dirs) {
    const path = sep(fwd(d))
    if (path && !/\/\.conveyor2\/slots\/|\/\.claude\/worktrees\//i.test(path)) byKey.set(path.toLowerCase(), byKey.get(path.toLowerCase()) ?? path)
  }
  const out: ProjectView[] = []
  for (const path of byKey.values()) {
    const yml: string | null = await $.fs.read(`${path}/.conveyor/config.yml`).catch(() => null)
    if (yml === null) continue
    const scm = (key: string) => new RegExp(`^scm:[\\s\\S]*?^ +${key}: *"?([^"#\\r\\n]+?)"? *(?:#.*)?$`, 'm').exec(yml)?.[1] || null
    const count = /^[ \t]+slots:[ \t]*\r?\n(?:[ \t]*#.*\r?\n)*[ \t]+count:[ \t]*(\d+)/m.exec(yml)
    out.push({ name: projectName(path), path, provider: scm('provider'), base: scm('base'), slotCount: count ? Number(count[1]) : 3 })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

async function setLayout($: any, layout: Layout) {
  await update($, layoutAtom, () => layout)
  // Remembered for the next session; the pane works without it.
  await $.store.set('layout', layout).catch(() => {})
}

/* Start a run for what was typed into a free slot. Conveyor picks the slot itself. */
async function startTask($: any, repo: string, typed: string) {
  const task = typed.trim()
  const now = await read($, addTaskAtom)
  if (!task || !now || now.isBusy) return
  await update($, addTaskAtom, () => ({ ...now, isBusy: true, message: '', isError: false }))
  let message = ''
  let isError = true
  try {
    const r = await $.mcp.call('conveyor', 'conveyor_start', { task, repo })
    message = (r.content || []).map((part: any) => part.text || '').join('\n').trim()
    isError = !!r.isError
  } catch (err: any) {
    message = String((err && err.message) || err)
  }
  await update($, addTaskAtom, v => v && { ...v, isBusy: false, message: message.slice(0, 600), isError })
  if (!isError) await refresh($)
}

/* Set up a project by its folder, without opening a chat in it. */
async function setUpProject($: any, typed: string) {
  // "Copy as path" in Windows Explorer wraps the path in quotes.
  const repo = typed.trim().replace(/^"(.*)"$/, '$1')
  const now = await read($, addProjectAtom)
  if (!repo || !now || now.isBusy) return
  // A relative path would be read against whatever folder the server runs in.
  if (!/^([A-Za-z]:[\\/]|\/|~)/.test(repo)) {
    await update($, addProjectAtom, () => ({ isBusy: false, message: 'Type the full path of the project folder.', isError: true }))
    return
  }
  await update($, addProjectAtom, () => ({ isBusy: true, message: '', isError: false }))
  let message = ''
  let isError = true
  try {
    const r = await $.mcp.call('conveyor', 'conveyor_init', { repo })
    message = (r.content || []).map((part: any) => part.text || '').join('\n').trim()
    isError = !!r.isError
  } catch (err: any) {
    message = String((err && err.message) || err)
  }
  await update($, addProjectAtom, v => v && { isBusy: false, message: message.slice(0, 1200), isError })
  if (!isError) await refresh($)
}

async function scanUpdate($: any): Promise<UpdateView | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return null
  return updateView(await readJson($, `${sep(fwd(home))}/.conveyor2/update.json`), Date.now())
}

/* Runs `node autoupdate.js <cmd>` as the running server recorded it; its last stdout line is JSON. */
async function runUpdater($: any, cmd: 'check' | 'install'): Promise<any> {
  const u = await read($, updateAtom)
  if (!u || !u.runner) return { started: false, reason: 'Restart Claude once so Conveyor can record its updater, then try again.' }
  await update($, updateBusyAtom, () => cmd)
  try {
    const r = await $.process.run([u.runner.node, u.runner.script, cmd], { timeoutMs: 60000 })
    const last = String(r.stdout || '').trim().split(/\r?\n/).pop() || ''
    try { return JSON.parse(last) } catch { return { started: false, reason: (r.stderr || last || `exit ${r.exitCode}`).trim().slice(0, 200) } }
  } catch (err: any) {
    return { started: false, reason: String((err && err.message) || err).slice(0, 200) }
  } finally {
    await update($, updateBusyAtom, () => '' as const)
    await refresh($)
  }
}

async function scanReview($: any): Promise<boolean> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return reviewOn(home ? await readJson($, `${sep(fwd(home))}/.conveyor2/settings.json`) : null)
}

/* Switch review for every project; runs in flight pick it up at their next review round. */
async function setReview($: any, on: boolean) {
  const u = await read($, updateAtom)
  if (!u || !u.runner) { $.ui.toast('Restart Claude once so the panel can change Conveyor settings, then try again.'); return }
  try {
    const r = await $.process.run([u.runner.node, settingsScript(u.runner.script), 'set', 'review', on ? 'on' : 'off'], { timeoutMs: 30000 })
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.exitCode}`).trim())
    await update($, reviewAtom, () => on)
    $.ui.toast(on ? 'Review on: runs review from their next round.' : 'Review off: runs skip review from their next round; PRs open as drafts.')
  } catch (err: any) {
    $.ui.toast(`Review switch not saved: ${String((err && err.message) || err).slice(0, 200)}`)
  }
}

async function checkForUpdate($: any) {
  const r = await runUpdater($, 'check')
  if (r && r.status) $.ui.toast(r.status === 'available' ? `Conveyor update available: ${short(r.available_sha)}` : r.status === 'current' ? 'Conveyor is up to date.' : `Conveyor: ${r.status}`)
  else if (r && r.reason) $.ui.toast(`Conveyor update check failed: ${r.reason}`)
}

async function installUpdate($: any) {
  const r = await runUpdater($, 'install')
  $.ui.toast(r && r.started ? `Installing Conveyor ${short(r.sha)}…` : `Conveyor update not started: ${(r && r.reason) || 'unknown reason'}`)
}

/* Only write when something changed, so the pane redraws on news alone. */
async function refresh($: any) {
  try {
    const upd = await scanUpdate($).catch(() => undefined)
    if (upd !== undefined) {
      const prev = await read($, updateAtom)
      if (JSON.stringify(prev) !== JSON.stringify(upd)) {
        await update($, updateAtom, () => upd)
        if (upd && upd.status === 'restart' && prev && prev.status !== 'restart') $.ui.toast('Conveyor updated. Restart Claude to load the new version.')
      }
    }
    const rev = await scanReview($).catch(() => null)
    if (rev !== null && rev !== (await read($, reviewAtom))) await update($, reviewAtom, () => rev)
    const next = await scan($).catch(() => null)
    if (next) {
      const prev = await read($, runsAtom)
      if (JSON.stringify(prev) !== JSON.stringify(next)) await update($, runsAtom, () => next)
    }
    const projects = await scanProjects($, next || []).catch(() => null)
    if (projects) {
      const prev = await read($, projectsAtom)
      if (JSON.stringify(prev) !== JSON.stringify(projects)) await update($, projectsAtom, () => projects)
    }
    const slots = await scanSlots($).catch(() => null)
    if (slots) {
      const prev = await read($, slotsAtom)
      if (JSON.stringify(prev) !== JSON.stringify(slots)) await update($, slotsAtom, () => slots)
    }
    await update($, checkedAtom, () => Date.now())
  } catch {
    // a poll that fails (e.g. while the session unloads) just waits for the next tick
  }
}

let ticking = false

const SLOT_LABEL = { free: 'Free', busy: 'Busy', held: 'Held', stale: 'Stuck', unused: 'Not created' } as const
const SLOT_COLOR = { free: 'success', busy: 'suggestion', held: 'warning', stale: 'error', unused: undefined } as const

/* Each project with every slot: its state, task, stage, branch and why it is stuck. */
function slotList({ Box, Text }: any, slots: SlotView[], now: number) {
  const projects = [...new Set(slots.map(s => s.project))]
  return projects.map(p => {
    const mine = slots.filter(s => s.project === p)
    const usable = mine.filter(s => s.status !== 'unused')
    const free = mine.filter(s => s.status === 'free' || s.status === 'unused').length
    return (
      <Box key={`slots-${p}`} flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>{p}</Text>
          <Text dimColor size="caption">{free} of {mine.length} free</Text>
        </Box>
        {mine.map(s => (
          <Box key={`slot-${p}-${s.slot}`} flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between">
              <Text size="caption">{s.slot}{s.task ? ` · ${s.task}` : ''}{s.stage ? ` · ${s.stage}` : ''}</Text>
              <Text size="caption" color={SLOT_COLOR[s.status]} dimColor={s.status === 'unused'}>{SLOT_LABEL[s.status]}</Text>
            </Box>
            {(s.branch || s.claimedAt) && (
              <Text dimColor size="caption" wrap="truncate-end">
                {[s.branch, s.claimedAt ? ageText(s.claimedAt, now) : ''].filter(Boolean).join(' · ')}
              </Text>
            )}
            {s.note && <Text dimColor={s.status !== 'stale'} color={s.status === 'stale' ? 'error' : undefined} size="caption" wrap="wrap">{s.note}</Text>}
          </Box>
        ))}
        {usable.length === 0 && <Text dimColor size="caption">No slots created yet.</Text>}
      </Box>
    )
  })
}

/* Opens the pane; says why when it can't instead of failing silently. */
async function openPane($: any, when: string, id: string = PANE, title: string = TITLE): Promise<string | null> {
  try {
    const opened = await $.ui.open({ id, title })
    if (opened.isPlaced) return null
    $.ui.log(`Conveyor pane not shown (${when}): ${opened.reason}`)
    return String(opened.reason)
  } catch (err: any) {
    const reason = String((err && err.message) || err)
    $.ui.log(`Conveyor pane not shown (${when}): ${reason}`)
    return reason
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'conveyor', description: 'Show the Conveyor runs pane' })
    await $.command.register({ name: 'conveyor-slots', description: 'Show every project\'s Conveyor slots' })
    // The desktop app attaches after session.start, so this open can fail with no-surface;
    // session.attach below opens it again once the app is there.
    void openPane($, 'session start')
    const layout = await $.store.get('layout').catch(() => null)
    if (layout === 'list' || layout === 'grid') await update($, layoutAtom, () => layout)
    if (!ticking) {
      ticking = true
      void refresh($)
      $.clock.every(POLL_MS, () => refresh($))
    }
    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if (e.surface !== 'mobile') await openPane($, `${e.surface} attached`)
    return attached
  })

  on('command.run', { command: 'conveyor' }, async $ => {
    await refresh($)
    const notShown = await openPane($, '/conveyor')
    return { text: notShown ? `Conveyor pane could not be shown: ${notShown}` : 'Conveyor pane opened.' }
  })

  on('command.run', { command: 'conveyor-slots' }, async $ => {
    await refresh($)
    const notShown = await openPane($, '/conveyor-slots', SLOTS_PANE, SLOTS_TITLE)
    return { text: notShown ? `Conveyor slots pane could not be shown: ${notShown}` : 'Conveyor slots pane opened.' }
  })

  /* Every project's slots in one place: a pane of its own, opened by /conveyor-slots. */
  on('ui.render', { component: 'Pane', requestId: SLOTS_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const slots = await read($, slotsAtom)
    const checkedAt = await read($, checkedAtom)
    const now = checkedAt || Date.now()
    const free = slots.filter(s => s.status === 'free' || s.status === 'unused').length
    const projects = [...new Set(slots.map(s => s.project))]
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor size="caption">
            {projects.length} project{projects.length === 1 ? '' : 's'} · {free} of {slots.length} slots free
            {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
          </Text>
          <Button key="refresh-slots" label="Refresh" onPress={() => refresh($)} />
        </Box>
        {projects.length === 0 && <Text dimColor>No project has a slot yet. A project's slots appear after its first run.</Text>}
        {slotList({ Box, Text }, slots, now)}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Link } = $.ui.resolve(e)
    const runs = await read($, runsAtom)
    const slots = await read($, slotsAtom)
    const expanded = await read($, expandedAtom)
    const checkedAt = await read($, checkedAtom)
    const now = checkedAt || Date.now()
    const active = runs.filter(isActive)
    const waiting = runs.filter(r => !isActive(r) && r.outcome === 'waiting_plan_approval')
    const recent = runs.filter(r => !isActive(r) && r.outcome !== 'waiting_plan_approval')

    const toggle = (id: string, what: 'log' | 'plan') => async () => {
      await update($, expandedAtom, x => {
        const copy = { ...x }
        if (copy[id] === what) delete copy[id]
        else copy[id] = what
        return copy
      })
    }
    const stopFile = (r: RunView) => `${sep(r.repo)}/.conveyor/STOP`

    const steps = (r: RunView) => {
      const at = stepIndex(r.stage)
      return (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {STEPS.map((s, i) => (
            <Text
              color={i < at ? 'success' : i === at ? 'suggestion' : undefined}
              dimColor={at >= 0 && i > at}
              size="caption"
            >
              {i < at ? '✓' : i === at ? '▸' : '·'} {s.label}
            </Text>
          ))}
          {at < 0 && r.stage && <Text color="warning" size="caption">{r.stage}</Text>}
        </Box>
      )
    }

    const logBlock = (r: RunView, lines: number) => (
      <Box flexDirection="column" paddingX={1} borderStyle="round" borderDimColor>
        {r.log.length === 0 && <Text dimColor size="caption">No log lines yet.</Text>}
        {r.log.slice(-lines).map(l => (
          <Text mono size="caption" wrap="truncate-end" dimColor>{l}</Text>
        ))}
      </Box>
    )

    const card = (r: RunView) => {
      const isWaiting = r.outcome === 'waiting_plan_approval'
      const open = expanded[r.id]
      return (
        <Box key={r.id} flexDirection="column" gap={1} paddingY={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold>{r.key}{r.text ? ` · ${r.text.slice(0, 40)}` : ''}</Text>
            <Text color={isWaiting ? 'warning' : 'suggestion'} size="caption">
              {isWaiting ? 'Plan ready' : r.state === 'starting' ? 'Starting' : 'Running'}
            </Text>
          </Box>
          <Text dimColor size="caption">
            {[r.branch, r.slot, ageText(r.startedAt, now)].filter(Boolean).join(' · ')}
          </Text>
          {steps(r)}
          {r.isStopped && (
            <Text color="warning" size="caption" wrap="wrap">
              STOP file present: runs here stop before their next stage. Delete {stopFile(r)} to allow runs again.
            </Text>
          )}
          {isWaiting && (
            <Text color="warning" size="caption" wrap="wrap">
              Waiting for plan approval. Approve it from a chat with conveyor_approve_plan.
            </Text>
          )}
          {isWaiting && open === 'plan' && (
            <Box flexDirection="column" paddingX={1} borderStyle="round" borderDimColor>
              {(r.plan || 'No plan was recorded in the journal; it is on the Jira ticket.').split('\n').slice(0, 40).map(l => (
                <Text size="caption" wrap="wrap">{l}</Text>
              ))}
            </Box>
          )}
          {!isWaiting && logBlock(r, open === 'log' ? LOG_KEEP : 3)}
          {isWaiting && open === 'log' && logBlock(r, LOG_KEEP)}
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {isWaiting && (
              <Button key={`plan-${r.id}`} label={open === 'plan' ? 'Hide plan' : 'Read plan'} onPress={toggle(r.id, 'plan')} />
            )}
            <Button key={`log-${r.id}`} label={open === 'log' ? 'Less log' : 'More log'} onPress={toggle(r.id, 'log')} />
          </Box>
        </Box>
      )
    }


    const recentRow = (r: RunView) => {
      const status = r.outcome || r.state
      const age = ageText(r.finishedAt || r.startedAt, now)
      const isBad = r.state === 'interrupted' || /failed|help|rejected|blocked/.test(status)
      return (
        <Box key={`recent-${r.id}`} flexDirection="column" paddingX={1} borderStyle="round" borderColor="inactive">
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text bold wrap="truncate-end">{r.key}{r.text ? ` · ${r.text.slice(0, 40)}` : ''}</Text>
            <Text size="caption" color={isBad ? 'error' : undefined}>{outcomeLabel(status)}</Text>
          </Box>
          <Text dimColor size="caption" wrap="truncate-end">
            {[age && `${age} ago`, r.tries > 1 && `${r.tries} tries`].filter(Boolean).join(' · ')}
          </Text>
          {r.summary && <Text dimColor size="caption" wrap="truncate-end">{r.summary}</Text>}
        </Box>
      )
    }

    /* A ticket with a PR. A newer try that ended badly shows its outcome instead of the PR's. */
    const prRow = (r: RunView) => {
      const pr = prName(r.prUrl!)
      const isOpened = r.outcome === 'pr_opened'
      const what = r.title || r.text || r.summary
      return (
        <Box key={`pr-${r.id}`} flexDirection="column" paddingX={1} borderStyle="round" borderColor="inactive">
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text bold wrap="truncate-end">{r.key}</Text>
            <Text size="caption" color={!isOpened ? 'error' : r.openItems ? 'warning' : 'success'}>
              {!isOpened ? outcomeLabel(r.outcome || r.state) : r.openItems ? 'Open items' : `${pr.kind} opened`}
            </Text>
          </Box>
          {what && <Text size="caption" wrap="truncate-end">{what}</Text>}
          {r.openItems && <Text dimColor size="caption" wrap="truncate-end">Open: {r.openItems}</Text>}
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text dimColor size="caption">
              <Link href={r.prUrl!}>{pr.ref}</Link>{[dayText(r.prAt), r.tries > 1 && `${r.tries} tries`].filter(Boolean).map(t => ` · ${t}`).join('')}
            </Text>
            <Button key={`open-pr-${r.id}`} label={`Open ${pr.kind}`} onPress={() => openInBrowser($, r.prUrl!)} />
          </Box>
        </Box>
      )
    }

    const noPrOpen = await read($, noPrOpenAtom)

    const reviewIsOn = await read($, reviewAtom)
    const upd = await read($, updateAtom)
    const busy = await read($, updateBusyAtom)
    const updateBlock = upd && (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text
            size="caption"
            color={upd.status === 'available' ? 'suggestion' : upd.status === 'restart' ? 'warning' : undefined}
            dimColor={upd.status === 'current'}
          >
            {upd.status === 'installing' ? `Installing Conveyor ${short(upd.availableSha)}…`
              : upd.status === 'restart' ? `Conveyor ${short(upd.installedSha)} installed`
              : upd.status === 'available' ? `Conveyor update available: ${short(upd.availableSha)}`
              : `Conveyor ${short(upd.installedSha)} · up to date`}
            {upd.checkedAt && upd.status !== 'restart' ? ` · checked ${new Date(upd.checkedAt).toTimeString().slice(0, 5)}` : ''}
          </Text>
          <Box flexDirection="row" gap={1}>
            {upd.status === 'available' && (
              <Button key="update-install" label={busy === 'install' ? 'Starting…' : 'Update'} onPress={() => { if (!busy) return installUpdate($) }} />
            )}
            {(upd.status === 'current' || upd.status === 'available') && (
              <Button key="update-check" label={busy === 'check' ? 'Refreshing…' : 'Refresh'} onPress={() => { if (!busy) return checkForUpdate($) }} />
            )}
          </Box>
        </Box>
        {upd.status === 'restart' && (
          <Text color="warning" size="caption" wrap="wrap">
            Restart to load it: quit and reopen Claude Desktop. In Claude Code, start a new session (or reconnect the conveyor server in /mcp).
          </Text>
        )}
        {upd.status === 'available' && !upd.runner && (
          <Text dimColor size="caption" wrap="wrap">Restart Claude once so the panel can install updates.</Text>
        )}
        {upd.lastError && upd.status !== 'installing' && (
          <Text color="error" size="caption" wrap="wrap">{upd.lastError}</Text>
        )}
      </Box>
    )

    const known = await read($, projectsAtom)
    const layout = await read($, layoutAtom)
    const isGrid = layout === 'grid'
    // A project with runs or slots but no config found (moved, deleted) keeps its card, so its PRs stay reachable.
    const byName = new Map<string, ProjectView>()
    for (const p of known) if (!byName.has(p.name)) byName.set(p.name, p)
    for (const [name, path] of [...runs.map(r => [projectName(r.repo), r.repo] as const), ...slots.map(s => [s.project, ''] as const)]) {
      if (!byName.has(name)) byName.set(name, { name, path, provider: null, base: null, slotCount: 0 })
    }
    const cards = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))

    /* The project's slots, with the configured ones it has not created yet. */
    const slotsOf = (p: ProjectView): SlotView[] => {
      const mine = slots.filter(s => s.project === p.name)
      const missing = Array.from({ length: Math.max(0, p.slotCount - mine.length) }, (_, i): SlotView => ({
        project: p.name, slot: `slot ${mine.length + i + 1}`, status: 'unused', task: null, branch: null, claimedAt: null, stage: null, note: null, lastError: null,
      }))
      return [...mine, ...missing]
    }
    const slotBox = (p: ProjectView, s: SlotView, isFull = false, width: string | undefined = '32%', corner: any = null) => (
      <Box key={`box-${p.name}-${s.slot}`} flexDirection="column" paddingX={2} paddingY={2} borderStyle="round" borderColor="inactive" width={width}>
        <Text size="caption" bold>{s.slot.replace(/^slot[- ]/, 'Slot ')}</Text>
        <Text size="caption" color={SLOT_COLOR[s.status]} dimColor={s.status === 'unused'}>{SLOT_LABEL[s.status]}</Text>
        {s.task && <Text size="caption" wrap="truncate-end">{s.task}</Text>}
        {(s.stage || s.claimedAt) && (
          <Text dimColor size="caption" wrap="truncate-end">{[s.stage, s.claimedAt ? ageText(s.claimedAt, now) : ''].filter(Boolean).join(' · ')}</Text>
        )}
        {isFull && s.branch && <Text dimColor size="caption" wrap="truncate-middle">{s.branch}</Text>}
        {isFull && s.status !== 'unused' && s.note && (
          <Text dimColor={s.status !== 'stale'} color={s.status === 'stale' ? 'error' : undefined} size="caption" wrap="wrap">{s.note}</Text>
        )}
        {corner}
      </Box>
    )
    const heading = (p: ProjectView) => {
      const running = active.filter(r => projectName(r.repo) === p.name).length
      const held = waiting.filter(r => projectName(r.repo) === p.name).length
      const prs = recent.filter(r => r.prUrl && projectName(r.repo) === p.name).length
      const facts = [p.provider, p.base, running && `${running} running`, held && `${held} waiting`, prs && `${prs} PR${prs === 1 ? '' : 's'}`]
        .filter(Boolean).join(' · ')
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1}>
            <Text bold>{p.name}</Text>
            {p.path && <Text dimColor size="caption" wrap="truncate-middle">({p.path})</Text>}
          </Box>
          {facts && <Text size="caption" wrap="truncate-end">{facts}</Text>}
        </Box>
      )
    }
    /* The whole card is one Button: a press anywhere on it opens the project. An older Claude Code
     * refuses a Box inside a Button (as the element is built), so there the card keeps a Details button. */
    const projectItem = (p: ProjectView) => {
      const open = () => update($, detailAtom, () => p.name)
      const body = (corner: any) => (
        <Box flexDirection="column" gap={2} paddingX={2} paddingY={2} borderStyle="round" borderColor="inactive">
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            {heading(p)}
            {corner}
          </Box>
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {slotsOf(p).map(s => slotBox(p, s))}
          </Box>
        </Box>
      )
      let inside
      try {
        inside = <Button key={`open-project-${p.name}`} label={p.name} plain onPress={open}>{body(<Text dimColor>›</Text>)}</Button>
      } catch {
        inside = body(<Button key={`open-project-${p.name}`} label="Details ›" onPress={open} />)
      }
      return (
        <Box key={`project-item-${p.name}`} flexDirection="column" width={isGrid ? '48%' : undefined}>
          {inside}
        </Box>
      )
    }
    /* A free slot on a project's page takes a task: press it, type, Enter. */
    const adding = await read($, addTaskAtom)
    const openSlot = (p: ProjectView, s: SlotView) => {
      if (!p.path || (s.status !== 'free' && s.status !== 'unused')) return slotBox(p, s, true)
      const open = () => update($, addTaskAtom, () => ({ project: p.name, slot: s.slot, isBusy: false, message: '', isError: false }))
      const key = `add-task-${s.slot}`
      let inside
      try {
        inside = <Button key={key} label={`Add task to ${s.slot}`} plain onPress={open}>{slotBox(p, s, true, undefined, <Text size="caption" color="suggestion">+ Add task</Text>)}</Button>
      } catch {
        inside = slotBox(p, s, true, undefined, <Button key={key} label="+ Add task" onPress={open} />)
      }
      return <Box key={`open-${p.name}-${s.slot}`} flexDirection="column" width="32%">{inside}</Box>
    }
    const taskForm = (p: ProjectView) => adding && adding.project === p.name && (
      <Box flexDirection="column" gap={1} paddingX={2} paddingY={1} borderStyle="round" borderColor="inactive">
        <Box flexDirection="row" justifyContent="space-between" gap={1}>
          <Text bold>New task</Text>
          <Button key="cancel-task" label="Close" onPress={() => update($, addTaskAtom, () => null)} />
        </Box>
        <Input key="task" label="Ticket" placeholder="KB-123" submitLabel="start" autoFocus onSubmit={(value: string) => startTask($, p.path, value)} />
        {adding.isBusy && <Text dimColor size="caption">Starting…</Text>}
        {adding.message && <Text size="caption" color={adding.isError ? 'error' : 'success'} wrap="wrap">{adding.message}</Text>}
      </Box>
    )

    /* The + box after the last project: press it, type the folder, Enter. */
    const newProject = await read($, addProjectAtom)
    const plusBox = () => {
      const open = () => update($, addProjectAtom, () => ({ isBusy: false, message: '', isError: false }))
      const body = (inner: any) => (
        <Box flexDirection="row" justifyContent="center" paddingX={2} paddingY={2} borderStyle="round" borderColor="inactive">
          {inner}
        </Box>
      )
      if (newProject) return (
        <Box flexDirection="column" gap={1} paddingX={2} paddingY={1} borderStyle="round" borderColor="inactive">
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text bold>Add project</Text>
            <Button key="cancel-project" label="Close" onPress={() => update($, addProjectAtom, () => null)} />
          </Box>
          <Input key="folder" label="Folder" placeholder="C:\\code\\my-app" submitLabel="set up" autoFocus onSubmit={(value: string) => setUpProject($, value)} />
          {newProject.isBusy && <Text dimColor size="caption">Setting up…</Text>}
          {newProject.message && <Text size="caption" color={newProject.isError ? 'error' : undefined} wrap="wrap">{newProject.message}</Text>}
        </Box>
      )
      try {
        return <Button key="new-project" label="Add project" plain onPress={open}>{body(<Text>+ Add project</Text>)}</Button>
      } catch {
        return body(<Button key="new-project" label="+ Add project" onPress={open} />)
      }
    }

    const projectsBlock = (
      <Box flexDirection="column" gap={2}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>Projects · {cards.length}</Text>
          <Box flexDirection="row" gap={1}>
            <Button key="view-list" label={isGrid ? '☰' : '● ☰'} onPress={() => setLayout($, 'list')} />
            <Button key="view-grid" label={isGrid ? '● ▦' : '▦'} onPress={() => setLayout($, 'grid')} />
          </Box>
        </Box>
        {cards.length === 0 && <Text dimColor size="caption" wrap="wrap">No project is set up yet. Ask Claude to "set up Conveyor here" in one.</Text>}
        <Box flexDirection={isGrid ? 'row' : 'column'} flexWrap={isGrid ? 'wrap' : 'nowrap'} gap={2}>
          {cards.map(projectItem)}
          <Box key="project-plus" flexDirection="column" width={isGrid ? '48%' : undefined}>
            {plusBox()}
          </Box>
        </Box>
      </Box>
    )

    /* One project: its slots in full, its runs and its pull requests. */
    const picked = await read($, detailAtom)
    const detail = cards.find(p => p.name === picked)
    const detailBlock = () => {
      const of = (rows: RunView[]) => rows.filter(r => projectName(r.repo) === detail!.name)
      const running = of([...waiting, ...active])
      const prs = of(recent).filter(r => r.prUrl).sort((a, b) => String(b.prAt).localeCompare(String(a.prAt)))
      const noPr = of(recent).filter(r => !r.prUrl)
      const boxes = slotsOf(detail!)
      const free = boxes.filter(s => s.status === 'free' || s.status === 'unused').length
      return (
        <Box flexDirection="column" gap={2}>
          <Box flexDirection="row">
            <Button key="back" label="‹ Projects" onPress={async () => { await update($, addTaskAtom, () => null); await update($, detailAtom, () => '') }} />
          </Box>
          {heading(detail!)}
          {boxes.length > 0 && (
            <Box flexDirection="column" gap={1}>
              <Text bold>Slots · {free} of {boxes.length} free</Text>
              <Box flexDirection="row" flexWrap="wrap" gap={1}>
                {boxes.map(s => openSlot(detail!, s))}
              </Box>
              {taskForm(detail!)}
            </Box>
          )}
          {running.length > 0 && (
            <Box flexDirection="column" gap={1}>
              <Text bold>Current runs · {running.length}</Text>
              {running.map(r => (
                <Box key={`run-box-${r.id}`} flexDirection="column" paddingX={2} borderStyle="round" borderColor="inactive">
                  {card(r)}
                </Box>
              ))}
            </Box>
          )}
          {running.length + prs.length + noPr.length === 0 && <Text dimColor>No Conveyor runs yet. Start one with conveyor_start.</Text>}
          {noPr.length > 0 && (
            <Box flexDirection="column">
              <Box flexDirection="row" justifyContent="space-between" gap={1}>
                <Button key="no-pr" plain label={`${noPrOpen ? '▾' : '▸'} Ended without a PR`} onPress={() => update($, noPrOpenAtom, v => !v)} />
                <Text dimColor size="caption">{noPr.length}</Text>
              </Box>
              {noPrOpen && noPr.map(recentRow)}
            </Box>
          )}
          {prs.length > 0 && (
            <Box flexDirection="column" gap={1}>
              <Text bold>Recent PRs · {prs.length}</Text>
              {prs.map(prRow)}
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={2}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor size="caption">
          {active.length} running · {waiting.length} waiting
          {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
          </Text>
          <Box flexDirection="row" gap={1}>
            <Button key="review-switch" label={reviewIsOn ? 'Review: on' : 'Review: off'} onPress={() => setReview($, !reviewIsOn)} />
          </Box>
        </Box>
        {updateBlock}
        {detail ? detailBlock() : projectsBlock}
      </Box>
    )
  })
}
