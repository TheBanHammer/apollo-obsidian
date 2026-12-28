import { Modal, Notice, Setting, type App } from 'obsidian'
import type { Plan } from './engine.js'
import type { SavedConflict } from './types.js'

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** A question with a few answers. Closing it is the same as the last one, which changes nothing. */
export function askUser<T extends string>(app: App, title: string, body: string[], answers: { value: T; label: string; tone?: 'cta' | 'warning' }[]) {
  return new Promise<T>(resolve => {
    const modal = new Modal(app)
    let answer = answers[answers.length - 1].value
    modal.setTitle(title)
    for (const line of body) modal.contentEl.createEl('p', { text: line })
    const row = new Setting(modal.contentEl)
    for (const { value, label, tone } of answers) row.addButton(b => {
      b.setButtonText(label).onClick(() => { answer = value; modal.close() })
      if (tone === 'cta') b.setCta()
      if (tone === 'warning') b.buttonEl.addClass('mod-warning')
    })
    modal.onClose = () => resolve(answer)
    modal.open()
  })
}

export function askToJoin(app: App, plan: Plan, where: string) {
  const lines = [
    plan.download && `${count(plan.download, 'note')} will be added here from Apollo.`,
    plan.upload && `${count(plan.upload, 'note')} already in ${where} will be added to Apollo.`,
    plan.same && `${count(plan.same, 'note is', 'notes are')} the same in both.`,
    plan.differ && `${count(plan.differ, 'note has', 'notes have')} the same name in both but different text. Versions that are mostly alike are put together. Otherwise both are kept, and the one from here gets “(from Obsidian)” in its name.`,
  ].filter((line): line is string => !!line)
  return askUser(app, 'Start syncing with Apollo?', lines.length ? lines : ['There are no notes in either place yet.'], [
    { value: 'join', label: 'Start syncing', tone: 'cta' }, { value: 'no', label: 'Not now' },
  ])
}

export const askToDelete = (app: App, n: number) => askUser(app, `Delete ${n} notes from Apollo?`, [
  `${n} notes have gone from this vault since the last sync. If you didn't delete them, put them back.`,
], [
  { value: 'restore', label: 'Put them back', tone: 'cta' }, { value: 'delete', label: 'Delete from Apollo', tone: 'warning' }, { value: 'no', label: 'Not now' },
])

interface Choices {
  list(): Promise<SavedConflict[]>
  title(noteId: string): Promise<string | null>
  open(noteId: string): void
  choose(id: string, keep: 'mine' | 'theirs' | 'both'): Promise<boolean>
}

/** Lines that changed in two places, each with a choice. */
export class ConflictsModal extends Modal {
  constructor(app: App, private choices: Choices) { super(app) }
  onOpen() { this.modalEl.addClass('apollo-conflicts'); void this.draw() }

  private async draw() {
    const { contentEl } = this, list = await this.choices.list()
    contentEl.empty()
    this.setTitle(list.length === 1 ? 'This line changed in two places' : 'Lines that changed in two places')
    if (!list.length) { contentEl.createEl('p', { text: 'Nothing to check.' }); return }
    contentEl.createEl('p', { text: 'Both versions are in the note for now.' })
    for (const conflict of list) {
      const card = contentEl.createDiv({ cls: 'apollo-conflict' })
      const name = await this.choices.title(conflict.note_id)
      card.createEl('a', { text: name ?? 'Deleted note', href: '#' }).addEventListener('click', e => {
        e.preventDefault()
        this.close()
        this.choices.open(conflict.note_id)
      })
      const sides = card.createDiv({ cls: 'apollo-sides' })
      const side = (label: string, text: string, keep: 'mine' | 'theirs', button: string) => {
        const box = sides.createDiv({ cls: 'apollo-side' })
        box.createDiv({ cls: 'apollo-side-name', text: label })
        box.createDiv({ cls: 'apollo-side-text', text: text.replace(/\n$/, '') })
        box.createEl('button', { text: button }).addEventListener('click', () => void this.pick(conflict, keep))
      }
      const them = conflict.by || 'Apollo'
      side(them, conflict.theirs, 'theirs', `Keep ${them}'s`)
      side('This device', conflict.mine, 'mine', 'Keep this one')
      card.createEl('button', { cls: 'mod-muted', text: 'Keep both lines' }).addEventListener('click', () => void this.pick(conflict, 'both'))
    }
  }

  private async pick(conflict: SavedConflict, keep: 'mine' | 'theirs' | 'both') {
    if (!await this.choices.choose(conflict.id, keep)) {
      new Notice('Those lines have changed since. Edit the note, then press Keep both lines here.', 8000)
      return
    }
    await this.draw()
  }
}
