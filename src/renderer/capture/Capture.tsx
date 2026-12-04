import { TaskTagPicker } from '../components/TaskTagPicker'
import { RichTextEditor } from '@editorcn/editor'
import { useEditor, type Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import '@editorcn/editor/style.css'
import '../components/task-description.css'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent
} from 'react'
import { AlertCircle, ArrowUpRight, Copy, CornerDownLeft, Pencil, RotateCcw, X } from 'lucide-react'
import type { CaptureImage, CaptureState, ImageRef, RecentCaptureItem } from '../../shared/contracts'

const captureExtensions = [
  StarterKit.configure({
    blockquote: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    orderedList: false,
    strike: false,
    underline: false
  }),
  Placeholder.configure({
    placeholder: 'Capture a task...'
  })
]

function editorContentFrom(body: string, bodyHtml?: string | null) {
  if (bodyHtml) return bodyHtml
  return {
    type: 'doc',
    content: body.split(/\r\n?|\n/).map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : []
    }))
  }
}

function extractDescription(editor: Editor): { body: string; bodyHtml: string | null } {
  const { doc } = editor.state
  const formatted =
    doc.rangeHasMark(0, doc.content.size, editor.schema.marks.bold!) ||
    doc.content.content.some((node) => node.type.name === 'bulletList')
  return {
    body: doc.textBetween(0, doc.content.size, '\n', '\n'),
    bodyHtml: formatted ? editor.getHTML() : null
  }
}

