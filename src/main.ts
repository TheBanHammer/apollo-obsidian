import type { EditorState } from '@codemirror/state'
import { editorInfoField, editorLivePreviewField, Notice, Platform, Plugin, type TAbstractFile, type TFile } from 'obsidian'
import { apolloApi, ask, ApolloError, giveUp } from './api.js'
import { APOLLO_FILE, Attachments, keptAt } from './attachments.js'
import { changesBetween } from './changes.js'
import { finishConnecting } from './connect.js'
import { askToDelete, askToJoin, ConflictsModal } from './dialogs.js'
import { colourOf, liveEditor, type EditorPane } from './editor.js'
import { Engine, FolderMissing, KeptChanging, type Options } from './engine.js'
import { LiveNotes } from './live.js'
import { ApolloSettings } from './settings.js'
import type { SavedConflict } from './types.js'
import { LocalStore } from './store.js'
import { isNote, VaultFiles } from './vault.js'

export type Status = 'off' | 'syncing' | 'synced' | 'waiting' | 'offline' | 'paused' | 'disconnected' | 'problem'
interface Saved { address: string; folder: string; cursors: boolean; tint: boolean; marks: boolean }

const AFTER_EDIT = 2_000
const EVERY = 10_000
const EVERY_HIDDEN = 60_000
const ASLEEP = 10_000

export default class ApolloNotes extends Plugin {
  saved: Saved = { address: 'https://apollo.bssecure.net', folder: 'Apollo', cursors: true, tint: true, marks: true }
  status: Status = 'off'
  problem = ''
  toCheck = 0
  private engine: Engine | null = null
  private files: VaultFiles | null = null
  private store: LocalStore | null = null
  private live: LiveNotes | null = null
  private attachments: Attachments | null = null
  private filesSeen = -1 // The engine's revision when attachments were last looked at.
  private panes = new Set<EditorPane>()
  private conflicts: SavedConflict[] = []
  private dotted = new Map<string, string>() // Files someone else is on, and their colour.
  private lists = new WeakSet<HTMLElement>()
  private listChanged = new MutationObserver(() => this.paintDots())
  private timer = 0
  private lastRound = 0
  private busy: Promise<void> | null = null
  private asking = false
  private paused = false // The user said Not now. Only pressing Sync carries on.
  private bar: HTMLElement | null = null
  private tab!: ApolloSettings

