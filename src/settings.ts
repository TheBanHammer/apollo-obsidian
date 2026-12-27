import { normalizePath, Notice, Platform, PluginSettingTab, requireApiVersion, Setting, type SettingDefinitionItem } from 'obsidian'
import { readAddress } from './api.js'
import { startConnecting, waiting } from './connect.js'
import { askUser } from './dialogs.js'
import type ApolloNotes from './main.js'

const deviceName = () => Platform.isIosApp ? (Platform.isTablet ? 'iPad' : 'iPhone') : Platform.isAndroidApp ? 'Android phone'
  : Platform.isMacOS ? 'Mac' : Platform.isWin ? 'Windows PC' : 'Computer'

interface Row { name: string; desc?: string; searchable?: boolean; render?: (row: Setting) => void }

export class ApolloSettings extends PluginSettingTab {
  icon = 'rocket'
  private status: Setting | null = null
  private address: string
  private folder: string
  private name = deviceName()

  constructor(private plugin: ApolloNotes) {
    super(plugin.app, plugin)
    this.address = plugin.saved.address
    this.folder = plugin.saved.folder
  }

  showStatus() { this.status?.setName(this.plugin.statusText).setDesc(this.plugin.problem) }

  /** Obsidian 1.13 and later draw the page from these, and search them. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return this.rows().map(({ render, ...row }) => (render ? { ...row, render: (setting: Setting) => render(setting) } : row))
  }

  /** Earlier versions call this instead. */
  display() { this.draw() }

  refresh() {
    if (requireApiVersion('1.13.0')) this.update()
    else if (this.containerEl.isShown()) this.draw()
  }

  private draw() {
    this.containerEl.empty()
    for (const { name, desc, render } of this.rows()) {
      const setting = new Setting(this.containerEl).setName(name)
      if (desc) setting.setDesc(desc)
      render?.(setting)
    }
  }

  private rows() {
    const { plugin } = this
    return plugin.connected && plugin.status !== 'disconnected' ? this.connected() : this.disconnected()
  }

  private connected(): Row[] {
    const { plugin } = this
    const toggle = (key: 'cursors' | 'tint' | 'marks', name: string, desc: string): Row => ({
      name, desc,
      render: row => { row.addToggle(t => t.setValue(plugin.saved[key]).onChange(async on => { plugin.saved[key] = on; await plugin.saveData(plugin.saved) })) },
    })
    return [
      {
        name: plugin.statusText, desc: plugin.problem, searchable: false,
        render: row => { this.status = row.addButton(b => b.setButtonText('Sync now').setCta().onClick(() => void plugin.syncNow())); this.showStatus() },
      },
      { name: 'Synced folder', desc: plugin.saved.folder || 'The whole vault' },
      {
        name: 'Connected to', desc: plugin.saved.address,
        render: row => { row.addButton(b => b.setButtonText('Disconnect').onClick(async () => {
          const answer = await askUser(this.app, 'Disconnect from Apollo?', [
            "Notes stop syncing on this device. They stay in this vault and in Apollo, and changes that weren't sent stay only here.",
          ], [{ value: 'yes', label: 'Disconnect', tone: 'warning' }, { value: 'no', label: 'Cancel' }])
          if (answer === 'yes') { await plugin.disconnect(); this.refresh() }
        })) },
      },
      {
        name: 'Lines that changed in two places', desc: 'Choose which version to keep.',
        render: row => { row.addButton(b => b.setButtonText('Review').onClick(() => plugin.showConflicts())) },
      },
      toggle('cursors', 'Show other cursors', 'Where your other devices are in a note.'),
      toggle('tint', 'Tint new words', "Words from another device are coloured for a few seconds as they're typed."),
      toggle('marks', 'Show changes since last open', 'Marks what changed in a note while it was closed, and what Claude changes.'),
      {
        name: 'Rebuild sync data', desc: 'If notes look wrong, this compares every note with Apollo again. It asks before changing anything.',
        render: row => { row.addButton(b => b.setButtonText('Rebuild').onClick(() => void plugin.rebuild())) },
      },
    ]
  }

  private disconnected(): Row[] {
    const { plugin } = this, rows: Row[] = []
    if (plugin.problem) rows.push({ name: plugin.problem, searchable: false, render: row => row.nameEl.addClass('apollo-problem') })
    rows.push({
      name: 'Apollo address', desc: 'Where you open Apollo in a browser.',
      render: row => { row.addText(t => t.setPlaceholder('https://apollo.bssecure.net').setValue(this.address).onChange(v => { this.address = v })) },
    }, {
      name: 'Folder for Apollo notes',
      desc: "An empty one is best. Leave it blank to sync the whole vault. Don't use a folder that iCloud, Dropbox or Obsidian Sync also copies to a connected device.",
      render: row => { row.addText(t => t.setPlaceholder('The whole vault').setValue(this.folder).onChange(v => { this.folder = v })) },
    }, {
      name: 'Name for this device', desc: "How it's listed in Apollo.",
      render: row => { row.addText(t => t.setValue(this.name).onChange(v => { this.name = v })) },
    }, {
      name: 'Connect to Apollo',
      desc: 'Opens Apollo in your browser, where you allow it. Once connected, your notes are ordinary files here, which other plugins can read.',
      render: row => { row.addButton(b => b.setButtonText('Connect').setCta().onClick(() => void this.connect())) },
    })
    if (!waiting(this.app)) return rows
    let code = ''
    return [...rows, {
      name: "Obsidian didn't open by itself?", desc: 'Copy the code from the browser and paste it here.',
      render: row => {
        row.addText(t => t.setPlaceholder('Code').onChange(v => { code = v }))
          .addButton(b => b.setButtonText('Finish').onClick(() => { if (code.trim()) void plugin.finish(code) }))
      },
    }]
  }

  private async connect() {
    const address = readAddress(this.address), folder = this.folder.trim()
    if (!address) { new Notice("That isn't an address the plugin can use. It should start with https://"); return }
    if (!this.name.trim()) { new Notice('Give this device a name'); return }
    this.plugin.saved.folder = folder ? normalizePath(folder).replace(/^\/|\/$/g, '') : ''
    await this.plugin.saveData(this.plugin.saved)
    window.open(await startConnecting(this.app, address, this.name.trim()))
    this.refresh()
  }
}
