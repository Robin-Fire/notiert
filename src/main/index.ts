import { z as Z } from 'zod'
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, screen, shell, Tray, type Display } from 'electron'
import { autoUpdater } from 'electron-updater'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import os from 'node:os'
import { Store } from './storage/database'
import { SettingsStore } from './settings'
import { createBackupService } from './backup'
import {
  CalendarHoursSchema, CaptureAddImageSchema, CaptureDismissReasonSchema, CaptureDraftUpdateSchema,
  CaptureRecentUpdateSchema, CaptureRemoveImageSchema, CaptureSubmitSchema, CategoriesReorderSchema,
  CategoryNameSchema, CategoryUpdateSchema, CopyImageDataUrlSchema, DeletedPlannerEventSchema, IdsSchema,
  ItemBodyUpdateSchema, ItemCategorySchema, ItemFilterSchema, ItemTagsUpdateSchema, ItemUpdateSchema,
  MigrationReviewResolveSchema, OpenCaptureContextSchema, PlannerBacklogQuerySchema,
  PlannerBacklogReorderSchema, PlannerCompleteSchema, PlannerEventInputSchema, PlannerEventTimingSchema,
  PlannerMoveSchema, PlannerQuerySchema, PlannerReadySchema, PlannerTaskCreateSchema,
  PlannerTaskScheduleSchema, SettingsPatchSchema, SubcategoriesReorderSchema, SubcategoryCreateSchema,
  SubcategoryUpdateSchema, TaggedTaskReorderSchema, TagNameSchema, TagsReorderSchema, TagUpdateSchema,
  TaskCompletionSchema, TaskCompletionUndoSchema, TasksQuerySchema, TaskWorkspaceCreateSchema,
  TaskWorkspaceMoveSchema, TaskWorkspaceUndoSchema,
} from '../shared/contracts'
import { AppError, messageOf } from '../shared/errors'
import { toLocalISODate } from '../shared/plannerDates'

// Reuse the original profile on upgrades; custom test profiles stay isolated.
const defaultProfile = path.join(app.getPath('appData'), 'captured')
const databaseNames = ['captured.sqlite', 'notiert.sqlite', 'notable.sqlite']
if (app.getPath('userData') === defaultProfile && !databaseNames.some(name => fs.existsSync(path.join(defaultProfile, name)))) {
  const legacyProfile = ['notiert', 'notable'].map(name => path.join(app.getPath('appData'), name))
    .find(profile => databaseNames.some(name => fs.existsSync(path.join(profile, name))))
  if (legacyProfile) app.setPath('userData', legacyProfile)
}

const hasSingleInstance = app.requestSingleInstanceLock()
if (!hasSingleInstance) app.quit()

let store: Store | null = null
const settings = new SettingsStore()
let captureWindow: BrowserWindow | null = null
let tasksWindow: BrowserWindow | null = null
let notesReady = false
let pendingNotesView: 'all' | 'inbox' | 'calenban' | 'trash' | 'settings' = 'all'
let tray: Tray | null = null
let isQuitting = false
let quitApproved = false
let quitPromptActive = false
let quitReplyTimer: NodeJS.Timeout | undefined
let pendingCapture = false
let captureReady = false
let draftGeneration = 0
let captureHideTimer: NodeJS.Timeout | undefined
let captureCategory: { categoryId: string | null; subcategoryId: string | null } = { categoryId: null, subcategoryId: null }
let rolloverTimer: NodeJS.Timeout | undefined
type UpdateStatus = { status: 'idle' | 'checking' | 'available' | 'downloaded' | 'error'; version?: string; message?: string }
let updateStatus: UpdateStatus = { status: 'idle' }
const CAPTURE_WIDTH = 658

const safeResult = async <T>(work: () => T | Promise<T>) => {
  try { return { ok: true as const, value: await work() } }
  catch (error) { return { ok: false as const, ...messageOf(error) } }
}

function requireStore() {
  if (!store) throw new AppError('DATABASE_UNAVAILABLE', 'Your notes are unavailable right now. Keep this text on screen and try again.')
  return store
}

function isTrusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, role: 'capture' | 'tasks') {
  const expected = role === 'capture' ? captureWindow : tasksWindow
  return Boolean(expected && !expected.isDestroyed() && event.sender === expected.webContents && event.senderFrame === expected.webContents.mainFrame)
}

function protect(win: BrowserWindow) {
  if (settings.get().captureProtection) win.setContentProtection(true)
}

function secureWindow(win: BrowserWindow, kind: 'capture' | 'tasks') {
  const allowedUrl = rendererUrl(kind)
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url)
      if (target.protocol === 'https:' || target.protocol === 'http:') {
        void shell.openExternal(target.href).catch((error) => console.error('open-link-failed', error))
      }
    } catch { /* Ignore invalid URLs. */ }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, target) => {
    if (target !== allowedUrl) event.preventDefault()
  })
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())
  win.webContents.on('context-menu', (event) => event.preventDefault())
  win.webContents.on('did-fail-load', (_event, code) => {
    console.error('renderer-load-failed', { code })
  })
}

