# Apollo Notes

![Apollo's logo, a rocket](./images/apollo.png)

Keeps a folder in your vault and your notes in [Apollo](https://apollo.bssecure.net) the same, both ways. Apollo is a private, invite-only app, so
**this plugin is only useful if you already have an account on an Apollo server.**

- Edit a note on two devices at once and see each other's cursors and words as they're typed.
- Work without a connection. Changes are merged when it's back, and if the same line changed in two places you choose which to keep.
- See what changed in a note since you last had it open, and put it back if you like.
- Pictures and files in notes come too, up to 20 MB each.

## Set up

1. In Settings › Apollo Notes, check the address and choose a folder. An empty one is best.
2. Press **Connect**. Your browser opens Apollo, where you sign in and press **Allow**.

Don't use a folder that iCloud, Dropbox or Obsidian Sync also copies to another connected device.

## What to know before installing

- **An account is required,** on the Apollo server at the address in settings. There's no sign-up in the plugin.
- **Network use:** the plugin connects only to that address, over HTTPS and a secure WebSocket. It sends the notes in the synced folder, the
  files they show, this device's name, and where your cursor is while a note is open. It has no telemetry or ads, and doesn't update itself.
- **What it can reach:** only the synced folder, and files elsewhere in the vault that notes in it show. Nothing outside the vault.
- **Signing in:** the token for this device is kept in Obsidian's secret storage, not in the vault. It opens your notes and nothing else in
  Apollo. Disconnect a device in Apollo at any time, in Settings › Security.
- Synced notes are ordinary files, which your other plugins can read.

## Develop

Needs Node 22 or later. `npm ci`, then `npm run check`, `npm run lint`, `npm test` and `npm run build`.

The tests need nothing else: `tests/stand-in.ts` stands in for Apollo's server, whose code is private. With a checkout of Apollo that has its
packages installed, `APOLLO=../bh-apollo npm test` runs the same tests on the real server. Do that before a release, and whenever either side of
the connection changes, because it's what shows that the stand-in still behaves like Apollo.

- `RUNS=250 npm test` runs the random sync test for longer.
- `src/engine.ts` syncs notes through their files and knows nothing about Obsidian. `src/live.ts` is live editing, `src/session.ts` one live
  note, `src/editor.ts` what's drawn in the editor, and `src/attachments.ts` pictures. `src/vault.ts` is the only file that touches the vault.
- `src/textDiff.js` is the server's own file. Keep the two the same.
- `tests/fake/obsidian.ts` stands in for Obsidian. It can't show how Obsidian's own editor behaves, so try changes to `vault.ts`, `live.ts` and
  `editor.ts` by hand.

To release: raise `version` in `manifest.json` in a pull request, merge it, then choose Actions › Release › Run workflow. GitHub builds, signs, tags
and releases that version. The rules that protect this repository are in `.github/rulesets`.

To report a security problem, see [SECURITY.md](SECURITY.md).

MIT licence.
