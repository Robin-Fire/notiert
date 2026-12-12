import { RichTextEditor } from '@editorcn/editor'
import { useEditor } from '@tiptap/react'
import { ItemImages } from './ItemImages'
import type { useImagePaste } from './useImagePaste'
import {
  baseTaskEditorExtensions,
  editorContentFrom,
  extractTaskDescription,
  type TaskDescription,
} from './taskEditorUtils'
import '@editorcn/editor/style.css'
import './task-description.css'

export type { TaskDescription }

export function TaskDescriptionField({ label, accessibleName, value, onChange, images, disabled }: {
  label: string
  accessibleName: string
  value: TaskDescription
  onChange: (value: TaskDescription) => void
  images: ReturnType<typeof useImagePaste>
  disabled: boolean
}) {
  const editor = useEditor({
    extensions: baseTaskEditorExtensions,
    content: editorContentFrom(value.body, value.bodyHtml),
    parseOptions: { preserveWhitespace: 'full' },
    autofocus: 'start',
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': accessibleName
      }
    },
    onUpdate: ({ editor, transaction }) => {
      if (!transaction.docChanged) return
      onChange(extractTaskDescription(editor))
    }
  })

  return (
    <div className="task-description">
      <span>{label}</span>
      <div onPasteCapture={disabled ? undefined : images.onPaste}>
        <RichTextEditor editor={editor} className="task-description-editor" editable={!disabled}>
          <RichTextEditor.Toolbar>
            <RichTextEditor.ControlsGroup>
              <RichTextEditor.Bold />
              <RichTextEditor.BulletList />
            </RichTextEditor.ControlsGroup>
          </RichTextEditor.Toolbar>
          <RichTextEditor.Content />
        </RichTextEditor>
      </div>
      <TaskDescriptionImages images={images} disabled={disabled} />
    </div>
  )
}

export function TaskDescriptionImages({ images, disabled }: {
  images: ReturnType<typeof useImagePaste>
  disabled: boolean
}) {
  return (
    <>
      <ItemImages images={images.images} expanded onRemove={images.remove} disabled={disabled || images.pending} />
      {images.pending && <span className="image-paste-hint" role="status">Reading image…</span>}
    </>
  )
}
