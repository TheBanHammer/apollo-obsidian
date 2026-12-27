import { StateField } from '@codemirror/state'
// As much of Obsidian as the plugin uses, in memory. Vault behaviour follows obsidian.d.ts.
export class TAbstractFile { constructor(public path: string, public parent: TFolder | null) {} get name() { return this.path.split('/').pop()! } }
export class TFolder extends TAbstractFile { children: TAbstractFile[] = [] }
export class TFile extends TAbstractFile {
  stat = { mtime: 0, ctime: 0, size: 0 }; text = ''
  get extension() { return this.name.split('.').pop()! }
}
export const getLinkpath = (link: string) => link.split('#')[0]
export const editorInfoField = StateField.define<any>({ create: () => null, update: v => v })
export const editorLivePreviewField = StateField.define<boolean>({ create: () => true, update: v => v })
export const normalizePath = (p: string) => p.replace(/\/+/g, '/').replace(/^\/|\/$/g, '') || '/'
let clock = 1

export class Vault {
  root = new TFolder('/', null)
  on(event: string, fn: any) { (this.handlers[event] ??= []).push(fn); return {} }
  handlers: Record<string, any[]> = {}
  emit(event: string, ...args: any[]) { for (const fn of this.handlers[event] ?? []) fn(...args) }
  all(folder = this.root): TAbstractFile[] { return folder.children.flatMap(c => [c, ...(c instanceof TFolder ? this.all(c) : [])]) }
  bytes = new Map<string, ArrayBuffer>()
  async createBinary(path: string, bytes: ArrayBuffer) { const f = await this.create(path, ''); f.stat.size = bytes.byteLength; this.bytes.set(path, bytes); return f }
  async readBinary(file: TFile) { return this.bytes.get(file.path)! }
  getResourcePath(file: TFile) { return `app://${file.path}` }
  getRoot() { return this.root }
  getAbstractFileByPath(path: string) { return path === '/' ? this.root : this.all().find(f => f.path === path) ?? null }
  getFileByPath(path: string) { const f = this.getAbstractFileByPath(path); return f instanceof TFile ? f : null }
  getFolderByPath(path: string) { const f = this.getAbstractFileByPath(path); return f instanceof TFolder ? f : null }
  getMarkdownFiles() { return this.all().filter((f): f is TFile => f instanceof TFile && f.extension === 'md') }
  getAllFolders() { return this.all().filter((f): f is TFolder => f instanceof TFolder) }
  private parentOf(path: string) {
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '/', parent = this.getFolderByPath(dir)
    if (!parent) throw new Error(`ENOENT: ${dir}`)
    if (this.getAbstractFileByPath(path)) throw new Error('File already exists.')
    return parent
  }
  private set(file: TFile, text: string) { file.text = text; file.stat = { ...file.stat, mtime: clock++, size: text.length } }
  async create(path: string, text: string) {
    const parent = this.parentOf(path), file = new TFile(path, parent)
    this.set(file, text); parent.children.push(file); this.emit('create', file); return file
  }
  async createFolder(path: string) { const parent = this.parentOf(path), f = new TFolder(path, parent); parent.children.push(f); this.emit('create', f); return f }
  async read(file: TFile) { return file.text }
  async modify(file: TFile, text: string) { this.set(file, text); this.emit('modify', file) }
  async process(file: TFile, fn: (t: string) => string) { const next = fn(file.text); if (next !== file.text) await this.modify(file, next); return next }
  async rename(file: TAbstractFile, to: string) {
    const parent = this.parentOf(to), from = file.path
    file.parent!.children = file.parent!.children.filter(c => c !== file)
    parent.children.push(file); file.parent = parent
    const moved = [file, ...(file instanceof TFolder ? this.all(file) : [])].map(f => ({ f, old: f.path }))
    for (const m of moved) m.f.path = to + m.old.slice(from.length)
    for (const m of moved) this.emit('rename', m.f, m.old)
  }
  async delete(file: TAbstractFile) { file.parent!.children = file.parent!.children.filter(c => c !== file); this.emit('delete', file) }
}

export class MarkdownView {
  mode = 'source'
  constructor(public file: TFile, private vault: Vault) { this.text = file.text }
  text: string
  undo: any[] = []
  editor = {
    getValue: () => this.text,
    offsetToPos: (n: number) => n,
    transaction: ({ changes }: { changes: { from: number; to: number; text: string }[] }) => {
      this.undo.push(changes)
      for (const c of [...changes].reverse()) this.text = this.text.slice(0, c.from) + c.text + this.text.slice(c.to)
    },
  }
  getMode() { return this.mode }
  async save() { await this.vault.modify(this.file, this.text) }
}

