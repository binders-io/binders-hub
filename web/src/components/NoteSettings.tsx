import { useEffect, useState, type ReactNode } from 'react'
import { CalendarClock, FolderCog, GitBranch, GitPullRequest, Layers, ListChecks, Settings2, Sparkles } from 'lucide-react'
import { changeSetOf, ruleFor, workModeOf, type FolderRule, type WorkMode } from '../../../shared/work.ts'
import { describeCron, nextRun } from '../../../shared/schedule.ts'
import { call } from '../data/api'
import { nameFor, sameValues, useHub, useStore, type State } from '../data/store'
import { Dialog } from './Dialog'
import { FolderRuleDialog } from './FolderRules'
import { ScheduleDialog } from './Schedules'
import { attempt, toast } from './Toast'

// Everything about how a note becomes work, in one place: whether it's distilled on its own and when it runs on a timer,
// how its work goes on the board, and which change set and branch it goes to. Before, these were in the Distill panel,
// the note's ⋯ menu and its folder's rules in the notes list, and the last of those was found by nobody.

/** How a note's work goes, as its settings and its folder's rule say between them. */
interface Way {
  /** The folder it's in, and the one whose rule it goes by (that folder, or one it's in). */
  folder?: { id: string; name: string }
  rule?: FolderRule
  ruleFolder?: { id: string; name: string }
  mode: WorkMode
  /** Whether the way it goes on the board, or its change set, is the folder's rule's and not the note's own. */
  modeFromRule: boolean
  set: 'shared' | 'own' | 'named'
  setName: string
  setFromRule: boolean
  base: string
  /** Its schedules that are on. */
  scheduled: number
}

function wayOf(state: State, noteId: string): Way | undefined {
  const note = state.notes.find((n) => n.id === noteId)
  if (!note) return undefined
  const work = (state.noteWork ?? []).find((w) => w.noteId === noteId)
  const folder = state.folders.find((f) => f.id === note.folderId)
  const rule = ruleFor(state, note.folderId)
  const ruleFolder = rule ? state.folders.find((f) => f.id === rule.folderId) : undefined
  return {
    folder: folder && { id: folder.id, name: folder.name },
    rule,
    ruleFolder: ruleFolder && { id: ruleFolder.id, name: ruleFolder.name },
    mode: workModeOf(state, note),
    // Said only when the rule changes something: a rule's defaults are everyone's.
    modeFromRule: !work?.workMode && rule?.workMode === 'card-per-item',
    set: work?.setName ? 'named' : changeSetOf(state, note),
    setName: work?.setName ?? '',
    setFromRule: !work?.setName && !work?.changeSet && rule?.changeSet === 'own',
    base: work?.base ?? '',
    scheduled: (state.schedules ?? []).filter((s) => s.noteId === noteId && s.enabled).length,
  }
}

/** What automatic Distill does for a note, in a line: on, by whom and when, or off. */
function autoWords(state: State, way: Way) {
  const rule = way.rule
  if (!rule?.distill) return undefined
  const by = rule.agentId ? nameFor(state, rule.agentId) : 'the first agent free'
  const quiet = rule.quietMinutes === 1 ? 'a minute' : rule.quietMinutes < 60 || rule.quietMinutes % 60 ? `${rule.quietMinutes} minutes` : rule.quietMinutes === 60 ? 'an hour' : `${rule.quietMinutes / 60} hours`
  return `${by} distills it ${quiet} after the last edit`
}

const boardWords: Record<WorkMode, string> = { 'one-card': 'One card, with parts', 'card-per-item': 'A card for each item' }

/**
 * How a note's work goes, in the Distill panel: its branch, change set, cards and whether it's distilled on its own, a
 * line each, and the button to change them.
 */
export function NoteWorkSummary({ noteId, onOpen }: { noteId: string; onOpen: () => void }) {
  const summary = useHub((state) => {
    const way = wayOf(state, noteId)
    if (!way) return { found: false, base: '', set: '', mode: '', auto: '', scheduled: 0 }
    return {
      found: true,
      base: way.base,
      set: way.set === 'named' ? `Change set “${way.setName}”` : way.set === 'own' ? 'A change set of its own' : 'The open change set',
      mode: boardWords[way.mode],
      auto: autoWords(state, way) ?? 'Distilled when you press Distill',
      scheduled: way.scheduled,
    }
  }, sameValues)
  if (!summary.found) return null
  return (
    <section className="work-way" aria-label="Where this spec’s work goes">
      <ul>
        <li><GitBranch size={14} aria-hidden="true" />{summary.base ? <code>{summary.base}</code> : 'Each repo’s default branch'}</li>
        <li><GitPullRequest size={14} aria-hidden="true" />{summary.set}</li>
        <li>{summary.mode.startsWith('One') ? <Layers size={14} aria-hidden="true" /> : <ListChecks size={14} aria-hidden="true" />}{summary.mode}</li>
        <li><Sparkles size={14} aria-hidden="true" />{summary.auto}</li>
        {summary.scheduled > 0 && <li><CalendarClock size={14} aria-hidden="true" />{summary.scheduled === 1 ? 'Runs on a schedule' : `Runs on ${summary.scheduled} schedules`}</li>}
      </ul>
      <button type="button" className="button small" onClick={onOpen}><Settings2 size={14} aria-hidden="true" /> Settings</button>
    </section>
  )
}