  async onload() {
    const saved = await this.loadData() as Partial<Saved> | null
    Object.assign(this.saved, saved, saved?.address ? {} : { address: this.saved.address })
    this.tab = new ApolloSettings(this)
    this.addSettingTab(this.tab)
    this.registerObsidianProtocolHandler('apollo', params => void this.finish(params.code ?? '', params.state ?? ''))
    this.addCommand({ id: 'sync', name: 'Sync now', callback: () => void this.syncNow() })
    this.addCommand({ id: 'conflicts', name: 'Review lines that changed in two places', callback: () => this.showConflicts() })
    this.addCommand({
      id: 'open-in-apollo', name: 'Open this note in Apollo',
      checkCallback: checking => {
        const path = this.syncedPath(this.app.workspace.getActiveFile())
        if (path === null || !this.engine) return false
        if (!checking) void this.engine.noteAt(path).then(id => { if (id) window.open(`${this.saved.address}/notes/${id}`) })
        return true
      },
    })
    this.registerEditorExtension(liveEditor({
      looks: () => this.saved,
      file: state => this.fileIn(state),
      path: state => this.syncedPath(this.fileIn(state)),
      opened: pane => { this.panes.add(pane); this.live?.refresh(); void this.showCards(pane) },
      closed: pane => { this.panes.delete(pane); this.live?.closing(pane) },
      edited: (pane, changes, whole) => this.live?.edited(pane, changes, whole),
      moved: () => this.live?.moved(),
      choose: (conflict, keep) => this.choose(conflict, keep),
      livePreview: state => state.field(editorLivePreviewField, false) ?? false,
      picture: id => this.picture(id),
    }))
    // Apollo's own pictures, when reading. Obsidian can't find them, so it leaves either of these.
    this.registerMarkdownPostProcessor(shown => {
      for (const found of Array.from(shown.querySelectorAll<HTMLElement>('img, .internal-embed'))) {
        const id = APOLLO_FILE.exec(found.getAttribute('src') ?? '')?.[1], src = id && this.picture(id)
        if (!src) continue
        found.replaceWith(createEl('img', { attr: { src, alt: found.getAttribute('alt') ?? '' } }))
      }
    })
    this.addRibbonIcon('refresh-cw', 'Sync with Apollo', () => void this.syncNow())
    if (!Platform.isMobile) {
      this.bar = this.addStatusBarItem()
      this.bar.addClass('mod-clickable')
      this.registerDomEvent(this.bar, 'click', () => (this.toCheck ? this.showConflicts() : void this.syncNow()))
    }
    this.show('off')

    // Before this, Obsidian says every file in the vault was just created.
    this.app.workspace.onLayoutReady(() => {
      const changed = (file: TAbstractFile) => { 
        const path = this.files?.inside(file.path) ?? null
        // Saving a live note isn't news: Apollo already has it.
        if (isNote(file) && path !== null && !this.live?.isLive(path)) this.soon()
        else if (!isNote(file)) this.filesSeen = -1 // A picture, which a note may show.
      }
      this.registerEvent(this.app.vault.on('create', changed))
      this.registerEvent(this.app.vault.on('modify', changed))
      this.registerEvent(this.app.vault.on('delete', changed))
      this.registerEvent(this.app.vault.on('rename', (file, old) => {
        const from = this.files?.inside(old) ?? null, to = this.files?.inside(file.path) ?? null
        if (from !== null && to !== null && !this.files!.wasOurs(old, file.path)) this.engine!.renamed(from, to)
        if (from !== null || to !== null) this.soon()
      }))
      const back = () => { this.live?.wake(); this.soon(0) }
      this.registerDomEvent(window, 'focus', back)
      this.registerDomEvent(window, 'online', back)
      // Phones say this rather than 'focus', and stop everything soon after an app is left.
      let left = 0
      const page = activeDocument // The main window's.
      this.registerDomEvent(page, 'visibilitychange', () => {
        if (page.hidden) { left = Date.now(); this.soon(0); return }
        if (left && Date.now() - left > ASLEEP) { giveUp(); this.live?.restart(); void this.busy?.then(() => this.soon(0)) }
        back()
      })
      this.registerEvent(this.app.workspace.on('layout-change', () => { this.live?.refresh(); this.paintDots() }))
      this.registerEvent(this.app.workspace.on('active-leaf-change', () => { this.live?.refresh(); this.live?.moved() }))
      this.registerInterval(window.setInterval(() => {
        if (Date.now() - this.lastRound >= (activeDocument.hidden ? EVERY_HIDDEN : EVERY)) this.soon(0)
      }, 2_000))
      this.start()
    })
  }

  onunload() {
    window.clearTimeout(this.timer)
    this.listChanged.disconnect()
    this.dotted.clear()
    this.paintDots()
    const { live, store } = this
    this.live = null
    void (live?.close() ?? Promise.resolve()).finally(() => store?.close())
  }

  // ---- Being connected

  /** A name for this vault on this device, that isn't in the vault. */
  private get key() {
    let key = this.app.loadLocalStorage('apollo-key') as string | null
    if (!key) this.app.saveLocalStorage('apollo-key', key = crypto.randomUUID())
    return key
  }
  private get secretId() { return `apollo-notes-${this.key}` }
  get token() { return this.app.secretStorage.getSecret(this.secretId) || null }
  get connected() { return !!this.token && !!this.saved.address }

  private start() {
    if (!this.connected) { this.show('off'); return }
    this.store ??= new LocalStore(`apollo-notes-${this.key}`)
    this.files = new VaultFiles(this.app, this.saved.folder)
    this.engine = new Engine(apolloApi(this.saved.address, this.token!), this.files, this.store, message => new Notice(message, 10_000))
    this.attachments = new Attachments(apolloApi(this.saved.address, this.token!), this.files, message => new Notice(message, 10_000))
    this.filesSeen = -1
    this.paused = false
    this.soon(0)
    this.goLive()
  }

  private goLive() {
    const { engine, files } = this
    if (!engine || !files) return
    this.live = new LiveNotes(this.saved.address, this.token!, {
      panes: () => this.panes,
      goLive: (path, start) => engine.goLive(path, start),
      keepLive: (id, state) => engine.keepLive(id, state),
      leaveLive: (id, state, text) => engine.leaveLive(id, state, text),
      saveFile: path => files.save(path),
      // Whatever is running may have fetched too early.
      round: async () => { await this.busy; if (!this.paused) await this.round() },
      soon: ms => this.soon(ms),
      changed: () => { this.show(this.status, this.problem); void this.showDots() },
      signedOut: () => this.signedOut(),
    })
    this.live.difference = changesBetween
  }
  private signedOut() {
    this.show('disconnected', 'This device was disconnected in Apollo. Connect it again in Settings › Apollo Notes. Your notes are still here.')
  }

  // ---- What's in the editor

