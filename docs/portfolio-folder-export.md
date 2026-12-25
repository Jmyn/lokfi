# Automatic export to a folder

Lokfi can save the portfolio exports to a folder after each complete sync. It is off until the user turns it on under **Automatic export** on the Investments page. The files are those of [portfolio-json-export.md](portfolio-json-export.md). Exporting by hand works as before, in every browser.

The folder can be one that a desktop app copies to a cloud drive. Lokfi has no connection to that service. It knows that a file was written on this computer, not whether it was uploaded.

- Export and rules: `apps/web/src/lib/investments/folderExport/folderExport.ts`
- Browser access: `directory.ts` in the same folder
- Reader for a whole folder: `readFolder` in `jsonExport/sampleReader.ts`

## Browsers

| Browser | Automatic export |
| --- | --- |
| Chrome, Edge and similar, on a computer | Yes |
| Brave, on a computer | After the user enables `brave://flags/#file-system-access-api` once and relaunches. Brave turns the feature off by default ([issue](https://github.com/brave/brave-browser/issues/59862)). The setting applies to all websites, and each still has to ask for every file or folder. |
| Firefox, Safari, phones | No. Use Export portfolio. |

The page must be opened over `https` or from `localhost`.

The browser keeps the permission, not Lokfi. It can end when the page is closed or stays in the background. Lokfi then shows **Allow and save**, because a browser only asks after a click. Chromium browsers can offer [Allow on every visit](https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api). After that, saving needs no clicks.

## When it saves

Lokfi syncs when the Investments page opens, on **Sync Now** and on **Full Sync**. While Lokfi is closed, nothing syncs and nothing is saved.

An export needs the snapshot of the latest sync, and the latest sync of every broker must have been complete. A broker that could not even start, for example because its credentials must be saved again, counts as a failed sync. Otherwise the files stay as they are, and the panel says why. Each snapshot is saved once. **Save now** saves it again, for example after answers in the Review tab.

## What it saves

All files of one export come from one read of the database and have the same `exportedAt`. They are written in this order:

1. The history file, if one is due
2. The text file
3. The current JSON file

A new history file is due when:

- the folder has none, or the last one was deleted or replaced
- the codes changed (`idSpace`)
- a month that the current file leaves out differs from the last history file
- the interval has passed: 7 days, or 14 or 30 if the user chooses so
- the user asks with **Save with full history**

So **the newest history file and the newest current file always rebuild everything**. A missed export leaves no gap. If a history file is due but could not be written, the panel names the reason and the months.

## Keeping valid files

- The browser writes to a temporary file and swaps it in when it is complete. After an interruption, the earlier file is still there. Lokfi reads each file back before it counts as saved.
- A name has the UTC date. Lokfi replaces only files that it wrote to this folder on the same day with the same codes. If anything else has the name, such as a file downloaded by hand, Lokfi adds a number: `lokfi-portfolio-2026-12-25 (1).json`. After turning the export off and on again, it no longer knows its earlier files and adds a number too.
- An interruption between the text and the JSON file leaves two files with different times. Both are valid, but they are not a pair. The next export repairs this. If saving stops after the history file, the newest history is later than the newest current file until then.
- Lokfi never deletes old files. The user can, except the newest one of each kind.

## Privacy

The folder and the state are stored in the `settings` table, which is not part of backups. **Turn off** makes Lokfi forget the folder and leaves the files. The permission itself is removed in the site settings of the browser.

When the files get a new kind of information, raise `EXPORT_SCOPE`. Saving then stops until the user has agreed again.

## Reading the folder

`readFolder` needs only a way to list and open files, and nothing remembered from an earlier run.

1. List the folder page by page to the end. Do not search, because the search of a cloud drive can leave out JSON files.
2. Open only names that match `lokfi-portfolio-DATE` or `lokfi-portfolio-history-DATE`, with an optional number, ending in `.json` or `.txt`. Ignore everything else, including backups.
3. Read complete files as bytes. A preview of a large file can be cut, and is then refused. A history of six years can be 6 MB.
4. Check each JSON file: format, version, months, event counts, repeated IDs and hashes. `skipped` lists files that failed, and the others are still used.
5. Order files by `export.exportedAt`, never by the date in the name or of the file. The local date can differ from the name.
6. Take holdings and totals from the newest current file. Rebuild months by their hashes. `gaps` lists months that no file has in their latest version: ask the user for **Save with full history**, and leave these months out until then.
7. If `currentIsBehind` is true, the months are from a later export than the holdings. Report the holdings with their own time, and do not explain them with these events.
8. A text file belongs to the current file only if both times are equal. Then it shows the same data and is ignored. Other text files are separate observations, which can be compared but never added.
