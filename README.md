<div align="center">

# Old Drive Checker

**Before you clear an old drive, find out whether everything on it already exists somewhere else.**

<sub>Windows 11 · No installation · Just extract and run · Works offline</sub>

[Download](#download) · [How to use it](#how-to-use-it) · [Keep in mind](#keep-in-mind) · [FAQ](#faq)

</div>

![A result: of the 67 files on an old drive, 3 are only here](docs/screenshot.png)

- **Looks at contents, not names**: files are recognised even if they were renamed or moved to another folder.
- **Only checks, never deletes**: it doesn't delete, move or change your files. Clearing the drive is up to you.
- **Fills the gaps**: files that exist only on the old drive can be copied out with one click, and the copies are verified.
- **Says so when it isn't sure**: files that are unreadable, in use or online only are listed separately and never count as having a copy.
- **Works the other way round too**: find out which files aren't backed up yet.

## Download

[Download the ZIP](https://github.com/kongbaiXS/jiupan-checker/releases/latest/download/jiupan-checker-win-x64.zip) (about 40 MB) and extract all of it. Nothing else to install.

It includes the official Node.js, which only this program uses and which isn't installed on your system. If you already have Node.js 26.15 or newer, you can also get [the small package without Node.js](https://github.com/kongbaiXS/jiupan-checker/archive/refs/heads/main.zip).

## How to use it

1. Double-click `Old Drive Checker.cmd`. Your browser opens by itself. Keep the black window open: closing it quits the program.
2. Choose “Clear an old drive” or “Check a backup”.
3. Enter the place to check, then the reference, which is where to look for copies. Only pick places you are going to keep.
4. Click “Start checking” and wait for it to finish.

When you are clearing an old drive, these are the possible results:

| Result | What it means | What to do next |
| --- | --- | --- |
| **OK to clear** (green) | Every file has a copy with the same contents in the reference, and each pair was verified | You can clear it |
| **Don't clear it yet** (orange) | Some files are only here | Click “Copy out the files that are only here”, then “Add as a reference and check again” |
| **Couldn't be confirmed** | Some files are unreadable, in use or online only | The page tells you why and what to do |

## Keep in mind

- **Don't use the drive while it is being checked.** If you stop a check, don't use it until you start again either.
- **Don't move around what you plan to clear.** If you copy it, or move it to another drive, the program sees new files and may wrongly count them as copies.
- **Green is only valid for that moment.** If anything changes on either side, check again. Green lasts 60 minutes at most, and also ends when you unplug a drive, the PC sleeps, you restart the program or you start another check.
- **If it says the copies are on the same disk**, you can clear the folder, but don't format or throw away that disk.
- **If the reference is synced automatically**, clearing this side may delete the files there too.
- **It doesn't remember across PCs.** Another PC doesn't know what you plan to clear on this one.
- **For an important drive, wait a while before clearing it, even when it's green.**

A few rare situations can still fool it. They are all listed in [Limits and details](docs/limits.md). Please read that before you clear an important drive.

## FAQ

**How long does a check take?**

It depends on how fast the disks are and how big the files are. Files whose size matches something on the other side are read from start to finish. You can stop partway. As long as you haven't unplugged the drive, what was already read isn't read again.

**Why does it sometimes stop me and ask whether I can use this reference?**

Because you once checked that place with “Clear an old drive”. The danger is that two places vouch for each other and both end up deleted. If you are sure you'll keep it, click “I won't clear all of it, continue”. [More about this](docs/limits.md#why-it-stops-you-and-asks)

**Can it check files in OneDrive?**

Online-only files are never opened and count as “couldn't be confirmed”. To check them, download them to this PC first.

**Can I trust it?**

There are 181 automated tests. On real hardware it was tried with a PC's built-in disk and a FAT32 USB stick: checking, copying back and forth, and pulling the stick out in the middle of reading. It never showed a wrong “OK to clear”.

Not yet tried on real drives: exFAT, online-only files in OneDrive, cloned drives, FAT32 converted to NTFS, unplugging while copying to a drive, and a drive that stays connected but never responds.

**Where are the records kept?**

In `%USERPROFILE%\.jiupan-checker`. Paste that into File Explorer's address bar to open it. It holds file names, folder paths and file fingerprints, but no file contents. To erase the records, close the program and delete that folder. It will then also forget which places you plan to clear.

## Feedback

Questions or suggestions? Open an [issue](https://github.com/kongbaiXS/jiupan-checker/issues).

You are welcome to change it yourself. There are no dependencies. Install [Node.js](https://nodejs.org/en/download) first, and run `npm test` after your changes, which takes a minute or two. `npm run pack` builds the ZIP that includes Node.js.