  private fileIn(state: EditorState): TFile | null { return state.field(editorInfoField, false)?.file ?? null }
  private syncedPath(file: TFile | null) { return file && file.extension === 'md' ? this.files?.inside(file.path) ?? null : null }

  /** An address to draw one of Apollo's pictures from. */
  private picture(id: string) {
    const file = this.attachments?.known.get(id)
    return file ? this.files?.picture(keptAt(file)) ?? null : null
  }

  private async showCards(only?: EditorPane) {
    if (!this.engine) return
    for (const pane of only ? [only] : [...this.panes]) {
      const path = pane.path(), id = path === null ? null : await this.engine.noteAt(path)
      pane.conflicts(id ? this.conflicts.filter(c => c.note_id === id) : [])
    }
  }

  /** Settles a conflict, and gives back a way to undo that. Null if it couldn't be. */
  private async choose(conflict: SavedConflict, keep: 'mine' | 'theirs' | 'both') {
    const { engine, files } = this
    if (!engine || !files) return null
    await files.saveOpenNotes()
    const path = await engine.pathOf(conflict.note_id), before = path === null ? null : await files.read(path)
    if (!await engine.choose(conflict.id, keep)) {
      new Notice('Those lines have changed since. Edit the note, then press Keep both lines.', 8_000)
      return null
    }
    await this.countConflicts()
    this.soon(0)
    const after = path === null ? null : await files.read(path)
    return async () => {
      if (before === null || after === null) return false
      await files.saveOpenNotes()
      const undone = await engine.unchoose(conflict, before, after)
      if (!undone) new Notice('The note has changed since, so that can\'t be undone here.', 8_000)
      await this.countConflicts()
      this.soon(0)
      return undone
    }
  }
  private async countConflicts() {
    this.conflicts = await this.engine?.conflicts() ?? []
    this.toCheck = this.conflicts.length
    this.show(this.status, this.problem)
    await this.showCards()
  }

  /** A dot in the file list on each note someone else is on. */
  private async showDots() {
    const { engine, files, live } = this, dotted = new Map<string, string>()
    if (engine && files && live) for (const [id, [who]] of live.others()) {
      const path = await engine.pathOf(id)
      if (path !== null) dotted.set(files.full(path), colourOf(who.kind, who.name))
    }
    if (live !== this.live) return
    this.dotted = dotted
    this.paintDots()
  }
  /** Obsidian makes and reuses the rows of that list as it scrolls, so this runs again whenever they change. */
  private paintDots() {
    for (const { view: { containerEl: list } } of this.app.workspace.getLeavesOfType('file-explorer')) {
      if (this.dotted.size && !this.lists.has(list)) {
        this.lists.add(list)
        this.listChanged.observe(list, { childList: true, subtree: true, attributeFilter: ['data-path'] })
      }
      for (const row of Array.from(list.querySelectorAll<HTMLElement>('.nav-file-title'))) {
        const colour = this.dotted.get(row.dataset.path ?? ''), want = colour ? `apollo-${colour}` : ''
        if ((row.dataset.apolloDot ?? '') === want) continue
        if (row.dataset.apolloDot) row.classList.remove('apollo-dot', row.dataset.apolloDot)
        if (want) { row.classList.add('apollo-dot', want); row.dataset.apolloDot = want } else delete row.dataset.apolloDot
      }
    }
  }

  async finish(code: string, state?: string) {
    try {
      const { token, address } = await finishConnecting(this.app, code, state)
      await this.disconnect(false)
      this.app.secretStorage.setSecret(this.secretId, token)
      this.saved.address = address
      await this.saveData(this.saved)
      if (this.saved.folder && !this.app.vault.getAbstractFileByPath(this.saved.folder)) await this.app.vault.createFolder(this.saved.folder)
      new Notice('Connected to Apollo')
      this.start()
    } catch (err) {
      new Notice((err as Error).message, 8_000)
    }
    this.tab.refresh()
  }

  /** Stops syncing and forgets this device's records. The notes stay in both places. */
  async disconnect(tell = true) {
    const { token, engine, live } = this
    this.live = null
    await live?.close()
    this.engine = null
    this.attachments = null
    this.files = null
    window.clearTimeout(this.timer)
    await this.busy
    if (engine) await engine.forget()
    else await (this.store ??= new LocalStore(`apollo-notes-${this.key}`)).clear()
    this.app.secretStorage.setSecret(this.secretId, '')
    this.toCheck = 0
    this.show('off')
    if (tell && token) await ask(this.saved.address, 'DELETE', '/device', { token }).catch(() => {})
  }

  async rebuild() {
    const { engine, live } = this
    if (!engine) return
    this.live = null
    await live?.close()
    await this.busy
    await engine.forget()
    await this.syncNow()
    this.goLive()
  }

