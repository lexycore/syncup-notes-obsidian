# SyncUp Notes

Sync your Obsidian vault with [SyncUp Notes](https://syncup.ru) on desktop, iPhone, iPad, and Android.

## Install or update

1. Open **Settings → Community plugins** in Obsidian. Turn on community plugins if prompted.
2. Select **Browse**, search for [SyncUp Notes](https://obsidian.md/plugins?id=syncup-notes), and select **Install**.
3. Select **Enable** and open the plugin settings.

For updates, open **Settings → Community plugins**, select **Check for updates**, and update **SyncUp Notes**. Repeat on each device where you use the plugin.

## Connect your vault

You need a SyncUp account and an application password from the SyncUp Notes page. Back up your vault before the first sync. Sync works in both directions, including file deletions.

- **Server** — `https://syncup.ru/webdav/`
- **Email** — your SyncUp account email
- **Application password** — the password you created for this device
- **Remote folder** — leave this empty to sync the entire server vault, or enter the folder that corresponds to your local vault

## What syncs

The plugin sends files to SyncUp when Obsidian opens, about two seconds after a save, and once a minute by default. On mobile, keep Obsidian open until sync finishes.

Files in `.obsidian`, `.git`, and `node_modules` stay on the device. Your SyncUp plan sets the maximum file size. Obsidian shows a notice when a file exceeds that limit.

The plugin shares the open note and expanded folders with the SyncUp Notes web page through `.syncup/view.json`. The web page picks up these changes within a few seconds. Obsidian reads changes from the web on the next sync.

## Development

Run `npm ci`, `npm test`, and `npm run build` to build the plugin locally.

GitLab CI publishes the source to [GitHub](https://github.com/lexycore/syncup-notes-obsidian) on updates to `main`. For a new release, update the version in the manifest and package files and add the minimum compatible Obsidian version to `versions.json`. CI creates a GitHub release tagged with the exact manifest version and attaches `main.js`, `manifest.json`, and `styles.css`. Obsidian uses these files for installation and updates.
