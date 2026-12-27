import { normalizePath, Notice, Platform, PluginSettingTab, Setting } from 'obsidian'
import { readAddress } from './api.js'
import { startConnecting, waiting } from './connect.js'
import { askUser } from './dialogs.js'
import type ApolloNotes from './main.js'

const deviceName = () => Platform.isIosApp ? (Platform.isTablet ? 'iPad' : 'iPhone') : Platform.isAndroidApp ? 'Android phone'
  : Platform.isMacOS ? 'Mac' : Platform.isWin ? 'Windows PC' : 'Computer'

export class ApolloSettings extends PluginSettingTab {
  private status: Setting | null = null
  private address: string
  private folder: string
  private name = deviceName()

  constructor(private plugin: ApolloNotes) {
    super(plugin.app, plugin)
    this.address = plugin.saved.address
    this.folder = plugin.saved.folder
  }

  refresh() { if (this.containerEl.isShown()) this.display() }
  showStatus() { this.status?.setName(this.plugin.statusText).setDesc(this.plugin.problem) }

  display() {
    const { containerEl, plugin } = this
    containerEl.empty()
    this.status = null
    if (plugin.connected && plugin.status !== 'disconnected') this.connected()
    else this.disconnected()
  }

  private connected() {
    const { containerEl, plugin } = this
    this.status = new Setting(containerEl).addButton(b => b.setButtonText('Sync now').setCta().onClick(() => void plugin.syncNow()))
    this.showStatus()
    new Setting(containerEl).setName('Synced folder').setDesc(plugin.saved.folder || 'The whole vault')
    new Setting(containerEl).setName('Connected to').setDesc(plugin.saved.address)
      .addButton(b => b.setButtonText('Disconnect').onClick(async () => {
        const answer = await askUser(this.app, 'Disconnect from Apollo?', [
          "Notes stop syncing on this device. They stay in this vault and in Apollo, and changes that weren't sent stay only here.",
        ], [{ value: 'yes', label: 'Disconnect', tone: 'warning' }, { value: 'no', label: 'Cancel' }])
        if (answer === 'yes') { await plugin.disconnect(); this.display() }
      }))
    new Setting(containerEl).setName('Lines that changed in two places').setDesc('Choose which version to keep.')
      .addButton(b => b.setButtonText('Review').onClick(() => plugin.showConflicts()))
    const toggle = (key: 'cursors' | 'tint' | 'marks', name: string, desc: string) => new Setting(containerEl).setName(name).setDesc(desc)
      .addToggle(t => t.setValue(plugin.saved[key]).onChange(async on => { plugin.saved[key] = on; await plugin.saveData(plugin.saved) }))
    toggle('cursors', 'Show other cursors', 'Where your other devices are in a note.')
    toggle('tint', 'Tint new words', "Words from another device are coloured for a few seconds as they're typed.")
    toggle('marks', 'Show changes since last open', 'Marks what changed in a note while it was closed, and what Claude changes.')
    new Setting(containerEl).setName('Rebuild sync data')
      .setDesc('If notes look wrong, this compares every note with Apollo again. It asks before changing anything.')
      .addButton(b => b.setButtonText('Rebuild').onClick(() => void plugin.rebuild()))
  }

  private disconnected() {
    const { containerEl, plugin } = this
    if (plugin.problem) containerEl.createEl('p', { text: plugin.problem, cls: 'mod-warning' })
    new Setting(containerEl).setName('Apollo address').setDesc('Where you open Apollo in a browser.')
      .addText(t => t.setPlaceholder('https://apollo.bssecure.net').setValue(this.address).onChange(v => { this.address = v }))
    new Setting(containerEl).setName('Folder for Apollo notes')
      .setDesc("An empty one is best. Leave it blank to sync the whole vault. Don't use a folder that iCloud, Dropbox or Obsidian Sync also copies to a connected device.")
      .addText(t => t.setPlaceholder('The whole vault').setValue(this.folder).onChange(v => { this.folder = v }))
    new Setting(containerEl).setName('Name for this device').setDesc("How it's listed in Apollo.")
      .addText(t => t.setValue(this.name).onChange(v => { this.name = v }))
    new Setting(containerEl)
      .setDesc('Opens Apollo in your browser, where you allow it. Once connected, your notes are ordinary files here, which other plugins can read.')
      .addButton(b => b.setButtonText('Connect').setCta().onClick(() => void this.connect()))
    if (!waiting(this.app)) return
    let code = ''
    new Setting(containerEl).setName("Obsidian didn't open by itself?").setDesc('Copy the code from the browser and paste it here.')
      .addText(t => t.setPlaceholder('Code').onChange(v => { code = v }))
      .addButton(b => b.setButtonText('Finish').onClick(() => { if (code.trim()) void plugin.finish(code) }))
  }

  private async connect() {
    const address = readAddress(this.address), folder = this.folder.trim()
    if (!address) { new Notice("That isn't an address the plugin can use. It should start with https://"); return }
    if (!this.name.trim()) { new Notice('Give this device a name'); return }
    this.plugin.saved.folder = folder ? normalizePath(folder).replace(/^\/|\/$/g, '') : ''
    await this.plugin.saveData(this.plugin.saved)
    window.open(await startConnecting(this.app, address, this.name.trim()))
    this.display()
  }
}
