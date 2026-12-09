# Live Counter for OBS

![The Live Counter control panel in OBS beside the on-screen counter, showing HALLELUJAH × 37](https://raw.githubusercontent.com/theenactorist/live-counter-for-obs/main/site/img/live-counter-preview.png)

## What this is

Live Counter puts a large number on screen that you count up or down live from inside OBS, for example "Hallelujah" shouted 50 times.

It has three parts, all inside OBS:

- A **control panel** (a dock in OBS). A bar at the top says whether viewers can see the counter (ON AIR, PREVIEW ONLY, HIDDEN or NOT CONNECTED), with Show or Hide beside it. Below it: a big +1, then −1, Undo and Jump to.
- A **transparent overlay** (a Browser Source) that shows the number on screen.
- A small **script**, `counter-hotkeys.lua`, that adds keyboard shortcuts (or Stream Deck buttons) for +1, −1, Undo, Pause/Resume and Show/Hide.

One line installs all three. For the same steps with pictures, open `install-guide/index.html` in the Live Counter folder.

## Requirements

- OBS Studio 31 or newer (tested on OBS 32 and 33).
- macOS, or Windows 10 or 11.
- An internet connection for the one-line install. After that, Live Counter works offline.

## Install

1. Open OBS once, so it saves its settings. Then **quit OBS**. The installer changes OBS settings, so OBS must be closed.
2. Copy the line for your computer from the install page, https://live-counter-for-obs.vercel.app, or from below. Paste it and wait for **Done. Open OBS.**
3. Open OBS. The **Live Counter** panel is there and connected. It opens narrow the first time: drag its edge to make it wider. OBS remembers the size. A short setup in the panel puts the counter in your scene: what it says, how it looks and moves, and which scene. Nothing shows on screen until you start a count.
4. To add the counter to more scenes later, put the scene in **Program**, then on the panel's **Status** tab click **Add overlay to my scene** under **Add the overlay to a scene**. **Run first-time setup again** is at the bottom of Status.

### On a Mac

Open **Terminal** (press Cmd + Space, type Terminal, press Return), paste this line and press Return:

```
curl -fsSL https://live-counter-for-obs.vercel.app/install.sh | bash
```

### On Windows

Open **PowerShell** (press the Windows key, type PowerShell, press Enter), paste this line and press Enter:

```
irm https://live-counter-for-obs.vercel.app/install.ps1 | iex
```

If the install page cannot be reached, use the same installer from the latest GitHub release instead:

- Mac: `curl -fsSL https://github.com/theenactorist/live-counter-for-obs/releases/latest/download/install.sh | bash`
- Windows: `irm https://github.com/theenactorist/live-counter-for-obs/releases/latest/download/install.ps1 | iex`

The installer is plain text you can read first: `installer/mac/install.sh` and `installer/windows/install.ps1` in this folder.

## Install by double-clicking

Download `live-counter-for-obs.zip` from the latest release and unzip it. Quit OBS first, as above.

**On a Mac**, double-click `Install Live Counter.command`. The first time, your Mac blocks it:

1. Your Mac says the file was **Not Opened**. Click **Done**.
2. Open **System Settings → Privacy & Security** and scroll down to **Security**. Click **Open Anyway**. If System Settings was already open and there is no Open Anyway button, quit System Settings and open it again.
3. Click **Open Anyway** again in the box that appears.
4. Use Touch ID or type your Mac password. The installer runs in Terminal. Wait for **Done. Open OBS.**

Your Mac asks only the first time.

**On Windows**, double-click `Install Live Counter.bat`. The first time, Windows may show a warning:

- If it says **Windows protected your PC**, click **More info**, then **Run anyway**.
- If a box called **Open File - Security Warning** asks **Do you want to run this file?**, click **Run**.

If Windows blocks the file and offers no way to run it, use the PowerShell line above instead.

Windows is tested automatically: every release installs the real OBS and Live Counter on a Windows test machine and checks the result. The two warnings above are still to be confirmed on a real Windows PC.

## What the installer changes

- It copies the Live Counter files into one folder inside OBS's own settings folder: `~/Library/Application Support/obs-studio/live-counter/` on a Mac, `%APPDATA%\obs-studio\live-counter\` on Windows. Running it again updates that folder, so the panel and overlay addresses never change.
- It turns on the OBS WebSocket server with authentication on. It keeps your existing password, and makes one only if there is none.
- It saves the connection details for the panel, so you never type the password.
- It adds `counter-hotkeys.lua` to every scene collection, and sets the suggested keys where none are set.
- It adds the **Live Counter** panel (Docks → Custom Browser Docks).

Before it changes an OBS settings file, it saves a copy next to it, named `<file>.live-counter-backup-<date>-<time>`. If anything goes wrong part way, it puts every copy back and says `Nothing was changed: your OBS settings are as they were.` Running it twice never adds a second panel or a second copy of the script.

It never changes which scene shows the overlay: that stays your choice, with one click in the panel.

## Hotkeys

The keys come pre-set, in every scene collection:

| Action | Windows | Mac |
| --- | --- | --- |
| +1 | Ctrl + Alt + = | Ctrl + Option + = |
| −1 | Ctrl + Alt + − | Ctrl + Option + − |
| Undo | Ctrl + Alt + Z | Ctrl + Option + Z |
| Pause / Resume | Ctrl + Alt + P | Ctrl + Option + P |
| Show / Hide overlay | Ctrl + Alt + H | Ctrl + Option + H |

Keys you already set are never changed. To change one: OBS → **Settings → Hotkeys**, scroll to the five entries starting with "Live Counter:", click into a field and press the keys you want.

If a key is also used by another OBS hotkey, pressing it fires both. If that happens, change one of them in **Settings → Hotkeys**.

Include a modifier key in every shortcut. A bare key such as `+` or `-` can fire while you type in another text field in OBS. On a Mac, avoid Cmd + H (it hides OBS) and Cmd + Z (OBS's own Undo).

Keyboard shortcuts need the OBS connection; the installer sets it up. The hotkeys also work through a Stream Deck's OBS integration.

The script, its key assignments and the overlay source are saved in each OBS scene collection. The installer adds the script to every collection that exists when it runs. If you make a new scene collection later, run the installer again, and add the overlay there with **Add overlay to my scene**.

## Daily use

1. Click **Start** on a preset in the **Presets** tab, or set up a one-off count in **Setup** and click **Start counting**.
2. Bring the scene to Program in OBS as usual. The bar at the top of the **Live** tab says **ON AIR** when viewers can see the counter, with **Show** and **Hide** beside it.
3. Count with **+1 / −1 / Undo / Jump to**. At either end of the range the count stops.
4. There are two ways of counting: **Manual** (you press +1) and **Automatic** (it counts by itself at a set speed). In Automatic, use **Start / Pause / Resume / Faster / Slower / Reverse**. Switch between them on the Live tab.
5. When you're done, **Hide** the counter or click **End count**.

While the counter is on air, starting, starting again and ending a count ask first. Off air they happen at once.

The counter has three looks, in **Setup** under **Look**: **Lower third** (the default), **Centre** for the big moment, and **Corner badge** for a long count. Each has a backdrop so the number reads on bright stage video, and each preset keeps its own look.

In **Studio Mode**, a source added to the Program scene goes on air at your next Transition.

Tip: open OBS well before a service. OBS may offer to update itself when it opens; if your team prefers, turn off automatic updates in OBS's settings so nothing changes on a Sunday morning.

## Update

Quit OBS and run the same line again (or double-click the installer in a newer zip). It updates Live Counter in place and keeps your settings, presets and keys.

## Uninstall

Quit OBS, then run the line for your computer, or double-click `Uninstall Live Counter.command` (Mac) or `Uninstall Live Counter.bat` (Windows) in the zip.

On a Mac, in Terminal:

```
curl -fsSL https://live-counter-for-obs.vercel.app/uninstall.sh | bash
```

On Windows, in PowerShell:

```
irm https://live-counter-for-obs.vercel.app/uninstall.ps1 | iex
```

If the install page cannot be reached, use the uninstaller from the latest GitHub release instead:

- Mac: `curl -fsSL https://github.com/theenactorist/live-counter-for-obs/releases/latest/download/uninstall.sh | bash`
- Windows: `irm https://github.com/theenactorist/live-counter-for-obs/releases/latest/download/uninstall.ps1 | iex`

It removes the panel, the hotkey script from every scene collection, and the Live Counter files. It saves copies of the OBS files first, like the installer. Your own keys go with the script: if you install again, the suggested keys come back. The WebSocket server stays on; turn it off in **Tools → WebSocket Server Settings** if nothing else uses it. The **Live Counter Overlay** source stays in your scenes until you delete it.

## If something breaks

- **The installer stops with a message:** it names the fix (for example, quit OBS) and changes nothing. Do what it says, then run it again.
- **No Live Counter panel?** In OBS, open the **Docks** menu and tick **Live Counter**.
- **The dock looks stuck or frozen:** reload it (right-click the dock → Reload, or close and reopen it from Docks). The count is kept.
- **OBS crashes or you have to restart it:** when OBS reopens, the dock restores your last count, paused, so you can check the number before continuing.
- **OBS asks "Are you sure you want to exit?" when quitting:** that is OBS's own exit confirmation, not a Live Counter warning. Your count is already saved, so it is safe to confirm.
- **The bar says NOT CONNECTED:** the panel's buttons still count and the overlay still follows them. The keys, Stream Deck, ON AIR and Add the overlay come back when OBS is connected again. The **Status** tab says what to check.
- **Paste does nothing or says it is blocked:** OBS stops the dock reading the clipboard on some computers. Type the password instead.
- **Something looks wrong (wrong numbers, stuck settings):** open the dock's **Status** tab and use **Reset everything** at the bottom. It asks you to confirm and names what it deletes (settings, presets, sessions and logs on this computer). It cannot be undone, so use it only as a last resort.
- **Still stuck:** click **Copy details for a helper** on the Status tab and send the result to whoever is helping you.

## Install by hand

For advanced use, or a computer where you cannot run the installer. The installer does all of this for you.

Copy the Live Counter folder (`live-counter-for-obs`) onto the streaming computer and put it somewhere permanent, such as Documents. An external drive works if it stays connected. OBS remembers the folder's exact location, so read "If you move or rename the folder" below before moving it later. Then:

1. Double-click `setup.html` in the Live Counter folder. It opens in your web browser and shows the two addresses OBS needs on this computer, each with a Copy button. Keep it open for the next steps.
2. In OBS: **Tools → WebSocket Server Settings**. Tick **Enable WebSocket server** and leave **Enable Authentication** ticked. Note the Server Port (usually 4455). Click **Show Connect Info** and copy the Server Password. Click Apply, then OK.
3. In OBS: **Docks → Custom Browser Docks**. In an empty row, type a name such as "Live Counter" and paste the **Dock URL** from `setup.html`. Click Apply.
4. The new dock opens on the **Live tab** with a **Connect to OBS** card. Check that the Port matches step 2, click **Paste** next to Password, then click **Connect**. If Paste does nothing or says it is blocked, type the password into the field instead. You can also connect from the dock's **Status** tab: open **Connection settings**, click Paste next to Password (or type it), then Save. The Status tab says **All good** once everything is connected.
5. Add the overlay. The easy way: once the dock connects, its first-time setup opens and puts the counter in the scene you pick. Later, or for more scenes, put the scene for the counter in Program, open the dock's **Status** tab and click **Add overlay to my scene** under **Add the overlay to a scene**. It creates the Browser Source with the right settings. The manual way: add a **Browser Source** to your scene using the **Overlay URL** from `setup.html`.
6. In OBS: **Tools → Scripts**, click **+** and choose `counter-hotkeys.lua` from the Live Counter folder. The suggested keys (see Hotkeys above) are set where none are set yet. Repeat this in each scene collection you use.

The dock's Status tab shows a check for each part and puts the fix next to anything that needs one.

## If you move or rename the folder

This applies only to a hand install; the installer's folder never moves. OBS remembers the folder's exact location. After a move or rename, the dock shows a "File not found" page, the overlay goes blank and the hotkeys stop. To fix it:

1. Double-click `setup.html` in the folder's new location.
2. In OBS: **Docks → Custom Browser Docks**. Replace the Live Counter URL with the new **Dock URL** and click Apply.
3. Point the overlay at the new address. With the overlay's scene in Program, open the dock's **Status** tab and click **Fix the overlay**. Or right-click the overlay in Sources, choose **Properties** and paste the new **Overlay URL**.
4. In OBS: **Tools → Scripts**. Remove `counter-hotkeys.lua` with **−**, then add it again from the new folder with **+**. Check **Settings → Hotkeys** and reassign any keys that are missing.

Or quit OBS and run the installer: it points the panel and the script at its own folder and keeps your presets. Then open OBS, and if the panel's **Status** tab says the overlay points at an old copy, click **Fix the overlay** with the overlay's scene in Program.

To be safe, click **Save presets to a file** on the **Presets** tab before you move the folder.

## Moving to another computer

Run the installer on the new computer. For a hand install, copy the Live Counter folder to a permanent place there and repeat **Install by hand** above. The dock and overlay addresses are different on every computer, and `setup.html` always shows the right ones for wherever it is opened.

Presets do not come along by themselves. On the old computer, click **Save presets to a file** in the **Presets** tab. On a Mac it goes to your Downloads folder as `live-counter-presets.json`. Carry that file across, then on the new computer click **Open a file** in the Presets tab and choose it.
