import { app, dialog, globalShortcut, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DataExportSchema, IdsSchema } from '../shared/contracts'
import { AppError, messageOf } from '../shared/errors'
import { toLocalISODate } from '../shared/plannerDates'
import { horizonLabels, horizonOf } from '../shared/taskHorizons'
import type { SettingsStore } from './settings'
import type { Store } from './storage/database'

export type BackupContext = {
  getStore: () => Store | null
  requireStore: () => Store
  settings: SettingsStore
  getTasksWindow: () => BrowserWindow | null
  broadcastSettingsChange: () => void
  broadcastTaxonomyChange: () => void
}

function activeWindow(getWindow: () => BrowserWindow | null): BrowserWindow | null {
  const win = getWindow()
  return win && !win.isDestroyed() ? win : null
}

function showSave(win: BrowserWindow | null, options: Electron.SaveDialogOptions) {
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
}

function showOpen(win: BrowserWindow | null, options: Electron.OpenDialogOptions) {
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
}

function showMessage(win: BrowserWindow | null, options: Electron.MessageBoxOptions) {
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
}

function imageIdsFromRow(row: { images?: { id: string }[]; image_refs?: string | null }): string[] {
  if ('images' in row && Array.isArray(row.images)) return row.images.map((image) => image.id)
  if ('image_refs' in row && row.image_refs) {
    return row.image_refs.split('\x1f').map((value) => value.split(':')[0]!).filter(Boolean)
  }
  return []
}

let autoBackupInFlight: Promise<void> | null = null