/** One of the settings: what it is, what it does, and its control. */
function Setting({ icon, title, hint, children }: { icon: ReactNode; title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="note-setting">
      <div className="note-setting-icon" aria-hidden="true">{icon}</div>
      <div className="note-setting-body">
        <h3>{title}</h3>
        {hint && <p className="faint">{hint}</p>}
        {children}
      </div>
    </section>
  )
}

/**
 * A note's settings, in a dialog: Distill on its own (its folder's rule) and on a timer (its schedules), how its work
 * goes on the board, and its change set and branch. Each change is saved as it's made. Its folder's rules and its
 * schedules open in their own dialogs, in its place, and Back comes here again.
 */
export function NoteSettingsDialog({ noteId, onClose }: { noteId: string; onClose: () => void }) {
  const { state } = useStore()
  const [inside, setInside] = useState<'rules' | 'schedules'>()
  const note = state.notes.find((n) => n.id === noteId)
  const way = wayOf(state, noteId)
  if (!note || !way) return null
  const ruleFolder = way.ruleFolder ?? way.folder
  if (inside === 'rules' && ruleFolder) return <FolderRuleDialog folderId={ruleFolder.id} onClose={() => setInside(undefined)} />
  if (inside === 'schedules') return <ScheduleDialog noteId={noteId} onClose={() => setInside(undefined)} />
  const schedules = (state.schedules ?? []).filter((s) => s.noteId === noteId)
  const auto = autoWords(state, way)
  const fromRule = way.ruleFolder ? `as the rules for “${way.ruleFolder.name}” say` : ''
  return (
    <Dialog title={`Settings for “${note.title}”`} onClose={onClose} footer={<button type="button" className="button primary" onClick={onClose}>Done</button>}>
      <div className="note-settings">
        <h4 className="note-settings-group">When it’s distilled</h4>
        <Setting icon={<Sparkles size={16} />} title="Distill on its own"
          hint={way.folder
            ? auto ? <>On, {fromRule}: {auto}.{way.rule?.accept ? ` What it finds goes on the board without asking, up to ${way.rule.accept.maxCards} card${way.rule.accept.maxCards === 1 ? '' : 's'}.` : ' What it finds waits for you to accept it.'}</> : <>Off: it’s distilled when someone presses Distill. Turn it on for the notes in “{(way.ruleFolder ?? way.folder).name}”, and each is distilled once it’s left alone for a while.</>
            : 'Off: it’s distilled when someone presses Distill. A note in a folder can be distilled on its own, by its folder’s rules.'}>
          {ruleFolder && (
            <button type="button" className="button small" onClick={() => setInside('rules')}>
              <FolderCog size={14} aria-hidden="true" /> {auto ? `Change the rules for “${ruleFolder.name}”` : `Turn it on for “${ruleFolder.name}”`}
            </button>
          )}
        </Setting>
        <Setting icon={<CalendarClock size={16} />} title="Run on a schedule"
          hint={schedules.length ? undefined : 'Puts this note on the board as a card on a timer, every morning, say, for the agent you pick. Its words are the instructions.'}>
          {schedules.length > 0 && (
            <ul className="note-setting-list">
              {schedules.map((s) => {
                const next = s.enabled ? safeNext(s.cron, s.tz, s.lastRun ?? s.createdAt) : undefined
                return (
                  <li key={s.id} className={s.enabled ? '' : 'off'}>
                    <b>{describeCron(s.cron)}</b>
                    <span className="faint"> · {s.agentId ? nameFor(state, s.agentId) : 'any agent'} · {s.failing ? s.failing : !s.enabled ? 'off' : next ? `next ${next.toLocaleString(undefined, { timeZone: s.tz, weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : 'never comes round'}</span>
                  </li>
                )
              })}
            </ul>
          )}
          <button type="button" className="button small" onClick={() => setInside('schedules')}>
            <CalendarClock size={14} aria-hidden="true" /> {schedules.length ? 'Change the schedules' : 'Add a schedule'}
          </button>
        </Setting>

        <h4 className="note-settings-group">Where its work goes</h4>
        <Setting icon={way.mode === 'one-card' ? <Layers size={16} /> : <ListChecks size={16} />} title="On the board"
          hint={<>{way.mode === 'one-card' ? 'One card for the note, with what Distill finds as its parts: a feature, say.' : 'A card for each thing Distill finds: a list of separate jobs, say.'}{way.modeFromRule ? ` Now ${fromRule}.` : ''}</>}>
          <BoardChoice noteId={noteId} mode={way.mode} />
        </Setting>
        <Setting icon={<GitPullRequest size={16} />} title="Change set">
          <SetChoice noteId={noteId} set={way.set} name={way.setName} fromRule={way.setFromRule ? ` Now ${fromRule}.` : ''} />
        </Setting>
        <Setting icon={<GitBranch size={16} />} title="Branch" hint="Its cards start from this branch and their pull requests go to it, in each repo that has it. Left empty, each repo’s default.">
          <BranchField noteId={noteId} base={way.base} />
        </Setting>
      </div>
    </Dialog>
  )
}

function safeNext(cron: string, tz: string, from: string) {
  try {
    return nextRun(cron, tz, new Date(Math.max(Date.now(), Date.parse(from))))
  } catch {
    return undefined
  }
}

function BoardChoice({ noteId, mode }: { noteId: string; mode: WorkMode }) {
  const choose = (next: WorkMode) => {
    if (next === mode) return
    void attempt(() => call('PUT', `/api/notes/${noteId}/work-mode`, { workMode: next })).then((done) => {
      if (done !== undefined) toast(next === 'one-card' ? 'What Distill finds here becomes parts of one card.' : 'What Distill finds here becomes a card each.')
    })
  }
  return (
    <div className="segmented" role="radiogroup" aria-label="On the board">
      {(['one-card', 'card-per-item'] as const).map((m) => (
        <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => choose(m)}>{boardWords[m]}</button>
      ))}
    </div>
  )
}

const setWords: Record<Way['set'], string> = {
  shared: 'Its pull requests join whichever change set is open, with other notes’ work.',
  own: 'Its pull requests are reviewed and approved together, apart from other work.',
  named: 'Every note given this name puts its work in one change set: a release, say.',
}

/** Which change set: the open one, its own, or one by name. What it says follows the choice, before it's saved. */
function SetChoice({ noteId, set, name, fromRule }: { noteId: string; set: Way['set']; name: string; fromRule: string }) {
  // Named is a choice before it has a name: the box shows, and the name is saved when it's typed.
  const [naming, setNaming] = useState(false)
  const [value, setValue] = useState(name)
  useEffect(() => setValue(name), [name])
  const shown = naming ? 'named' : set
  const choose = async (next: Way['set']) => {
    if (next === 'named') return setNaming(true)
    setNaming(false)
    if (next === set) return
    if (set === 'named') {
      const done = await attempt(() => call('PUT', `/api/notes/${noteId}/set-name`, { name: null }))
      if (done === undefined) return
    }
    const done = await attempt(() => call('PUT', `/api/notes/${noteId}/change-set`, { changeSet: next }))
    if (done !== undefined) toast(next === 'own' ? 'This note’s work gets a change set of its own.' : 'This note’s work joins the open change set.')
  }
  const saveName = () => {
    const next = value.trim()
    if (next === name) return
    void attempt(() => call<{ moved: number }>('PUT', `/api/notes/${noteId}/set-name`, { name: next || null })).then((done) => {
      if (done === undefined) return setValue(name)
      if (!next) setNaming(false)
      const moved = done?.moved ? `, with its ${done.moved} open pull request${done.moved === 1 ? '' : 's'}` : ''
      toast(next ? `This note’s work goes to the change set “${next}”${moved}.` : `This note’s work joins the open change set${moved}.`)
    })
  }
  return (
    <>
      <p className="faint">{setWords[shown]}{shown === set && fromRule}</p>
      <div className="segmented" role="radiogroup" aria-label="Change set">
        {([['shared', 'The open one'], ['own', 'Its own'], ['named', 'By name']] as const).map(([id, label]) => (
          <button key={id} type="button" role="radio" aria-checked={shown === id} onClick={() => void choose(id)}>{label}</button>
        ))}
      </div>
      {shown === 'named' && (
        <input className="input note-setting-input" value={value} autoFocus={naming && !name} onChange={(e) => setValue(e.target.value)} onBlur={saveName}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} placeholder="A name, like Spring release" aria-label="The change set’s name" spellCheck={false} maxLength={60} />
      )}
    </>
  )
}

function BranchField({ noteId, base }: { noteId: string; base: string }) {
  const [value, setValue] = useState(base)
  useEffect(() => setValue(base), [base])
  const save = () => {
    const next = value.trim()
    if (next === base) return
    void attempt(() => call('PUT', `/api/notes/${noteId}/base`, { base: next || null })).then((done) => {
      if (done !== undefined) toast(next ? `This note’s work goes to ${next}, where a repo has it.` : 'This note’s work goes to each repo’s default branch.')
      else setValue(base)
    })
  }
  return (
    <input className="input note-setting-input mono" value={value} onChange={(e) => setValue(e.target.value)} onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} placeholder="Each repo’s default" aria-label="Branch for this note’s work" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
  )
}