function rendererUrl(kind: 'capture' | 'tasks') {
  const dev = process.env.ELECTRON_RENDERER_URL
  const page = kind === 'capture' ? 'capture.html' : 'index.html'
  if (dev) return new URL(page, `${dev.replace(/\/$/, '')}/`).href
  return pathToFileURL(path.join(__dirname, '../renderer', page)).href
}

function displayForCapture(): Display {
  const configured = settings.get().monitor
  if (configured.startsWith('display:')) {
    const id = Number(configured.slice('display:'.length))
    const selected = screen.getAllDisplays().find((display) => display.id === id)
    if (selected) return selected
  }
  if (configured === 'primary') return screen.getPrimaryDisplay()
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

function placeCapture() {
  if (!captureWindow || captureWindow.isDestroyed()) return
  const display = displayForCapture()
  const { x, y, width, height } = display.workArea
  const nextWidth = Math.min(CAPTURE_WIDTH, Math.max(378, width - 14))
  const nextHeight = Math.min(height - 16, Math.max(88, captureWindow.getSize()[1]))
  captureWindow.setBounds({ x: Math.round(x + (width - nextWidth) / 2), y: Math.round(y + height - nextHeight - 15), width: nextWidth, height: nextHeight }, false)
}

function createCaptureWindow() {
  if (captureWindow && !captureWindow.isDestroyed()) return captureWindow
  captureWindow = new BrowserWindow({
    width: CAPTURE_WIDTH, height: 800, minWidth: 378, minHeight: 88, maxWidth: 1600, maxHeight: 800,
    show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    skipTaskbar: true, alwaysOnTop: true, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    webPreferences: { preload: path.join(__dirname, '../preload/capture.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  protect(captureWindow)
  secureWindow(captureWindow, 'capture')
  captureWindow.on('blur', () => {
    if (!captureWindow?.isVisible()) return
    clearTimeout(captureHideTimer)
    captureHideTimer = setTimeout(() => { if (captureWindow?.isVisible()) captureWindow.hide() }, 120)
  })
  captureWindow.on('closed', () => { captureWindow = null; captureReady = false })
  void captureWindow.loadURL(rendererUrl('capture'))
  return captureWindow
}

function createTasksWindow(view: 'all' | 'inbox' | 'calenban' | 'trash' | 'settings' = 'all') {
  if (tasksWindow && !tasksWindow.isDestroyed()) {
    pendingNotesView = view
    if (tasksWindow.isMinimized()) tasksWindow.restore()
    tasksWindow.show()
    tasksWindow.focus()
    if (notesReady) tasksWindow.webContents.send('items:view', view)
    return tasksWindow
  }
  pendingNotesView = view
  notesReady = false
  tasksWindow = new BrowserWindow({
    width: 1040, height: 720, minWidth: 760, minHeight: 520, show: false,
    backgroundColor: settings.get().theme === 'dark' ? '#0A0A0A' : '#FAFAFA',
    title: 'captured', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, '../preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  protect(tasksWindow)
  secureWindow(tasksWindow, 'tasks')
  tasksWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) notesReady = false
  })
  tasksWindow.on('ready-to-show', () => { if (!isLoginLaunch) tasksWindow?.show() })
  tasksWindow.on('close', (event) => {
    if (!isQuitting && settings.get().closeToTray) { event.preventDefault(); tasksWindow?.hide() }
  })
  tasksWindow.on('closed', () => { tasksWindow = null; notesReady = false })
  void tasksWindow.loadURL(rendererUrl('tasks'))
  return tasksWindow
}

function captureState() {
  let draft = store?.getCaptureDraft()
  const taxonomy = store?.taxonomy()
  if (captureCategory.categoryId && !taxonomy?.categories.some(item => item.id === captureCategory.categoryId)) captureCategory = { categoryId: null, subcategoryId: null }
  if (captureCategory.subcategoryId && !taxonomy?.subcategories.some(item => item.id === captureCategory.subcategoryId && item.categoryId === captureCategory.categoryId)) captureCategory.subcategoryId = null
  const hasDraft = !!(draft?.body || draft?.images.length)
  if (draft && !hasDraft && (draft.categoryId !== captureCategory.categoryId || draft.subcategoryId !== captureCategory.subcategoryId)) {
    store!.updateDraft(draft.body, draft.generation, draft.revision + 1, captureCategory.categoryId, captureCategory.subcategoryId, draft.tags)
    draft = store!.getCaptureDraft()
  }
  const context = hasDraft ? { categoryId: draft!.categoryId, subcategoryId: draft!.subcategoryId } : captureCategory
  return { ...draft, body: draft?.body ?? '', images: draft?.images ?? [], generation: draft?.generation ?? draftGeneration, revision: draft?.revision ?? 0, ...context, tags: draft?.tags ?? [], available: Boolean(store), shortcut: settings.get().shortcut, theme: settings.get().theme }
}

function rememberCaptureCategory(generation: number, revision: number) {
  const draft = store?.getCaptureDraft()
  if (draft?.generation === generation && draft.revision === revision) captureCategory = { categoryId: draft.categoryId, subcategoryId: draft.subcategoryId }
}

function reconcileTasks() {
  try {
    if (store?.reconcileReadyTasks(toLocalISODate(new Date()))) broadcastChange()
  } catch (error) { console.error('task-rollover-failed', messageOf(error)) }
}

function scheduleRollover() {
  clearTimeout(rolloverTimer)
  reconcileTasks()
  const now = new Date()
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  rolloverTimer = setTimeout(scheduleRollover, midnight.getTime() - now.getTime() + 100)
}

function showCapture() {
  const win = createCaptureWindow()
  if (!captureReady) { pendingCapture = true; return }
  const alreadyVisible = win.isVisible()
  clearTimeout(captureHideTimer)
  placeCapture()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  win.webContents.send('capture:state', alreadyVisible ? { available: Boolean(store), shortcut: settings.get().shortcut, theme: settings.get().theme } : captureState())
}

function showTasks(view: 'all' | 'inbox' | 'calenban' | 'trash' | 'settings' = 'all') {
  const win = createTasksWindow(view === 'calenban' && !settings.get().showCalendar ? 'all' : view)
  if (!win.isVisible()) win.show()
  win.focus()
}

function requestQuit() {
  if (quitApproved || quitPromptActive) return
  if (captureWindow && !captureWindow.isDestroyed() && captureReady) {
    quitPromptActive = true
    captureWindow.webContents.send('app:prepare-quit')
    clearTimeout(quitReplyTimer)
    quitReplyTimer = setTimeout(() => { void handleQuitResponse(false, '') }, 5000)
    return
  }
  quitApproved = true
  app.quit()
}

async function handleQuitResponse(saved: boolean, body: string) {
  clearTimeout(quitReplyTimer)
  if (saved) { quitPromptActive = false; quitApproved = true; app.quit(); return }
  const options: Electron.MessageBoxOptions = {
    type: 'warning', buttons: ['Retry', 'Copy text', 'Quit without saving', 'Cancel'], defaultId: 3, cancelId: 3,
    title: 'Draft could not be saved', message: 'captured could not save this draft.', detail: 'Copy the text before leaving, retry the save, or choose Quit without saving and lose this draft.',
  }
  const owner = captureWindow && !captureWindow.isDestroyed() && captureWindow.isVisible() ? captureWindow : tasksWindow && !tasksWindow.isDestroyed() && tasksWindow.isVisible() ? tasksWindow : null
  const response = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options)
  if (response.response === 0) { quitPromptActive = false; requestQuit(); return }
  if (response.response === 1) { quitPromptActive = false; clipboard.writeText(body); return }
  if (response.response === 2) { quitPromptActive = false; quitApproved = true; app.quit(); return }
  quitPromptActive = false
}

function syncTray() {
  if (!tray) return
  const current = settings.get()
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: current.shortcutEnabled ? `Capture thought  (${current.shortcut.replace('Control', 'Ctrl')})` : 'Capture thought', click: showCapture },
    { label: 'Open tasks', click: () => showTasks('all') },
    { type: 'separator' },
    { label: 'Open Plan', visible: current.showCalendar, click: () => showTasks('calenban') },
    { label: 'Settings', click: () => showTasks('settings') },
    { type: 'separator' },
    { label: 'Quit captured', click: requestQuit },
  ]))
  tray.setToolTip('captured')
}