  // ---- Rounds

  private soon(delay = AFTER_EDIT) {
    if (!this.engine || this.paused || this.status === 'disconnected') return
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => void this.round(), delay)
  }

  async syncNow() {
    if (!this.connected) { new Notice('Connect to Apollo in Settings › Apollo Notes first'); return }
    this.paused = false
    if (this.status === 'disconnected') { new Notice(this.problem, 8_000); return }
    await this.round()
    if (this.status === 'synced') new Notice('Synced with Apollo')
    else if (this.problem) new Notice(this.problem, 8_000)
  }

  private round(options: Options = {}): Promise<void> {
    if (this.busy) return this.busy
    this.busy = this.run(options).finally(() => { this.busy = null; this.lastRound = Date.now() })
    return this.busy
  }

  private async run(options: Options) {
    const { engine, files } = this
    if (!engine || !files || this.asking) return
    if (this.status !== 'synced') this.show('syncing') // Not every few seconds while all is well.
    try {
      await files.saveOpenNotes()
      let outcome = await engine.round(options)
      while (outcome.kind !== 'synced') {
        this.asking = true
        this.show('waiting')
        const answer = outcome.kind === 'join'
          ? await askToJoin(this.app, outcome.plan, this.saved.folder ? `“${this.saved.folder}”` : 'this vault')
          : await askToDelete(this.app, outcome.count)
        this.asking = false
        if (engine !== this.engine) return
        if (answer === 'no') { this.paused = true; this.show('paused'); return }
        this.show('syncing')
        outcome = await engine.round(answer === 'join' ? { join: true } : { deletions: answer })
      }
      if (engine !== this.engine) return
      await this.countConflicts()
      this.show('synced')
      this.live?.refresh()
      void this.syncFiles()
    } catch (err) {
      if (engine !== this.engine) return
      if (err instanceof ApolloError && err.status === 401) this.signedOut()
      else if (err instanceof KeptChanging) { this.show('synced'); this.soon() }
      else if (err instanceof ApolloError && err.status === undefined) this.show('offline', "Can't reach Apollo. Your changes are kept here and sent when it's back.")
      else if (err instanceof FolderMissing) this.show('problem', `The folder “${this.saved.folder}” isn't in this vault, so nothing was synced.`)
      else {
        console.error('Apollo Notes:', err)
        this.show('problem', `Couldn't sync: ${(err as Error).message}`)
      }
    } finally { this.asking = false }
  }

  private syncingFiles = false
  /** Pictures and other files, after the notes that show them. */
  private async syncFiles() {
    const { engine, attachments } = this
    if (!engine || !attachments || this.syncingFiles || this.filesSeen === engine.revision) return
    this.syncingFiles = true
    const seen = engine.revision
    this.filesSeen = seen
    try {
      await attachments.sync(await engine.bodies(), () => engine !== this.engine)
    } catch (err) {
      this.filesSeen = -1 // Tried again after the next round.
      if (!(err instanceof ApolloError)) console.error('Apollo Notes: could not sync files', err)
    } finally { this.syncingFiles = false }
  }

  // ---- What it shows

  get statusText() {
    const texts: Record<Status, string> = {
      off: 'not connected', syncing: 'syncing', synced: 'synced', waiting: 'needs an answer', offline: 'offline', paused: 'paused',
      disconnected: 'disconnected', problem: "couldn't sync",
    }
    if (this.live?.connected) texts.synced = 'live'
    const lines = this.toCheck && this.status !== 'off' ? `, ${this.toCheck} ${this.toCheck === 1 ? 'line' : 'lines'} to check` : ''
    return `Apollo: ${texts[this.status]}${lines}`
  }

  private show(status: Status, problem = '') {
    this.status = status
    this.problem = problem
    if (this.bar) {
      this.bar.setText(this.statusText)
      this.bar.setAttr('aria-label', problem || (this.toCheck ? 'Review lines that changed in two places' : 'Sync now'))
      this.bar.setAttr('data-tooltip-position', 'top')
    }
    this.tab?.showStatus()
  }

  showConflicts() {
    const { engine, files } = this
    if (!engine || !files) return
    new ConflictsModal(this.app, {
      list: () => engine.conflicts(),
      title: async id => (await engine.pathOf(id))?.replace(/\.md$/, '') ?? null,
      open: id => void engine.pathOf(id).then(async path => { if (path) await this.app.workspace.openLinkText(files.full(path), '') }),
      choose: async (id, keep) => {
        const conflict = this.conflicts.find(c => c.id === id)
        return !conflict || !!await this.choose(conflict, keep)
      },
    }).open()
  }
}
