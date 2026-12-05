<!--
Release notes for 0.4.0, a draft. Paste everything below the line into the
GitHub Release body. Replace <install page> with the install page address
once it is live, and check the version numbers.

Assets to attach (made by `npm run release:assets`):
  live-counter-for-obs-0.4.0.zip   the versioned zip
  live-counter-for-obs.zip          the same zip; the install commands download this one
  live-counter-preview.png          the image at the top of these notes
  install.sh, uninstall.sh          from installer/mac/
  install.ps1, uninstall.ps1        from installer/windows/
-->

---

![The Live Counter control panel in OBS beside the on-screen counter, showing HALLELUJAH × 37](https://github.com/theenactorist/live-counter-for-obs/releases/download/v0.4.0/live-counter-preview.png)

Live Counter puts a big number on your stream that you count live from inside OBS. This version installs itself: quit OBS, paste one line, open OBS, and the control panel is there and connected.

## What's new

- **One-line install.** Paste one command into Terminal (Mac) or PowerShell (Windows). It adds the control panel, connects it to OBS, loads the hotkey script in every scene collection and sets the suggested keys.
- **Keys come pre-set.** Ctrl + Option on a Mac, Ctrl + Alt on Windows, with = − Z P H for +1, −1, Undo, Pause/Resume and Show/Hide. Keys you already set are never changed.
- **One click for the overlay.** Put the scene you want in Program, then click **Add overlay to my scene** in the panel's Status tab.
- **Safe to run again.** Running the same line again updates Live Counter in place. It never adds a second panel or a second copy of the script.
- **Backups first.** Before it changes an OBS settings file, the installer saves a copy next to it.
- **Clearer panel.** Plainer wording, and notes that need you to act now stand out.

## Before you start

- OBS Studio 31 or newer, on a Mac or a Windows PC.
- Open OBS once, then quit it. The installer waits for OBS to be closed.
- Tested on a Mac with OBS 33. Windows has been tested by script; if something looks wrong there, open an issue on this repo.

## Install

Go to **<install page>** and copy the line for your computer. Or:

- **Mac**, in Terminal: `curl -fsSL <install page>/install.sh | bash`
- **Windows**, in PowerShell: `irm <install page>/install.ps1 | iex`

Prefer double-clicking? Download `live-counter-for-obs-0.4.0.zip` below, unzip it, and double-click `Install Live Counter.command` (Mac) or `Install Live Counter.bat` (Windows). The install page shows how to get past the one-time security prompt.

Already on 0.3.0? Run the same line. It moves your panel to the installed copy and keeps your presets.

## Good to know

- **A key used twice fires both.** If a suggested key is already used by another OBS hotkey, change one of them in **Settings → Hotkeys**.
- **Uninstall resets your keys.** Installing again after an uninstall brings back the suggested keys, not your own.
- **Studio Mode.** A source added to the Program scene goes on air at your next Transition.
- **Paste can be blocked inside OBS.** If Paste does nothing in the panel, type the text instead.

## Need help?

Open the panel's **Status** tab. It says **All good**, or names each thing to check with its fix next to it. Still stuck? Click **Copy details for someone helping you** and send the result to whoever is helping you.