function makeTray() {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'captured.ico')
    : path.join(__dirname, '../../resources/captured.ico')
  tray = new Tray(iconPath)
  tray.on('click', showCapture)
  tray.on('double-click', () => { if (!captureWindow?.isVisible()) showCapture() })
  syncTray()
}

function registerShortcut(accelerator = settings.get().shortcut) {
  if (globalShortcut.isRegistered(accelerator)) return true
  return globalShortcut.register(accelerator, showCapture)
}

function broadcastChange(scope: 'all' | 'tasks' | 'planner' = 'all') {
  if (!store) return
  if (scope === 'all' || scope === 'tasks') tasksWindow?.webContents.send('items:changed', store.changeSequence)
  if (scope === 'all' || scope === 'planner') tasksWindow?.webContents.send('planner:changed', store.changeSequence)
  syncTray()
}

function broadcastTaxonomyChange(scope: 'all' | 'tasks' | 'planner' = 'all') {
  broadcastChange(scope)
  tasksWindow?.webContents.send('items:taxonomy-changed')
}

function broadcastSettingsChange() {
  tasksWindow?.webContents.send('settings:changed')
}

function broadcastUpdateStatus(status: UpdateStatus) {
  updateStatus = status
  tasksWindow?.webContents.send('updates:changed', status)
}

function configureUpdates() {
  if (!app.isPackaged) return
  autoUpdater.autoDownload = true
  autoUpdater.on('checking-for-update', () => broadcastUpdateStatus({ status: 'checking' }))
  autoUpdater.on('update-available', (info) => broadcastUpdateStatus({ status: 'available', version: info.version }))
  autoUpdater.on('update-downloaded', (info) => broadcastUpdateStatus({ status: 'downloaded', version: info.version }))
  autoUpdater.on('error', (error) => broadcastUpdateStatus({ status: 'error', message: error.message }))
  setTimeout(() => void autoUpdater.checkForUpdates().catch(() => undefined), 8_000)
}

