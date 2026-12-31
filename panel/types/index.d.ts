export type RunView = {
  id: string
  key: string
  text: string | null
  branch: string
  repo: string
  /** starting, running, finished or interrupted (run.json state) */
  state: string
  /** journal.json stage, e.g. CLASSIFY, PLAN_GATE, REVIEW */
  stage: string | null
  startedAt: string
  finishedAt: string | null
  outcome: string | null
  summary: string | null
  /** this run's PR, or the newest one an earlier finished run of the same ticket opened */
  prUrl: string | null
  /** when the run that opened prUrl finished */
  prAt: string | null
  /** what that run left open on its PR, one line */
  openItems: string | null
  /** the ticket's title, for finished runs that read one */
  title: string | null
  /** finished runs of this ticket folded into this row, itself included */
  tries: number
  slot: string | null
  /** last lines of claude.log, oldest first */
  log: string[]
  /** the plan recorded at the plan gate, as text */
  plan: string | null
  /** whether <repo>/.conveyor/STOP exists */
  isStopped: boolean
}

/** One slot of one project's pool, read from ~/.conveyor2/slots/<project>/state.json. */
export type SlotView = {
  project: string
  /** slot-N, or "slot-N" placeholders for capacity that has not been created yet */
  slot: string
  /** free | busy (its run is working) | held (its run is waiting for plan approval) | stale (claimed, but its run is over) | unused (not created yet) */
  status: 'free' | 'busy' | 'held' | 'stale' | 'unused'
  task: string | null
  branch: string | null
  claimedAt: string | null
  /** stage of the holding run, e.g. IMPLEMENT */
  stage: string | null
  /** why the slot is in this state, one line */
  note: string | null
  lastError: string | null
}

/** Conveyor's own update, read from ~/.conveyor2/update.json. */
export type UpdateView = {
  /** installing | restart (installed after the running server started) | available | current */
  status: 'installing' | 'restart' | 'available' | 'current'
  installedSha: string | null
  availableSha: string | null
  checkedAt: number | null
  /** the last check or install failure, one line */
  lastError: string | null
  /** node and autoupdate.js as the running server recorded them; null before a server of this version started */
  runner: { node: string; script: string } | null
}

/** What a run's card has expanded: its log or its plan. */
export type Expanded = Record<string, 'log' | 'plan'>

/** A project set up for Conveyor on this machine. */
export type ProjectView = {
  name: string
  path: string
  /** scm.provider and scm.base of its .conveyor/config.yml */
  provider: string | null
  base: string | null
  /** workspace.slots.count of its config */
  slotCount: number
}

/** How the pane lays out the projects. */
export type Layout = 'list' | 'grid'

/** The task being typed into a free slot; null when the box is closed. */
export type AddTask = {
  project: string
  slot: string
  isBusy: boolean
  /** what conveyor_start answered */
  message: string
  isError: boolean
}

/** The + box once pressed; null while it is just a box. */
export type AddProject = {
  isBusy: boolean
  /** what conveyor_init answered */
  message: string
  isError: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'conveyor-panel': {
      runs: Shaped<RunView[]>
      slots: Shaped<SlotView[]>
      expanded: Shaped<Expanded>
      checkedAt: Shaped<number>
      /** whether review is on for every project */
      review: Shaped<boolean>
      /** the project whose details are shown, by name; '' for the list */
      detail: Shaped<string>
      /** whether the runs that ended without a PR are shown */
      noPrOpen: Shaped<boolean>
      update: Shaped<UpdateView | null>
      projects: Shaped<ProjectView[]>
      layout: Shaped<Layout>
      addTask: Shaped<AddTask | null>
      addProject: Shaped<AddProject | null>
      /** the update action under way from this pane: check, install, or '' */
      updateBusy: Shaped<'' | 'check' | 'install'>
    }
  }
}