export class App {
  vault = new Vault()
  views: MarkdownView[] = []
  secrets = new Map<string, string>()
  local = new Map<string, any>()
  secretStorage = { getSecret: (id: string) => this.secrets.get(id) ?? null, setSecret: (id: string, v: string) => { if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid id'); this.secrets.set(id, v) } }
  fileManager = { trashFile: async (f: TAbstractFile) => { await this.vault.delete(f); return true } }
  fileList: HTMLElement | null = null
  workspace = {
    on: () => ({}),
    getActiveFile: () => null,
    getLeavesOfType: (type: string): any[] => (type === 'file-explorer' && this.fileList ? [{ view: { containerEl: this.fileList } }] : []),
    onLayoutReady: (fn: any) => fn(),
    iterateAllLeaves: (fn: any) => this.views.forEach(view => fn({ view })),
    openLinkText: async () => {},
  }
  metadataCache = { getFirstLinkpathDest: (link: string) => this.vault.all().find((f): f is TFile => f instanceof TFile && (f.path === link || f.name === link)) ?? null }
  loadLocalStorage(k: string) { return this.local.get(k) ?? null }
  saveLocalStorage(k: string, v: any) { this.local.set(k, v) }
}

export const notices: string[] = []
export class Notice { constructor(message: string) { notices.push(message) } }
export const Platform = { isMobile: false }
export const net = { request: async (_: any): Promise<{ status: number; text: string }> => { throw new Error('offline') } }
export const requestUrl = (r: any) => net.request(r)

// Dialogs answer themselves with whatever is next in `answers`.
export const answers: string[] = []
export const asked: { title: string; body: string[] }[] = []
const element = (): any => ({ createEl: (_: string, o: any) => { asked.at(-1)?.body.push(o?.text); return element() }, addClass() {}, setText(t: string) { this.text = t }, setAttr() {} })
export class Modal {
  contentEl = element(); modalEl = element(); buttons: any[] = []
  onClose = () => {}
  setTitle(title: string) { asked.push({ title, body: [] }); current = this }
  open() { const label = answers.shift(); queueMicrotask(() => { this.buttons.find(b => b.label === label)?.click(); if (label === undefined) this.close() }) }
  close() { this.onClose() }
}
let current: Modal
export const version = { is: '1.13.0' }
export const requireApiVersion = (v: string) => version.is.localeCompare(v, undefined, { numeric: true }) >= 0
export class Setting {
  shown: any = { fields: [] }; nameEl = element()
  constructor(page?: any) { page?.rows?.push(this) }
  setName(name: string) { this.shown.name = name; return this }
  setDesc(desc: string) { this.shown.desc = desc; return this }
  addText(fn: any) { return this.field(fn) }
  addToggle(fn: any) { return this.field(fn) }
  private field(fn: any) {
    const f: any = { setPlaceholder: () => f, setValue: (v: any) => { f.value = v; return f }, onChange: (g: any) => { f.change = g; return f } }
    fn(f); this.shown.fields.push(f); return this
  }
  addButton(fn: any) {
    const b: any = { buttonEl: { addClass() {} }, setCta: () => b, setButtonText: (l: string) => { b.label = l; return b }, onClick: (f: any) => { b.click = f; return b } }
    fn(b); (this.shown.fields as any[]).push(b); current?.buttons.push(b); return this
  }
}
export class PluginSettingTab {
  containerEl: any = { rows: [], isShown: () => true, empty() { this.rows = [] } }
  constructor(public app: App) {}
  /** As Obsidian 1.13 draws a page. */
  update() {
    this.containerEl.empty()
    for (const d of (this as any).getSettingDefinitions()) {
      const row = new Setting(this.containerEl).setName(d.name).setDesc(d.desc)
      d.render?.(row)
    }
  }
}
export class Plugin {
  constructor(public app: App, public data: any = null) {}
  protocol: any; commands: any[] = []; fakeBar = element()
  async loadData() { return this.data } async saveData(d: any) { this.data = structuredClone(d) }
  addSettingTab() {} addRibbonIcon() {} registerEvent() {} registerDomEvent() {} registerInterval() {} registerEditorExtension() {} registerMarkdownPostProcessor() {}
  addCommand(c: any) { this.commands.push(c) }
  addStatusBarItem() { return this.fakeBar }
  registerObsidianProtocolHandler(_: string, fn: any) { this.protocol = fn }
}