function settingsView() {
  const value = settings.get()
  if (value.protectionTestDate && value.protectionTestOS !== os.release()) return { ...value, shortcutRegistered: globalShortcut.isRegistered(value.shortcut), protectionTestOS: '' }
  return { ...value, shortcutRegistered: globalShortcut.isRegistered(value.shortcut) }
}

function roleHandler(channel: string, role: 'capture' | 'tasks', handler: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrusted(event, role)) throw new AppError('UNTRUSTED_SENDER', 'This action is not available from this window.')
    return safeResult(() => handler(event, ...args))
  })
}

const backups = createBackupService({
  getStore: () => store,
  requireStore,
  settings,
  getTasksWindow: () => tasksWindow,
  broadcastSettingsChange,
  broadcastTaxonomyChange,
})

function showTasksDialog(options: Electron.MessageBoxOptions) {
  return tasksWindow && !tasksWindow.isDestroyed() ? dialog.showMessageBox(tasksWindow, options) : dialog.showMessageBox(options)
}

function registerIpc() {
  roleHandler('updates:status', 'tasks', () => updateStatus)
  roleHandler('updates:check', 'tasks', async () => { if (!app.isPackaged) return; await autoUpdater.checkForUpdates() })
  roleHandler('updates:install', 'tasks', () => { if (updateStatus.status === 'downloaded') autoUpdater.quitAndInstall(); })
  roleHandler('capture:get-state', 'capture', () => {
    return captureState()
  })
  roleHandler('capture:recent', 'capture', () => requireStore().recentCaptures(2))
  roleHandler('capture:update-recent', 'capture', (_event, raw) => {
    const input = CaptureRecentUpdateSchema.parse(raw)
    const db = requireStore()
    const updated = db.updateItem(input.id, input.expectedRevision, input.body, input.tags, undefined, input.images, undefined, input.bodyHtml)
    broadcastTaxonomyChange()
    return {
      id: updated.id,
      body: updated.body,
      bodyHtml: updated.bodyHtml ?? null,
      tags: updated.tags,
      images: updated.images.map((image) => ({ ...image, dataUrl: db.getItemImage(image.id) })),
      revision: updated.revision,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    }
  })
  roleHandler('capture:categories', 'capture', () => requireStore().taxonomy().categories)
  roleHandler('capture:tags', 'capture', () => requireStore().listTags())
  roleHandler('capture:subcategories', 'capture', () => requireStore().taxonomy().subcategories)
  roleHandler('capture:update-draft', 'capture', (_event, raw) => {
    const parsed = CaptureDraftUpdateSchema.safeParse(raw)
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'This draft is too large or invalid.')
    const input = parsed.data
    const next = requireStore().updateDraft(input.body, input.generation, input.revision, input.categoryId ?? null, input.subcategoryId, input.tags, input.captureKind, input.bodyHtml)
    rememberCaptureCategory(input.generation, input.revision)
    return { revision: next }
  })
  roleHandler('capture:flush-before-quit', 'capture', (_event, raw) => {
    const parsed = CaptureDraftUpdateSchema.safeParse(raw)
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'This draft is too large or invalid.')
    const input = parsed.data
    return { revision: requireStore().updateDraft(input.body, input.generation, input.revision, input.categoryId ?? null, input.subcategoryId, input.tags, input.captureKind, input.bodyHtml) }
  })
  roleHandler('capture:submit', 'capture', (_event, raw) => {
    const input = CaptureSubmitSchema.parse(raw)
    const id = requireStore().submitCapture(input.requestId, input.generation, input.body, input.categoryId ?? null, input.subcategoryId, input.tags, input.captureKind, input.bodyHtml)
    captureCategory = { categoryId: input.categoryId ?? null, subcategoryId: input.subcategoryId ?? null }
    broadcastTaxonomyChange()
    setImmediate(() => void backups.makeAutomaticBackup())
    return { id }
  })
  roleHandler('capture:add-image', 'capture', (_event, raw) => {
    const parsed = CaptureAddImageSchema.safeParse(raw)
    if (!parsed.success) throw new AppError('INVALID_IMAGE', 'The pasted image is invalid.')
    return requireStore().addDraftImage(parsed.data.generation, parsed.data.dataUrl)
  })
  roleHandler('capture:remove-image', 'capture', (_event, raw) => {
    const parsed = CaptureRemoveImageSchema.safeParse(raw)
    if (!parsed.success) throw new AppError('INVALID_IMAGE', 'The image could not be removed.')
    requireStore().removeDraftImage(parsed.data.generation, parsed.data.id)
  })
  roleHandler('capture:dismiss', 'capture', (_event, reason) => {
    if (!CaptureDismissReasonSchema.safeParse(reason).success) throw new AppError('INVALID_INPUT', 'Invalid dismiss reason.')
    captureWindow?.hide()
  })
  roleHandler('items:list', 'tasks', (_event, raw) => requireStore().listItems(ItemFilterSchema.parse(raw)))
  roleHandler('items:tags', 'tasks', () => requireStore().listTags())
  roleHandler('items:taxonomy', 'tasks', () => requireStore().taxonomy())
  roleHandler('items:subcategory:create', 'tasks', (_event, raw) => { const input = SubcategoryCreateSchema.parse(raw); const result = requireStore().createSubcategory(input.name, input.categoryId); broadcastTaxonomyChange(); return result })
  roleHandler('items:subcategory:update', 'tasks', (_event, raw) => { const input = SubcategoryUpdateSchema.parse(raw); requireStore().updateSubcategory(input.id, input.name, input.color); broadcastTaxonomyChange() })
  roleHandler('items:subcategory:delete', 'tasks', (_event, raw) => { requireStore().deleteSubcategory(IdsSchema.element.parse(raw)); broadcastTaxonomyChange() })
  roleHandler('items:subcategories:reorder', 'tasks', (_event, raw) => { const input = SubcategoriesReorderSchema.parse(raw); requireStore().reorderSubcategories(input.categoryId, input.ids); broadcastTaxonomyChange() })
  roleHandler('items:migration-status', 'tasks', () => requireStore().migrationStatus())
  roleHandler('items:migration-acknowledge', 'tasks', () => requireStore().acknowledgeMigration())
  roleHandler('items:migration-review', 'tasks', () => requireStore().migrationReview())
  roleHandler('items:migration-review:resolve', 'tasks', (_event, raw) => { const input = MigrationReviewResolveSchema.parse(raw); requireStore().resolveMigrationReview(input.id, input.expectedRevision, input.subcategoryId, input.categoryId); broadcastTaxonomyChange() })
  roleHandler('items:category:create', 'tasks', (_event, raw) => { const result = requireStore().createCategory(CategoryNameSchema.parse(raw)); broadcastTaxonomyChange('tasks'); return result })
  roleHandler('items:category:update', 'tasks', (_event, raw) => { const input = CategoryUpdateSchema.parse(raw); const result = requireStore().updateCategory(input.id, input.name, input.color); broadcastTaxonomyChange('tasks'); return result })
  roleHandler('items:category:delete', 'tasks', (_event, raw) => { requireStore().deleteCategory(IdsSchema.element.parse(raw)); broadcastTaxonomyChange() })
  roleHandler('items:categories:reorder', 'tasks', (_event, raw) => { const input = CategoriesReorderSchema.parse(raw); requireStore().reorderCategories(input.ids); broadcastTaxonomyChange('tasks') })
  roleHandler('items:tags:reorder', 'tasks', (_event, raw) => { const input = TagsReorderSchema.parse(raw); requireStore().reorderTags(input.categoryId, input.ids); broadcastTaxonomyChange('tasks') })
  roleHandler('items:tag:create', 'tasks', (_event, raw) => { const input = raw as { name?: unknown; categoryId?: unknown }; const name = TagNameSchema.parse(input?.name); const result = requireStore().createTag(name, null); broadcastTaxonomyChange('tasks'); return result })
  roleHandler('items:tag:update', 'tasks', (_event, raw) => { const input = TagUpdateSchema.parse(raw); requireStore().updateTag(input.id, input.categoryId, input.color, input.name); broadcastTaxonomyChange() })
  roleHandler('items:tag:delete', 'tasks', (_event, raw) => { requireStore().deleteTag(IdsSchema.element.parse(raw)); broadcastTaxonomyChange() })
  roleHandler('items:get', 'tasks', (_event, id) => requireStore().getItem(String(id)))
  roleHandler('items:image', 'tasks', (_event, id) => requireStore().getItemImage(String(id)))
  roleHandler('items:copy-image', 'tasks', async (_event, raw) => {
    const dataUrl = CopyImageDataUrlSchema.parse(raw)
    const image = nativeImage.createFromDataURL(dataUrl)
    if (image.isEmpty()) throw new AppError('INVALID_IMAGE', 'This image could not be copied.')
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })])
  })
  roleHandler('items:update', 'tasks', (_event, raw) => { const input = ItemBodyUpdateSchema.parse(raw); const result = requireStore().updateItemBody(input.id, input.expectedRevision, input.body); broadcastChange('tasks'); return result })
  roleHandler('items:update-item', 'tasks', (_event, raw) => {
    const result = requireStore().saveItem(ItemUpdateSchema.parse(raw))
    broadcastTaxonomyChange(); return result
  })
  roleHandler('items:set-category', 'tasks', (_event, raw) => { const input = ItemCategorySchema.parse(raw); requireStore().setItemCategory(input.id, input.categoryId, input.subcategoryId); broadcastTaxonomyChange() })
  roleHandler('items:set-tags', 'tasks', (_event, raw) => { const parsed = ItemTagsUpdateSchema.safeParse(raw); if (!parsed.success) throw new AppError('INVALID_INPUT', 'Choose up to 20 valid tags.'); requireStore().setItemTags(parsed.data.id, parsed.data.tags); broadcastTaxonomyChange() })
  roleHandler('items:trash', 'tasks', (_event, raw) => { const ids = IdsSchema.parse(raw); requireStore().trash(ids); broadcastTaxonomyChange() })
  roleHandler('items:restore', 'tasks', (_event, raw) => { const ids = IdsSchema.parse(raw); requireStore().restore(ids); broadcastTaxonomyChange() })
  roleHandler('items:delete-permanently', 'tasks', async (_event, raw) => {
    const db = requireStore()
    const ids = [...new Set(IdsSchema.parse(raw))].filter((id) => { const note = db.getItem(id); return note !== null && note.deletedAt !== null })
    if (!ids.length) return
    const response = await showTasksDialog({ type: 'warning', buttons: ['Cancel', 'Delete permanently'], defaultId: 0, cancelId: 0, title: 'Delete permanently?', message: `Permanently delete ${ids.length} ${ids.length === 1 ? 'task' : 'tasks'}?`, detail: 'This cannot be undone. Independent backups may still contain them.' })
    if (response.response === 1) { db.permanentlyDelete(ids); broadcastTaxonomyChange() }
  })
  roleHandler('items:empty-trash', 'tasks', async () => {
    const count = requireStore().listItems({ query: '', scope: 'trash', sort: 'newest', includeCompleted: false, limit: 1 }).total
    if (!count) return
    const response = await showTasksDialog({ type: 'warning', buttons: ['Cancel', 'Empty trash'], defaultId: 0, cancelId: 0, title: 'Empty trash?', message: `Permanently delete all ${count} ${count === 1 ? 'task' : 'tasks'} in Trash?`, detail: 'This cannot be undone. Independent backups may still contain them.' })
    if (response.response === 1) { requireStore().emptyTrash(); broadcastTaxonomyChange() }
  })
  roleHandler('items:copy', 'tasks', (_event, raw) => { const ids = IdsSchema.parse(raw); const value = requireStore().getDraftText(ids); clipboard.writeText(value); return value })
  roleHandler('tasks:list', 'tasks', (_event, raw) => requireStore().listWorkspace(TasksQuerySchema.parse(raw)))
  roleHandler('tasks:reorder-tagged', 'tasks', (_event, raw) => {
    requireStore().reorderTaggedTasks(TaggedTaskReorderSchema.parse(raw))
    broadcastTaxonomyChange('tasks')
  })
  roleHandler('tasks:overview', 'tasks', (_event, raw) => requireStore().workspaceOverview(TasksQuerySchema.parse(raw)))
  roleHandler('tasks:complete', 'tasks', (_event, raw) => { const undo = requireStore().completeWorkspace(TaskCompletionSchema.parse(raw)); broadcastTaxonomyChange(); return undo })
  roleHandler('tasks:undo-completion', 'tasks', (_event, raw) => { requireStore().undoCompletion(TaskCompletionUndoSchema.parse(raw)); broadcastTaxonomyChange() })
  roleHandler('tasks:move', 'tasks', (_event, raw) => { const undo = requireStore().moveWorkspace(TaskWorkspaceMoveSchema.parse(raw)); broadcastTaxonomyChange(); return undo })
  roleHandler('tasks:move-many', 'tasks', (_event, raw) => { requireStore().moveWorkspaceMany(Z.array(TaskWorkspaceMoveSchema).min(1).max(100).parse(raw)); broadcastTaxonomyChange() })
  roleHandler('tasks:undo', 'tasks', (_event, raw) => { requireStore().undoWorkspace(TaskWorkspaceUndoSchema.parse(raw)); broadcastTaxonomyChange() })
  roleHandler('tasks:create', 'tasks', (_event, raw) => { const input = TaskWorkspaceCreateSchema.parse(raw); requireStore().createWorkspaceTask(input); broadcastTaxonomyChange() })
  roleHandler('planner:backlog-count', 'tasks', () => requireStore().listWorkspace(TasksQuerySchema.parse({ today: toLocalISODate(new Date()), scope: 'backlog' })).total)
  roleHandler('planner:tasks', 'tasks', (_event, raw) => { const input = PlannerQuerySchema.parse(raw); return requireStore().listPlanner(input.from, input.to) })
  roleHandler('planner:backlog', 'tasks', (_event, raw) => { const input = PlannerBacklogQuerySchema.parse(raw ?? {}); return requireStore().listBacklog(input) })
  roleHandler('planner:backlog-summary', 'tasks', (_event, raw) => requireStore().backlogSummary(Z.boolean().parse(raw)))
  roleHandler('planner:ready', 'tasks', (_event, raw) => { const input = PlannerReadySchema.parse(raw); requireStore().setTaskReady(input.id); broadcastChange() })
  roleHandler('planner:complete', 'tasks', (_event, raw) => { const input = PlannerCompleteSchema.parse(raw); requireStore().setTaskCompleted(input.id, input.completed); broadcastTaxonomyChange() })
  roleHandler('planner:backlog-reorder', 'tasks', (_event, raw) => { const input = PlannerBacklogReorderSchema.parse(raw); requireStore().reorderBacklog(input.id, input.categoryId, input.beforeId); broadcastChange() })
  roleHandler('planner:move', 'tasks', (_event, raw) => { const input = PlannerMoveSchema.parse(raw); requireStore().movePlannerTask(input.id, input.plannedDate, input.beforeEventId, input.beforeId); broadcastChange('planner') })
  roleHandler('planner:task:schedule', 'tasks', (_event, raw) => { const task = requireStore().schedulePlannerTask(PlannerTaskScheduleSchema.parse(raw)); broadcastChange(); return task })
  roleHandler('planner:task:create', 'tasks', (_event, raw) => { const task = requireStore().createPlannerTask(PlannerTaskCreateSchema.parse(raw)); broadcastTaxonomyChange(); return task })
  roleHandler('planner:event:timing', 'tasks', (_event, raw) => { const event = requireStore().updatePlannerEventTiming(PlannerEventTimingSchema.parse(raw)); broadcastChange('planner'); return event })
  roleHandler('planner:event:create', 'tasks', (_event, raw) => { const input = PlannerEventInputSchema.parse(raw); const event = requireStore().savePlannerEvent(input); broadcastChange('planner'); return event })
  roleHandler('planner:event:update', 'tasks', (_event, raw) => { const input = PlannerEventInputSchema.parse(raw); if (!input.id) throw new AppError('INVALID_INPUT', 'Choose a meeting to update.'); const event = requireStore().updatePlannerEvent({ ...input, id: input.id }); broadcastChange('planner'); return event })
  roleHandler('planner:event:delete', 'tasks', (_event, id, scope = 'instance') => { if (scope !== 'instance' && scope !== 'series') throw new AppError('INVALID_INPUT', 'Invalid deletion scope.'); if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new AppError('INVALID_INPUT', 'Invalid meeting.'); const snapshot = requireStore().deletePlannerEvent(id, scope); broadcastChange('planner'); return snapshot })
  roleHandler('planner:event:undo-delete', 'tasks', (_event, raw) => { const snapshot = DeletedPlannerEventSchema.parse(raw); requireStore().undoDeletePlannerEvent(snapshot); broadcastChange('planner') })
  roleHandler('settings:get', 'tasks', () => settingsView())
  roleHandler('settings:update', 'tasks', (_event, raw) => {
    const input = raw as Record<string, unknown>
    const allowed = ['shortcut', 'launchAtLogin', 'theme', 'monitor', 'captureProtection', 'protectionTestApp', 'protectionTestDate', 'closeToTray', 'showCalendar', 'calendarStartMinute', 'calendarEndMinute']
    if (Object.keys(input).some((key) => ![...allowed, 'shortcutEnabled', 'firstRunComplete'].includes(key))) throw new AppError('INVALID_INPUT', 'A setting is not supported.')
    if (input.firstRunComplete !== undefined && typeof input.firstRunComplete !== 'boolean') throw new AppError('INVALID_INPUT', 'Invalid setup state.')
    if (input.shortcutEnabled !== undefined && typeof input.shortcutEnabled !== 'boolean') throw new AppError('INVALID_INPUT', 'Invalid shortcut setting.')
    if (input.shortcut !== undefined) {
      if (typeof input.shortcut !== 'string' || input.shortcut.length < 3 || input.shortcut.length > 60) throw new AppError('INVALID_SHORTCUT', 'Choose a valid keyboard shortcut.')
    }
    const parsed = SettingsPatchSchema.parse(input)
    CalendarHoursSchema.parse({ ...settings.get(), ...parsed })
    const old = settings.get().shortcut
    const newShortcut = typeof input.shortcut === 'string' ? input.shortcut : old
    const oldEnabled = settings.get().shortcutEnabled
    const enabled = typeof input.shortcutEnabled === 'boolean' ? input.shortcutEnabled : oldEnabled
    if (enabled && (newShortcut !== old || !globalShortcut.isRegistered(old))) {
      if (!globalShortcut.register(newShortcut, showCapture)) throw new AppError('SHORTCUT_BUSY', 'That shortcut is already in use. Your current shortcut remains active.')
    }
    if (!enabled && oldEnabled) globalShortcut.unregister(old)
    else if (enabled && newShortcut !== old) globalShortcut.unregister(old)
    const result = settings.patch({ ...parsed, ...(typeof input.protectionTestDate === 'string' && input.protectionTestDate ? { protectionTestOS: os.release() } : {}) })
    settings.setRegistration(enabled && globalShortcut.isRegistered(newShortcut))
    if (typeof input.launchAtLogin === 'boolean') app.setLoginItemSettings({ openAtLogin: input.launchAtLogin, args: ['--login-startup'] })
    if (typeof input.captureProtection === 'boolean') {
      for (const win of [captureWindow, tasksWindow]) if (win && !win.isDestroyed()) win.setContentProtection(input.captureProtection)
    }
    for (const win of [captureWindow, tasksWindow]) if (win && !win.isDestroyed()) win.webContents.send('capture:state', { shortcut: result.shortcut, theme: result.theme })
    syncTray()
    broadcastSettingsChange()
    return settingsView()
  })
  roleHandler('settings:open-folder', 'tasks', async () => {
    const error = await shell.openPath(app.getPath('userData'))
    if (error) throw new AppError('OPEN_FOLDER_FAILED', 'The data folder could not be opened.')
  })
  roleHandler('settings:displays', 'tasks', () => screen.getAllDisplays().map((display, index) => ({ id: display.id, label: `Display ${index + 1}${display.id === screen.getPrimaryDisplay().id ? ' · Primary' : ''}`, primary: display.id === screen.getPrimaryDisplay().id })))
  roleHandler('data:export', 'tasks', async (_event, raw) => backups.exportData(raw))
  roleHandler('data:backup', 'tasks', async () => backups.backupToUserPath())
  roleHandler('data:restore', 'tasks', async () => backups.restoreBackup())
  roleHandler('data:diagnostics', 'tasks', async () => backups.exportDiagnostics())
  ipcMain.on('capture:resize', (event, rawHeight: unknown) => {
    if (!isTrusted(event, 'capture') || typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) return
    const win = captureWindow
    if (!win) return
    const display = displayForCapture()
    const height = Math.round(Math.min(Math.max(88, rawHeight), Math.min(800, display.workArea.height - 24)))
    const current = win.getBounds()
    if (current.height === height) return
    const { x, y, width, height: workHeight } = display.workArea
    const captureWidth = Math.min(CAPTURE_WIDTH, Math.max(378, width - 14))
    win.setBounds({ x: Math.round(x + (width - captureWidth) / 2), y: Math.round(y + workHeight - height - 15), width: captureWidth, height }, false)
  })
  ipcMain.on('windows:open-capture', (event, raw) => {
    if (event.sender !== tasksWindow?.webContents) return
    try {
      const context = raw === undefined ? null : OpenCaptureContextSchema.parse(raw)
      const draft = context && !captureWindow?.isVisible() ? requireStore().prepareCaptureContext(context.categoryId, context.subcategoryId ?? null, context.tags) : null
      if (draft) captureCategory = { categoryId: draft.categoryId, subcategoryId: draft.subcategoryId }
      showCapture()
      if (draft) captureWindow?.webContents.send('capture:state', draft)
    } catch { showCapture() }
  })
  ipcMain.on('items:ready', (event) => {
    if (event.sender !== tasksWindow?.webContents || notesReady) return
    notesReady = true
    tasksWindow.webContents.send('items:view', pendingNotesView)
  })
  ipcMain.on('windows:open-tasks', (event) => { if (event.sender === tasksWindow?.webContents || event.sender === captureWindow?.webContents) showTasks('all') })
  ipcMain.on('windows:open-settings', (event) => { if (event.sender === tasksWindow?.webContents || event.sender === captureWindow?.webContents) showTasks('settings') })
  ipcMain.on('app:quit', (event) => { if (event.sender === tasksWindow?.webContents || event.sender === captureWindow?.webContents) requestQuit() })
  ipcMain.on('capture:ready', (event) => {
    if (event.sender !== captureWindow?.webContents) return
    captureReady = true
    if (pendingCapture) { pendingCapture = false; showCapture() }
  })
  ipcMain.on('app:quit-ready', (event, raw) => {
    if (event.sender !== captureWindow?.webContents || !quitPromptActive || !raw || typeof raw !== 'object') return
    const payload = raw as { saved?: unknown; body?: unknown }
    if (typeof payload.saved !== 'boolean' || typeof payload.body !== 'string' || [...payload.body].length > 50_000) return
    void handleQuitResponse(payload.saved, payload.body)
  })
}

