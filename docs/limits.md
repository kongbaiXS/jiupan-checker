# Limits and details

[← Back to the main page](../README.md)

## Why it stops you and asks

The danger is that two places vouch for each other and both end up deleted.

If you checked a place with “Clear an old drive” and later use it as a reference, the program stops and asks first. It also remembers every single file it said had a copy. Even if you rename such a file or move it to another folder on the same drive, it no longer counts as a copy of anything else.

If you change your mind and decide to keep that place, there are two steps:

1. Click “I won't clear all of it, continue”. This only means that the folder may be used as a reference. The files inside that were said to have a copy still don't count.
2. After the check, those files are listed by folder. Tick the places that will always stay there, then check again. Anything you don't tick still doesn't count. If you tick something and move it away later, you will be asked again.

exFAT and FAT32 drives have no file IDs, so files can only be recognised by size and dates. If a tool such as robocopy copied the created time as well, or the drive was cloned, the program can't tell which of the two is which, and asks you once more.

## What can fool it

1. **The drive is in use during the check.** On FAT32 and exFAT, it can't notice a program that changes a file and then puts the size and dates back as they were, for example an encrypted container that was mounted during the check.
2. **A file is still being written after it was closed.** A very small number of programs keep writing in the background after closing a file, which can slip past the in-use check.
3. **What you plan to clear was moved around.** If you **copy** it or **move it to another drive**, it is seen as new files and may count as a copy. The same happens on exFAT and FAT32 if, within 15 seconds, you use it to replace a file of the same name that you just moved away or deleted. Delete what you plan to delete, and don't move it.
4. **You switched to another PC.** The places you plan to clear are remembered only on this PC. Another one doesn't know about them.
5. **Two memory cards that are clones of each other.** If you use them in turn in the same card reader, they look like one card. Ticking “will stay here” for one also applies to the other.
6. **FAT32 was converted to NTFS.** After using `convert`, every file ID is different, so records kept per file no longer work, and records kept per folder may stop working too. Please make sure yourself that the reference isn't something you plan to clear.
7. **A ticked file was replaced.** On exFAT and FAT32, if it is swapped for another file with the same size, modified time and created time, the program can't tell and still treats it as ticked. Don't put files you plan to clear into a folder you ticked.
8. **Two copies of Windows are installed.** The other system's temporary folders aren't recognised. They are treated as ordinary folders, so files in them may count as copies.

## About copying

9. Copying only writes into a folder the program created itself, and never overwrites existing files. If it stops partway, it leaves a file whose name ends in `.unfinished-copy` (`.未完成` in versions up to 1.1.0). It doesn't count as a copy, and you can delete it.
10. The verification after copying may read from the system's memory instead of the disk itself. After copying important files, it's best to eject the drive safely, plug it back in and check once more.
11. Modified dates before 1970 aren't kept when copying. The contents aren't affected.

## Other things

12. Only file contents are compared, not names, dates, permissions or extra attached data.
13. Files in some places don't count as copies because Windows cleans them up automatically: recycle bins in the reference, and on the system drive the `Windows.old` folder left by an upgrade and the temporary folders (`Temp`, `INetCache`). Temporary folders that were moved to another drive are recognised too, but only the ones your current account uses.
14. If a file smaller than about 1 KB happens to be moved to the cloud in the few seconds between being checked and being opened, a very small download may start.
15. Network locations aren't supported.