export function Capture() {
  const [state, setState] = useState<CaptureState>({
    body: '',
    bodyHtml: null,
    images: [],
    generation: 0,
    revision: 0,
    shortcut: 'Control+N',
    theme: 'system',
    available: false,
    categoryId: null
  })
  const captureTags = useRef<string[]>([])
  const [tagSuggestions, setTagSuggestions] = useState<string[]>([])
  const [recentItems, setRecentItems] = useState<RecentCaptureItem[]>([])
  const [editingTask, setEditingTask] = useState<RecentCaptureItem | null>(null)
  const [editingTags, setEditingTags] = useState<string[]>([])
  const [editingImages, setEditingImages] = useState<CaptureImage[]>([])
  const [body, setBody] = useState('')
  const [bodyHtml, setBodyHtml] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [tooLong, setTooLong] = useState(false)
  const [imagePending, setImagePending] = useState(false)
  const savingLock = useRef(false)
  const imagePendingRef = useRef(false)
  const requestIdRef = useRef<string | null>(null)
  const revision = useRef(0)
  const generation = useRef(0)
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const syncingEditorRef = useRef(false)
  const bodyRef = useRef('')
  bodyRef.current = body
  const bodyHtmlRef = useRef<string | null>(null)
  bodyHtmlRef.current = bodyHtml
  const draftBodyRef = useRef('')
  const draftBodyHtmlRef = useRef<string | null>(null)
  const editingTaskRef = useRef<RecentCaptureItem | null>(null)
  editingTaskRef.current = editingTask
  const editingTagsRef = useRef<string[]>([])
  editingTagsRef.current = editingTags
  const editingImagesRef = useRef<CaptureImage[]>([])
  editingImagesRef.current = editingImages
  const availableRef = useRef(false)
  availableRef.current = state.available
  const submitRef = useRef<() => Promise<void>>(async () => {})
  const editorRef = useRef<Editor | null>(null)

  const syncEditorContent = useCallback((nextBody: string, nextBodyHtml?: string | null) => {
    const ed = editorRef.current
    if (!ed || ed.isDestroyed) return
    syncingEditorRef.current = true
    try {
      ed.commands.setContent(editorContentFrom(nextBody, nextBodyHtml), { emitUpdate: false })
    } finally {
      syncingEditorRef.current = false
    }
  }, [])

  const persistDraft = useCallback(
    async (draft: string, draftHtml: string | null = null) => {
      if (!availableRef.current || savingLock.current) return
      revision.current += 1
      const result = await window.captured.capture.updateDraft({
        body: draft,
        bodyHtml: draftHtml,
        generation: generation.current,
        revision: revision.current,
        categoryId: null,
        tags: captureTags.current,
        captureKind: 'task'
      })
      if (result.ok) revision.current = Math.max(revision.current, result.value.revision)
    },
    []
  )

  const flushDraft = useCallback(async () => {
    clearTimeout(draftTimer.current)
    if (editingTaskRef.current) return
    await persistDraft(draftBodyRef.current, draftBodyHtmlRef.current)
  }, [persistDraft])

  const editor = useEditor({
    extensions: captureExtensions,
    content: editorContentFrom('', null),
    parseOptions: { preserveWhitespace: 'full' },
    autofocus: 'end',
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': 'Task text',
        class: 'capture-input'
      },
      handleKeyDown: (_view, event) => {
        if (event.key === 'Enter') {
          if (event.isComposing || event.keyCode === 229) return false
          if (event.ctrlKey || event.metaKey) {
            event.preventDefault()
            void submitRef.current()
            return true
          }
          if (!event.shiftKey) {
            if (!editorRef.current?.isActive('bulletList')) {
              event.preventDefault()
              void submitRef.current()
              return true
            }
          }
        }
        return false
      }
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (!transaction.docChanged || syncingEditorRef.current) return
      const next = extractDescription(ed)
      if ([...next.body].length > 50_000 || (next.bodyHtml?.length ?? 0) > 600_000) {
        setTooLong(true)
        return
      }
      setTooLong(false)
      setBody(next.body)
      setBodyHtml(next.bodyHtml)
      setError('')
      if (!editingTaskRef.current) {
        draftBodyRef.current = next.body
        draftBodyHtmlRef.current = next.bodyHtml
        requestIdRef.current = null
        clearTimeout(draftTimer.current)
        draftTimer.current = setTimeout(() => void persistDraft(next.body, next.bodyHtml), 250)
      }
    },
    onBlur: () => {
      if (!editingTaskRef.current) void flushDraft()
    }
  })

  editorRef.current = editor

  const refreshRecent = useCallback(async () => {
    try {
      const result = await window.captured.capture.recent()
      if (result.ok) setRecentItems(result.value)
    } catch {
      /* Keep capture usable if recent items are temporarily unavailable. */
    }
  }, [])

  useEffect(() => {
    const refreshTags = async () => {
      try {
        const tags = await window.captured.capture.tags()
        if (tags.ok) setTagSuggestions(tags.value)
      } catch {
        /* Keep capture usable if taxonomy is temporarily unavailable. */
      }
    }
    const apply = (next: Partial<CaptureState>) => {
      setState((current) => ({ ...current, ...next }))
      if (typeof next.body === 'string') {
        draftBodyRef.current = next.body
        draftBodyHtmlRef.current = next.bodyHtml ?? null
        if (!editingTaskRef.current) {
          setBody(next.body)
          setBodyHtml(next.bodyHtml ?? null)
          syncEditorContent(next.body, next.bodyHtml ?? null)
        }
      }
      if (typeof next.generation === 'number') generation.current = next.generation
      if (typeof next.revision === 'number') revision.current = next.revision
      if (next.tags !== undefined) captureTags.current = next.tags
      if (next.theme) document.documentElement.dataset.theme = next.theme
      if (next.available !== undefined) {
        void refreshTags()
        void refreshRecent()
      }
    }
    void window.captured.capture.getState().then((result) => {
      if (result.ok) apply(result.value)
    })
    const unsubscribe = window.captured.capture.onState(apply)
    const focus = () => {
      editorRef.current?.commands.focus('end')
      void refreshRecent()
    }
    window.addEventListener('focus', focus)
    const initialFocus = setTimeout(focus, 40)
    return () => {
      clearTimeout(initialFocus)
      unsubscribe()
      window.removeEventListener('focus', focus)
      clearTimeout(draftTimer.current)
    }
  }, [refreshRecent, syncEditorContent])

  useLayoutEffect(() => {
    // Reserve menu space once. Resizing a transparent native window on each
    // picker interaction makes the entire card flash on Windows.
    window.captured.capture.resize(800)
  }, [])

  const exitEditMode = useCallback(() => {
    setEditingTask(null)
    setEditingTags([])
    setEditingImages([])
    setBody(draftBodyRef.current)
    setBodyHtml(draftBodyHtmlRef.current)
    setError('')
    setTooLong(false)
    syncEditorContent(draftBodyRef.current, draftBodyHtmlRef.current)
    setTimeout(() => editorRef.current?.commands.focus('end'), 0)
  }, [syncEditorContent])

  const startEditingRecent = useCallback(
    (item: RecentCaptureItem) => {
      if (savingLock.current) return
      if (editingTaskRef.current?.id === item.id) {
        exitEditMode()
        return
      }
      if (!editingTaskRef.current) {
        void flushDraft()
      }
      setEditingTask(item)
      setEditingTags(item.tags)
      setEditingImages(item.images)
      setBody(item.body)
      setBodyHtml(item.bodyHtml ?? null)
      setError('')
      setTooLong(false)
      syncEditorContent(item.body, item.bodyHtml ?? null)
      setTimeout(() => editorRef.current?.commands.focus('end'), 0)
    },
    [exitEditMode, flushDraft, syncEditorContent]
  )

  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        document.querySelector('[data-slot=popover-content]') ||
        !document.querySelector('.capture-card')
      )
        return
      event.preventDefault()
      if (editingTaskRef.current) {
        exitEditMode()
        return
      }
      void flushDraft().finally(() => window.captured.capture.dismiss('escape'))
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [exitEditMode, flushDraft])

  useEffect(() => {
    const unsubscribe = window.captured.capture.onQuitRequest(() => {
      clearTimeout(draftTimer.current)
      const draft = draftBodyRef.current
      const draftHtml = draftBodyHtmlRef.current
      void window.captured.capture
        .flushBeforeQuit({
          body: draft,
          bodyHtml: draftHtml,
          generation: generation.current,
          revision: revision.current + 1,
          categoryId: null,
          tags: captureTags.current,
          captureKind: 'task'
        })
        .then((result) => {
          if (result.ok) {
            revision.current = Math.max(revision.current, result.value.revision)
            window.captured.capture.respondToQuit(true, draft)
          } else window.captured.capture.respondToQuit(false, draft)
        })
        .catch(() => window.captured.capture.respondToQuit(false, draft))
    })
    window.captured.capture.ready()
    return unsubscribe
  }, [])

  const activeTags = editingTask ? editingTags : (state.tags ?? [])
  const activeImages = editingTask ? editingImages : state.images

  const submit = async () => {
    const currentBody = bodyRef.current
    const currentBodyHtml = bodyHtmlRef.current
    const currentImages = editingTaskRef.current ? editingImagesRef.current : state.images
    if (
      (!currentBody.trim() && !currentImages.length) ||
      savingLock.current ||
      imagePendingRef.current ||
      !state.available
    )
      return
    savingLock.current = true
    clearTimeout(draftTimer.current)
    setSaving(true)
    setError('')

    const targetRecent = editingTaskRef.current
    if (targetRecent) {
      try {
        const result = await window.captured.capture.updateRecent({
          id: targetRecent.id,
          expectedRevision: targetRecent.revision,
          body: currentBody,
          bodyHtml: currentBodyHtml,
          tags: editingTagsRef.current,
          images: editingImagesRef.current
        })
        if (!result.ok) {
          setError(result.message)
          return
        }
        setEditingTask(null)
        setEditingTags([])
        setEditingImages([])
        setBody(draftBodyRef.current)
        setBodyHtml(draftBodyHtmlRef.current)
        syncEditorContent(draftBodyRef.current, draftBodyHtmlRef.current)
        void refreshRecent()
        try {
          await window.captured.capture.dismiss('saved')
        } catch {
          /* The edit is already saved. */
        }
      } catch {
        setError('The task could not be updated. Your changes are still here. Try again.')
      } finally {
        savingLock.current = false
        setSaving(false)
      }
      return
    }

    const id = requestIdRef.current ?? crypto.randomUUID()
    requestIdRef.current = id
    try {
      const result = await window.captured.capture.submit({
        requestId: id,
        generation: generation.current,
        body: currentBody,
        bodyHtml: currentBodyHtml,
        categoryId: null,
        tags: captureTags.current,
        captureKind: 'task'
      })
      if (!result.ok) {
        setError(result.message)
        return
      }
      setBody('')
      setBodyHtml(null)
      bodyRef.current = ''
      bodyHtmlRef.current = null
      draftBodyRef.current = ''
      draftBodyHtmlRef.current = null
      syncEditorContent('', null)
      requestIdRef.current = null
      revision.current = 0
      generation.current += 1
      captureTags.current = []
      setState((current) => ({
        ...current,
        body: '',
        bodyHtml: null,
        images: [],
        categoryId: null,
        tags: [],
        captureKind: 'task'
      }))
      void refreshRecent()
      try {
        await window.captured.capture.dismiss('saved')
      } catch {
        /* The capture is already saved. */
      }
    } catch {
      setError('The capture could not be saved. Your text and images are still here. Try again.')
    } finally {
      savingLock.current = false
      setSaving(false)
    }
  }

  submitRef.current = submit

  const onPasteCapture = (event: ClipboardEvent<HTMLDivElement>) => {
    const files = [...event.clipboardData.items]
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    if (!files.length) return
    event.preventDefault()
    event.stopPropagation()
    if (imagePendingRef.current) return
    const currentImages = editingTaskRef.current ? editingImagesRef.current : state.images
    if (currentImages.length + files.length > 5) {
      setError('A capture can hold up to five images.')
      return
    }
    imagePendingRef.current = true
    setImagePending(true)
    const isEditing = Boolean(editingTaskRef.current)
    void (async () => {
      try {
        for (const file of files) {
          if (file.size > 5_000_000) throw new Error('Each image must be under 5 MB.')
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () =>
              typeof reader.result === 'string'
                ? resolve(reader.result)
                : reject(new Error('The image could not be read.'))
            reader.onerror = () => reject(new Error('The image could not be read.'))
            reader.readAsDataURL(file)
          })
          if (isEditing) {
            const mimeType = file.type as ImageRef['mimeType']
            setEditingImages((current) => [...current, { id: crypto.randomUUID(), mimeType, dataUrl }])
          } else {
            const result = await window.captured.capture.addImage({ generation: generation.current, dataUrl })
            if (!result.ok) throw new Error(result.message)
            setState((current) => ({ ...current, images: [...current.images, result.value] }))
          }
        }
        setError('')
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'The image could not be pasted.')
      } finally {
        imagePendingRef.current = false
        setImagePending(false)
      }
    })()
  }

  const removeImage = async (id: string) => {
    if (imagePendingRef.current) return
    if (editingTaskRef.current) {
      setEditingImages((current) => current.filter((image) => image.id !== id))
      return
    }
    imagePendingRef.current = true
    setImagePending(true)
    try {
      const result = await window.captured.capture.removeImage({ generation: generation.current, id })
      if (result.ok)
        setState((current) => ({ ...current, images: current.images.filter((image) => image.id !== id) }))
      else setError(result.message)
    } catch {
      setError('The image could not be removed. Try again.')
    } finally {
      imagePendingRef.current = false
      setImagePending(false)
    }
  }

  const copyText = async () => {
    await navigator.clipboard.writeText(body)
    setError('Text copied. It is still here until you close this bar.')
  }

  return (
    <main
      className="capture-shell"
      aria-label="Capture a task"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget)
          void flushDraft().finally(() => window.captured.capture.dismiss('blur'))
      }}
    >
      {recentItems.length > 0 && (
        <div className="capture-recent" aria-label="Recent tasks">
          {recentItems.map((item) => {
            const isEditing = editingTask?.id === item.id
            const preview = item.body.trim() || (item.images.length ? 'Image capture' : 'Untitled task')
            return (
              <button
                key={item.id}
                type="button"
                className={`capture-recent-card ${isEditing ? 'is-editing' : ''}`}
                aria-pressed={isEditing}
                title={isEditing ? 'Click to stop editing and return to new task' : `Edit recent task: ${preview}`}
                disabled={saving}
                onClick={() => startEditingRecent(item)}
              >
                <span className="capture-recent-body">{preview}</span>
                <span className="capture-recent-meta">
                  {item.tags.length > 0 && (
                    <span className="capture-recent-tags">
                      {item.tags.slice(0, 3).map((tag) => `#${tag}`).join(' ')}
                    </span>
                  )}
                  <span className="capture-recent-edit">
                    <Pencil size={10} /> {isEditing ? 'Editing' : 'Edit'}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
      <div className={`capture-card ${editingTask ? 'is-editing' : ''}`}>
        <div className="capture-content">
          <div className="capture-editor-wrap" onPasteCapture={saving ? undefined : onPasteCapture}>
            <RichTextEditor editor={editor} className="capture-rte" editable={!saving}>
              <div className="capture-topbar">
                <RichTextEditor.Toolbar>
                  <RichTextEditor.ControlsGroup>
                    <RichTextEditor.Bold />
                    <RichTextEditor.BulletList />
                  </RichTextEditor.ControlsGroup>
                </RichTextEditor.Toolbar>
                {editingTask && (
                  <div className="capture-edit-status">
                    <span className="capture-edit-label">Editing recent task</span>
                    <button
                      type="button"
                      className="capture-edit-cancel"
                      disabled={saving}
                      onClick={exitEditMode}
                    >
                      New task
                    </button>
                  </div>
                )}
                <div className="capture-topbar-actions">
                  <button
                    type="button"
                    className="icon-button capture-open"
                    title="Open tasks"
                    aria-label="Open tasks"
                    onClick={() => window.captured.windows.openTasks()}
                  >
                    <ArrowUpRight size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-button capture-close"
                    title="Close capture (Esc)"
                    aria-label="Close capture"
                    onClick={() => void flushDraft().finally(() => window.captured.capture.dismiss('escape'))}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
              <RichTextEditor.Content />
            </RichTextEditor>
          </div>
          {!!activeTags.length && (
            <div className="capture-context-tags" aria-label="Capture tags">
              {activeTags.map((tag) => (
                <span key={tag}>
                  #{tag}
                  <button
                    type="button"
                    aria-label={`Remove capture tag ${tag}`}
                    disabled={saving}
                    onClick={() => {
                      if (editingTask) {
                        setEditingTags((current) => current.filter((value) => value !== tag))
                      } else {
                        captureTags.current = captureTags.current.filter((value) => value !== tag)
                        setState((current) => ({ ...current, tags: captureTags.current }))
                        void persistDraft(draftBodyRef.current, draftBodyHtmlRef.current)
                      }
                    }}
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {activeImages.length > 0 && (
            <div className="capture-images" aria-label="Pasted images">
              {activeImages.map((image, index) => (
                <div className="capture-image" key={image.id}>
                  <img src={image.dataUrl} alt={`Pasted image ${index + 1}`} />
                  <button
                    type="button"
                    aria-label={`Remove pasted image ${index + 1}`}
                    onClick={() => void removeImage(image.id)}
                    disabled={saving || imagePending}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {(error || tooLong || !state.available) && (
            <div
              className={`capture-alert ${!state.available || error ? 'is-error' : ''}`}
              id="capture-status"
              role="status"
            >
              <AlertCircle size={14} />{' '}
              <span>
                {!state.available
                  ? 'Couldn’t reach local storage. This draft may not be persisted.'
                  : tooLong
                    ? 'A task can contain up to 50,000 characters. Existing text was kept.'
                    : error}
              </span>
              {(error || !state.available) && (
                <div className="capture-alert-actions">
                  {error && (
                    <button onClick={() => void submit()} disabled={saving}>
                      <RotateCcw size={13} /> Retry
                    </button>
                  )}
                  <button onClick={() => void copyText()}>
                    <Copy size={13} /> Copy
                  </button>
                </div>
              )}
            </div>
          )}
          <footer className="capture-footer">
            <div className="capture-tag-control">
              <TaskTagPicker
                tags={activeTags}
                suggestions={tagSuggestions}
                label="quick capture"
                side="top"
                iconOnly
                disabled={saving || !state.available}
                onSave={async (tags) => {
                  if (editingTaskRef.current) {
                    setEditingTags(tags)
                    return true
                  }
                  captureTags.current = tags
                  setState((current) => ({ ...current, tags }))
                  await persistDraft(draftBodyRef.current, draftBodyHtmlRef.current)
                  return true
                }}
              />
            </div>
            {state.available && !error && (
              <>
                {[...body].length > 47_500 && (
                  <span className="capture-count near-limit">{[...body].length.toLocaleString()} / 50,000</span>
                )}
                <span className="capture-hint" id="capture-instructions">
                  <kbd>Shift ↵</kbd> new line
                </span>
                <button
                  className="capture-submit"
                  title={editingTask ? 'Save changes (Enter)' : 'Save capture (Enter)'}
                  onClick={() => void submit()}
                  disabled={
                    (!body.trim() && !activeImages.length) || saving || imagePending || !state.available
                  }
                  aria-label={editingTask ? 'Save task changes' : 'Save task'}
                >
                  <span>
                    {saving ? 'Saving…' : imagePending ? 'Pasting…' : editingTask ? 'Update' : 'Save'}
                  </span>
                  <CornerDownLeft size={13} />
                </button>
              </>
            )}
          </footer>
        </div>
      </div>
    </main>
  )
}