const isLoginLaunch = process.argv.includes('--login-startup')

if (hasSingleInstance) {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--open-notes')) showTasks('all')
    else showCapture()
  })

  app.whenReady().then(() => {
    fs.mkdirSync(app.getPath('userData'), { recursive: true })
    settings.load()
    try {
      const database = databaseNames.map(name => path.join(app.getPath('userData'), name)).find(filename => fs.existsSync(filename))
      store = new Store(database ?? path.join(app.getPath('userData'), 'captured.sqlite'))
    }
    catch (error) { console.error('database-open-failed', messageOf(error)) }
    makeTray()
    registerIpc()
    configureUpdates()
    const registered = settings.get().shortcutEnabled ? registerShortcut() : false
    settings.setRegistration(registered)
    if (store) {
      scheduleRollover()
      powerMonitor.on('resume', scheduleRollover)
    }
    createCaptureWindow()
    screen.on('display-added', placeCapture)
    screen.on('display-removed', placeCapture)
    screen.on('display-metrics-changed', placeCapture)
    if (!isLoginLaunch) {
      if (!settings.get().firstRunComplete) showTasks('settings')
      else showTasks('all')
    }
    if (pendingCapture) { pendingCapture = false; showCapture() }
    syncTray()
  }).catch((error) => {
    dialog.showErrorBox('captured could not start', 'The app could not initialize its local storage. Try restarting captured.')
    console.error('startup-failed', messageOf(error))
  })

  app.on('before-quit', (event) => {
    if (!quitApproved && captureWindow && !captureWindow.isDestroyed() && captureReady) {
      event.preventDefault()
      requestQuit()
      return
    }
    isQuitting = true
    clearTimeout(rolloverTimer)
    globalShortcut.unregisterAll()
    try { store?.close() } catch (error) { console.error('database-close-failed', messageOf(error)) }
  })
  app.on('window-all-closed', () => { /* tray app stays available until explicit Quit */ })
  app.on('activate', () => showTasks('all'))
}
