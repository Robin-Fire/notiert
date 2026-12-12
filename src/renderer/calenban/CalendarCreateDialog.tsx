import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { EventDialog } from './EventDialog'
import { collectTags, TagEditor } from '../components/TagEditor'
import { TaskDescriptionField, type TaskDescription } from '../components/TaskDescriptionField'
import { isTaskDescriptionTooLong } from '../components/taskEditorUtils'
import { useImagePaste } from '../components/useImagePaste'
import type { TagRecord, PlannerEventInput, PlannerTaskCreate } from '../../shared/contracts'
import { localDateTime } from '../../shared/calendarSchedule'
import { toLocalISODate } from '../../shared/plannerDates'

export type CalendarDraft = { start: Date; end: Date; allDay: boolean; kind?: 'meeting' | 'task'; ready?: boolean }
export function CalendarCreateDialog({ draft, onClose, onMeeting, onTask }: { draft: CalendarDraft; onClose: () => void; onMeeting: (input: PlannerEventInput) => Promise<string | null>; onTask: (input: PlannerTaskCreate) => Promise<string | null> }) {
  const [kind, setKind] = useState<'meeting' | 'task'>(draft.kind ?? 'meeting')
  const [description, setDescription] = useState<TaskDescription>({ body: '' })
  const [tagOptions, setTagOptions] = useState<TagRecord[]>([])
  const [tags, setTags] = useState<string[]>([])
  const [start, setStart] = useState(localDateTime(draft.start.getTime()))
  const [end, setEnd] = useState(localDateTime(draft.end.getTime()))

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const imageEdit = useImagePaste(setError)
  const hasContent = Boolean(description.body.trim() || imageEdit.images.length)
  const form = useRef<HTMLFormElement>(null)
  const previousFocus = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  useEffect(() => () => previousFocus.current?.focus(), [])
  useEffect(() => {
    if (kind !== 'task') return
    let active = true
    void window.captured.items.taxonomy().then((result) => {
      if (!active) return
      if (!result.ok) { setError(result.message); return }
      setTagOptions(result.value.tags)
    }).catch(() => { if (active) setError('Tags could not be loaded.') })
    return () => { active = false }
  }, [kind])
  const switcher = <div className="calendar-create-switch planner-view-switch" aria-label="Create item type"><button type="button" aria-pressed={kind === 'meeting'} onClick={() => setKind('meeting')} disabled={busy}>Meeting</button><button type="button" aria-pressed={kind === 'task'} onClick={() => setKind('task')} disabled={busy || draft.allDay}>Task</button></div>
  function keys(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Escape') { event.preventDefault(); if (!busy) onClose() }
    if (event.key !== 'Tab') return
    const controls = [...(form.current?.querySelectorAll<HTMLElement>('[contenteditable="true"],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)') ?? [])]
    if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus() }
    else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus() }
  }
  if (kind === 'meeting') return <EventDialog event="new" initialDate={toLocalISODate(draft.start)} initialInterval={draft} extraContent={switcher} onClose={onClose} onSave={onMeeting} />
  return <div className="modal-backdrop"><form ref={form} className="dialog-card event-dialog" role="dialog" aria-modal="true" aria-labelledby="create-task-title" onKeyDown={keys} onSubmit={async (event) => {
    event.preventDefault(); if (busy || imageEdit.isPending() || !hasContent) return
    if (isTaskDescriptionTooLong(description)) { setError('Shorten the task description before saving.'); return }
    const startAt = new Date(start).getTime(), endAt = new Date(end).getTime()
    if (!draft.ready && (!Number.isFinite(startAt) || (!Number.isFinite(endAt) || endAt <= startAt))) { setError('Choose valid start and end times.'); return }
    setBusy(true); setError('')
    try {
      const message = await onTask({
        ...description,
        tags: collectTags(tags),
        categoryId: null,
        images: imageEdit.images,
        placement: draft.ready ? { kind: 'ready' } : { kind: 'timed', startAt, endAt }
      })
      if (message) setError(message)
    } finally { setBusy(false) }
  }}>
    {!draft.ready && switcher}<div className="event-dialog-kicker">{draft.ready ? 'READY TASK' : 'SCHEDULED TASK'}</div><h2 id="create-task-title">Add a task</h2>
    <TaskDescriptionField label="Task" accessibleName="Task" value={description} onChange={setDescription} images={imageEdit} disabled={busy} />
    <div className="task-detail-tags"><span>Tags</span><TagEditor tags={tags} onTagsChange={setTags} suggestions={tagOptions.map((tag) => tag.name)} disabled={busy} /></div>
    {!draft.ready && <><div className="event-form-times"><label>Starts<input className="text-field" type="datetime-local" value={start} disabled={busy} required onChange={(event) => setStart(event.target.value)} /></label>{<label>Ends<input className="text-field" type="datetime-local" value={end} disabled={busy} required onChange={(event) => setEnd(event.target.value)} /></label>}</div>
</>}
    {error && <p className="inline-error" role="alert">{error}</p>}<div className="dialog-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" disabled={busy || imageEdit.pending || !hasContent}>{busy ? 'Saving…' : 'Add task'}</button></div>
  </form></div>
}