export function createBackupService(ctx: BackupContext) {
  const backupDirectory = () => path.join(app.getPath('userData'), 'backups')

  async function createAutomaticBackup(label = toLocalISODate(new Date())) {
    const store = ctx.getStore()
    if (!store) return
    const folder = backupDirectory()
    let target = ''
    try {
      fs.mkdirSync(folder, { recursive: true })
      target = path.join(folder, `${label}-${Date.now()}.sqlite`)
      await store.backupTo(target)
      ctx.settings.patch({ lastBackupAt: Date.now(), backupWarning: false })
      ctx.broadcastSettingsChange()
    } catch (error) {
      if (target) fs.rmSync(target, { force: true })
      ctx.settings.patch({ backupWarning: true })
      ctx.broadcastSettingsChange()
      throw error
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(label)) {
      const files = fs.readdirSync(folder).filter((name) => /^\d{4}-\d{2}-\d{2}-\d+\.sqlite$/.test(name)).sort().reverse()
      for (const file of files.slice(7)) fs.rmSync(path.join(folder, file), { force: true })
    } else {
      const older = fs.readdirSync(folder).filter((name) => name.startsWith(`${label}-`) && name.endsWith('.sqlite')).sort().reverse().slice(1)
      for (const file of older) fs.rmSync(path.join(folder, file), { force: true })
    }
  }

  async function makeAutomaticBackup() {
    if (!ctx.getStore() || autoBackupInFlight) return
    const today = toLocalISODate(new Date())
    const folder = backupDirectory()
    fs.mkdirSync(folder, { recursive: true })
    if (fs.readdirSync(folder).some((file) => file.startsWith(`${today}-`))) return
    autoBackupInFlight = createAutomaticBackup(today)
      .catch((error) => { console.error('backup-failed', messageOf(error)) })
      .finally(() => { autoBackupInFlight = null })
    await autoBackupInFlight
  }

  async function exportData(raw: unknown) {
    const parsed = DataExportSchema.safeParse(raw)
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'Choose a supported export format and scope.')
    const input = parsed.data
    const db = ctx.requireStore()
    const rows = input.scope === 'selected'
      ? (IdsSchema.parse(input.ids).map((id) => db.getItem(id)).filter(Boolean) as NonNullable<ReturnType<Store['getItem']>>[])
      : db.recentItems(input.scope === 'full' ? 'full' : 'all')
    const taskMetadata = db.taskExportMetadata(rows.map((row) => row.id))
    const legacyMeetingLabels = new Map(db.legacyMeetingLabels().map((meeting) => [meeting.id, meeting.title]))
    const ext = input.format
    const filename = `captured-export-${toLocalISODate(new Date())}.${ext}`
    const choice = await showSave(activeWindow(ctx.getTasksWindow), {
      title: 'Export tasks',
      defaultPath: path.join(app.getPath('documents'), filename),
      filters: [{ name: ext === 'md' ? 'Markdown' : 'Text', extensions: [ext] }],
    })
    if (choice.canceled || !choice.filePath) return
    const today = toLocalISODate(new Date())
    const list = rows.map((row) => {
      const meetingId = 'meeting_id' in row ? row.meeting_id : row.meetingId
      const title = meetingId ? legacyMeetingLabels.get(meetingId) : null
      const kind = 'kind' in row ? row.kind ?? 'note' : 'note'
      const tags = 'tags' in row ? row.tags : ('tag_names' in row && row.tag_names ? row.tag_names.split(String.fromCharCode(31)) : [])
      const taskStatus = 'status' in row ? row.status : 'task_status' in row ? row.task_status : null
      const plannedDate = 'plannedDate' in row ? row.plannedDate : 'planned_date' in row ? row.planned_date : null
      const dueDate = 'dueDate' in row ? row.dueDate : 'due_date' in row ? row.due_date : null
      const task = taskMetadata.get(row.id)
      const effectivePlannedDate = plannedDate ?? task?.plannedDate ?? null
      const planState = kind !== 'task' ? '' : task?.plannedStartAt != null && task.plannedEndAt != null ? `Scheduled ${new Date(task.plannedStartAt).toLocaleString()} – ${new Date(task.plannedEndAt).toLocaleString()}` : effectivePlannedDate ? `Planned ${effectivePlannedDate}` : task?.ready ? 'Ready' : 'Backlog'
      const intentionState = task?.intention ? `Priority: ${horizonLabels[horizonOf(task.intention, today)]}` : ''
      const metadata = [kind === 'task' ? `To-do${taskStatus === 'done' ? ' · Done' : ''}` : kind === 'inbox' ? 'Inbox' : 'ItemRecord', task?.categoryName ? `Category ${task.categoryName}` : '', task?.subcategoryName ? `Subcategory ${task.subcategoryName}` : '', intentionState, planState, ...tags.map((tag) => `#${tag}`), dueDate ? `Due ${dueDate}` : ''].filter(Boolean).join(' · ')
      const imageIds = imageIdsFromRow(row)
      const imageText = imageIds.map((imageId, index) => `![Image ${index + 1}](${db.getItemImage(imageId)})`).join('\n\n')
      const body = [metadata, row.body, imageText].filter(Boolean).join('\n\n')
      const date = new Date('created_at' in row ? row.created_at : row.createdAt).toLocaleString()
      const deleted = 'deleted_at' in row ? row.deleted_at : row.deletedAt
      const status = deleted ? ' · In Trash' : ''
      return ext === 'md' ? `## ${date}${title ? ` · ${title.replace(/[\\[\]#]/g, '')}` : ''}${status}\n\n${body}` : `${date}${title ? ` — ${title}` : ''}${status}\n${body}`
    })
    fs.writeFileSync(choice.filePath, list.join(ext === 'md' ? '\n\n---\n\n' : '\n\n────────────────────\n\n'), 'utf8')
  }

  async function backupToUserPath() {
    const result = await showSave(activeWindow(ctx.getTasksWindow), {
      title: 'Create SQLite backup',
      defaultPath: path.join(app.getPath('documents'), `captured-backup-${toLocalISODate(new Date())}.sqlite`),
      filters: [{ name: 'SQLite backup', extensions: ['sqlite', 'db'] }],
    })
    if (result.canceled || !result.filePath) return
    if (path.resolve(result.filePath) === path.resolve(ctx.requireStore().path)) throw new AppError('INVALID_BACKUP_PATH', 'Choose a separate file for the backup.')
    try {
      await ctx.requireStore().backupTo(result.filePath)
      ctx.settings.patch({ lastBackupAt: Date.now(), backupWarning: false })
    } catch (error) {
      fs.rmSync(result.filePath, { force: true })
      ctx.settings.patch({ backupWarning: true })
      ctx.broadcastSettingsChange()
      throw error
    }
    ctx.broadcastSettingsChange()
  }

  async function restoreBackup() {
    const result = await showOpen(activeWindow(ctx.getTasksWindow), {
      title: 'Restore SQLite backup',
      properties: ['openFile'],
      filters: [{ name: 'SQLite backup', extensions: ['sqlite', 'db'] }],
    })
    if (result.canceled || !result.filePaths[0]) return
    const db = ctx.requireStore()
    const candidate = result.filePaths[0]
    if (path.resolve(candidate) === path.resolve(db.path)) throw new AppError('INVALID_BACKUP_PATH', 'Choose a backup file, not the database currently in use.')
    db.checkIntegrity(candidate)
    const confirmation = await showMessage(activeWindow(ctx.getTasksWindow), {
      type: 'warning',
      buttons: ['Cancel', 'Restore backup'],
      defaultId: 0,
      cancelId: 0,
      title: 'Replace current notes?',
      message: 'Restore this backup and replace the current database?',
      detail: 'A safety backup of current data will be created first.',
    })
    if (confirmation.response !== 1) return
    await createAutomaticBackup('pre-restore')
    db.replaceWith(candidate)
    ctx.broadcastTaxonomyChange()
  }

  async function exportDiagnostics() {
    const result = await showSave(activeWindow(ctx.getTasksWindow), {
      title: 'Export diagnostics',
      defaultPath: path.join(app.getPath('documents'), `captured-diagnostics-${toLocalISODate(new Date())}.txt`),
      filters: [{ name: 'Text', extensions: ['txt'] }],
    })
    if (result.canceled || !result.filePath) return
    const integrity = ctx.getStore() ? 'ok' : 'unavailable'
    const contents = [
      'captured diagnostics',
      `Date: ${new Date().toISOString()}`,
      `Version: ${app.getVersion()}`,
      `Electron: ${process.versions.electron}`,
      `Windows: ${os.release()}`,
      `Shortcut registered: ${globalShortcut.isRegistered(ctx.settings.get().shortcut)}`,
      `Database: ${integrity}`,
    ].join('\n')
    fs.writeFileSync(result.filePath, contents, 'utf8')
  }

  return {
    exportData,
    backupToUserPath,
    restoreBackup,
    createAutomaticBackup,
    makeAutomaticBackup,
    exportDiagnostics,
  }
}
