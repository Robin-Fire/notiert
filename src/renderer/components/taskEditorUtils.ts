import StarterKit from '@tiptap/starter-kit'
import type { Editor } from '@tiptap/react'

export type TaskDescription = { body: string; bodyHtml?: string | null }

export const MAX_TASK_BODY_CHARS = 50_000
export const MAX_TASK_BODY_HTML_LENGTH = 600_000

export const baseTaskEditorExtensions = [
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
    underline: false,
  }),
]

export function editorContentFrom(body: string, bodyHtml?: string | null) {
  if (bodyHtml) return bodyHtml
  return {
    type: 'doc',
    content: body.split(/\r\n?|\n/).map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    })),
  }
}

export function extractTaskDescription(editor: Editor): { body: string; bodyHtml: string | null } {
  const { doc } = editor.state
  // Cards and search use plain text. Store editor markup only when it carries formatting.
  const formatted =
    doc.rangeHasMark(0, doc.content.size, editor.schema.marks.bold!) ||
    doc.content.content.some((node) => node.type.name === 'bulletList')
  return {
    body: doc.textBetween(0, doc.content.size, '\n', '\n'),
    bodyHtml: formatted ? editor.getHTML() : null,
  }
}

export function isTaskDescriptionTooLong(description: TaskDescription): boolean {
  return [...description.body].length > MAX_TASK_BODY_CHARS || (description.bodyHtml?.length ?? 0) > MAX_TASK_BODY_HTML_LENGTH
}
