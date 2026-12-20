# Props Studio

Draw a process as swimlanes, say who is **R**esponsible, **A**ccountable, **C**onsulted and **I**nformed for each step, and keep all of it in one plain JSON file per process.

It is a web app (React + [React Flow](https://reactflow.dev)). There is no server: it runs in the browser, and the files live where you choose.

## Download

**[Download the newest release](https://github.com/irisvandejevedds-ops/props-studio/releases/latest)** and take `props-studio.html` from its files. (Releases up to 2.0.0, from when the app was called Process RACI Studio, name the file `process-raci-studio.html`.) · [All releases](https://github.com/irisvandejevedds-ops/props-studio/releases)

The whole app in one file of about 950 KB. Double-click it and it opens in your browser: nothing to install, no server, and no internet connection needed. Your processes are not sent anywhere unless you connect a GitHub repository. The only thing the page fetches when you are online is its font, from Google Fonts; if that is blocked, your system font is used.

1. Open it in **Chrome or Edge** if you can. They can keep your processes as real files in a folder on your computer. Firefox and Safari work too, but keep processes in the browser only.
2. The first visit opens a sample process. Start your own from the file list (*New*).
3. Choose where your work is kept under *Keep files in*: this browser, a folder on this computer, or a GitHub repository. Some work laptops are set to clear browser data when the browser closes; if yours is, pick a folder, or use *Export* to save a file. The app also keeps a dated backup of every process you change ([Backups](#older-copies-and-backups)).
4. To update, download the new file and open it. In Chrome, every copy of the page opened from disk shares the same browser storage (tested), so work kept in the browser is still there. A folder is untouched either way.
5. To have it in its own window with an icon of its own, [install it as an app](#install-as-an-app).

## Try it

    npm install
    npm run build
    python3 -m http.server 8000 -d dist      # or any static file server

Open <http://localhost:8000> in Chrome or Edge. The first visit opens a sample invoice-approval process.

### Portable version

[`portable/props-studio.html`](portable/props-studio.html) is the whole app in one file: nothing to install and no server. The [Download](#download) link above always gives the newest release; this copy in the repository is the same file (open it on GitHub and press *Download raw file*). Double-click what you downloaded. It opens in Chrome or Edge (folders on your computer work there too) and in Firefox or Safari (without folders). It needs no internet connection and uses your system font when offline. Your work is kept in the browser or in a folder you choose, as usual.

The file is generated from the code. After changing the code run `npm run build:portable` and commit the new file.

### Install as an app

Chrome and Edge can install a page as an app: its own window, no address bar, an icon in the start menu or dock. They only offer that for a page that comes from a web address, not from a file, so run the small local server that comes with the repository (it needs Node, which `npm install` already needs):

    node serve.mjs            # serves portable/ on http://127.0.0.1:8790/ ; another port: node serve.mjs 9000

Open <http://127.0.0.1:8790/props-studio.html> and choose *Install* in the address bar or the browser's menu. The server listens on this computer only. The page keeps a copy of itself (a service worker), so the installed window also opens when the server is not running, and each launch fetches a fresh copy for the next one. Your work is kept the same way as always: in the browser, or in a folder you choose. The page at that address and the file opened from disk are different places to the browser, so work kept *in the browser* does not carry over from one to the other; a folder or a GitHub repository does.

| Command | What it does |
| --- | --- |
| `npm run build` | Bundles `src/` into `dist/` (`index.html`, `app.js`, `app.css`, and the install files from `src/pwa/`). |
| `npm run build:portable` | Also writes `portable/props-studio.html`, the whole app in one file, with the install files (`manifest.webmanifest`, `sw.js`, two icons) beside it. |
| `npm run typecheck` | TypeScript check. |
| `npm run test:unit` | Unit tests for the model, codecs, validation and storage (`node:test`). |
| `npm test` | Typecheck + unit tests. |
| `npm run test:e2e` | Browser click-through tests. Needs Python with `playwright` and `jsonschema`, and Chromium. Set `CHROME=/path/to/chromium` if Playwright has no browser of its own; name sections to run only those, for example `python3 test/e2e.py core phone`. |

## What it does

**Draw**
- Swimlanes you can reorder and colour, with steps of six kinds: start, task, decision, end, document (a record the process makes or uses) and process (a step that stands for another process).
- Drag a step to move it; drop it into another lane to hand it to that lane.
- Drag from the dots on a step's edge to another step to link them. Let go over empty space to create a new step there. Double-click empty space to add one.
- Link labels and conditions ("Yes", "amount over 1000"), reverse a link, straight, curved or stepped lines. The stepped lines run at right angles round the blocks and keep apart from each other and from the blocks. Drag a corner or a stretch of a line to shape it by hand, or drag one of its ends onto another step to rewire it; *Trace this line automatically* in its right-click menu hands it back. Tidy traces every line afresh.
- **Looks and the legend.** Each block can be drawn as a box, a subprocess, a diamond, a rounded terminator, a document, a database or a note, in one of eight colours or one of your own (*Details*, *Style*). Every process has a legend that says what the shapes and colours mean; new ones start with a ready-made key. Edit it from the legend on the diagram or with `Ctrl K`, *Edit the legend*: drag an entry onto the diagram to add a block of that kind, click one to apply it to what is selected, and tick *grow* so blocks of that kind widen to show their whole name. The legend can be hidden per process.
- **Frames.** Select some steps and press `Ctrl G` (or *Group them*) to draw a named frame round them. Dragging the frame carries its steps along; *Ungroup* (`Ctrl Shift G`) takes the frame away and leaves the steps where they are.
- **Block text.** The text on the blocks is fitted to each process: the largest size that lets nearly every block show its whole name. Settings can set it by hand instead.
- **Block keys.** Every block and line gets a short key (`B14`, `L7`, or `02-B14` for a numbered page of a Visio set) that is given once, kept in the file and never reused, so a comment or an email can point at "B14" for good. The key shows in the step's details.
- Several steps at once: Shift-click or Ctrl-click to add or remove one, or hold Shift and draw a box. Move them together, give them all a lane, delete them, or set who is involved in all of them in one go.
- Right-click a step, a link, several steps or empty space for a menu of what can be done there (rename, add the next step, change the kind, move to a lane, copy, paste, delete, add a step right where you clicked).
- Copy, cut and paste steps (`Ctrl C`, `Ctrl X`, `Ctrl V`) with the links among them, inside a process, into another one or into another browser tab. Roles and lanes are matched by name and added when the other process lacks them. `Ctrl D` duplicates one step or a whole selection.
- Keyboard walking: arrow keys follow the links, `N` adds the next step, `Enter` renames.
- Tidy lays everything out again (undoable). Optional snap-to-grid and mini-map.

**RACI**
- A table beside the diagram. Click a cell to cycle through the letters, or select it and type R, A, C or I.
- With several steps selected the side panel shows one set of R A C I buttons for all of them. A letter that only some have is shown dashed; a click puts it on all, another takes it off all.
- Click a role's name to highlight where it takes part. Filter the table by step or by "problems only".
- Roles and lanes are edited in one dialog: add, rename, reorder, remove (with a warning about what it touches), build lanes from roles or departments.

**Documents, links and views**
- Any step can carry hyperlinks and storage paths (a SharePoint or Google Drive page, a network share, a path on a disk); where it is kept is worked out from the address and can be changed.
- The **Records** tab beside the RACI table lists the document steps: title, Responsible, where it is kept, who can edit it and who can only read it (set per role on the document).
- **Hand-offs** join an end step to the start of another process, or any step to a document in another process. The *All processes* view shows the roles and people, the records and how the processes connect across the whole workspace.
- **View as** one role or one person: the diagram, the RACI table and the records show only what that role or person does, inside one process or across all of them.
- Processes can be put in **groups** in the file list, and every process has an id of its own, so copies never collide.

**Versions and changes**
- Every process shows its version in the toolbar: `v2`, or `v3 · WIP` while it has changes since the last published version. *Publish* in the Versions tab makes the next version.
- *Changes* in the toolbar marks what changed against the previous version, on the diagram, in the RACI table and in the Records tab: **red** while the process is work in progress and **green** once it is published. New, edited and removed are told apart by words and outlines as well as colour, and removed steps and links stay visible as ghosts.
- The **change log** lists what changed in each version, one line per change, and each line can carry a note. Notes written before publishing move into the new version.
- The history is a file, `name.raci-history.json`, beside the process: every version in a folder or on GitHub (publishing on GitHub is a second commit), the newest two in the browser. On GitHub, a process on any branch other than the repository's default one stays work in progress until it matches what the default branch has. In a local folder that is a git clone the same goes for any branch other than the repository's main one (read from `.git`, best effort).

**Review with other people**
- *Comments* (the panel on the right, or *Show comments* in `Ctrl K`): select a step or a line, or nothing for the whole process, and add a comment. A comment carries a name and a date, can be resolved and reopened, and can be about the RACI or about a record (a document step). The first one asks for your name, once. Comments are kept in the process file, so they travel with it, and they show as a small count on the step.
- *Export for review…* (the ⋯ menu or `Ctrl K`) makes **one HTML page** with the processes you pick and the whole app inside it. A reviewer double-clicks it, reads the diagrams, the RACI tables and the register of documents, and leaves comments; they cannot change the processes. They press *Send my comments* and mail you a small `….comments.json` file (if your mail blocks `.html` attachments, send the page as a link or zipped). It is made from the one-file build, so use the downloaded `props-studio.html` for this, not the development build.
- *Import comments…* (same menu, or drop the file on the window) reads that file back. It lists the comments, marks the ones that are already in the process and the ones whose process or step is gone, and adds only what is new, so the same file can safely be imported twice.
- *Comments (CSV)* in Export lists every comment as a row for a tracker: process, step, RACI or record, author, date and whether it is still open.
- When the last open comment on a process is resolved the app offers to publish a version (a resolved comment counts as a change to the file), so that the version records that the review is done.

**Check**
- A Problems panel: no Accountable, more than one, nobody Responsible, Responsible outside the lane, no start or end, unreachable steps, dead ends, decisions with fewer than two branches or unlabelled branches, floating steps, unnamed steps.
- Every check can be switched off in Settings.

**Keep**
- *This browser*: saved automatically in IndexedDB. Private to the browser on this device.
- *A folder on this computer* (Chrome and Edge): real `.raci.json` files you can put under git or share. Saved automatically. Changes made outside the app are noticed, and a conflict asks what to do.
- *A GitHub repository*: every save is a commit, with a message you can edit. Conflicts are caught by the file's revision (SHA).
- Undo and redo for everything, including imports and layout changes.
- Automatic **backups** of every process kept in the browser or in a folder ([below](#older-copies-and-backups)), apart from the published versions.
- Command palette (`Ctrl K`) to jump to a step or run any command.

**Move data in and out**
- Import: process JSON, a RACI table as CSV, a flowchart table from Visio, a Visio drawing (`.vsdx`), a Mermaid flowchart (including lanes written as `subgraph`), or a Markdown note. Paste text, choose a file, drop a file anywhere on the window, or press `Ctrl V` on the diagram with a table copied from Excel and Import opens with it. You can open it as a new process or merge it into the one you have open.
- Export: the process file (JSON), a report page, a PDF to sign, Markdown, Mermaid, a Visio drawing (`.vsdx`), the RACI table as CSV (opens in Excel), *monday.com board (CSV)* for monday and similar task managers (one row per step, the lane as its group, Responsible as the owner, a *Depends on* column from the links, plus status, time limit and notes), the review comments as CSV, and SVG and PNG pictures.
- **Visio.**
  - *A table from Visio.* A table with the headings of Visio's Data Visualizer flowchart workbooks (Process Step ID, Process Step Description, Next Step ID, Connector Label, Shape Type, Function, Phase) is read as a flowchart; save the sheet as CSV first, because the Import dialog does not read `.xlsx` (a whole folder of Microsoft files is another matter, see below): *Next Step ID* makes the links (several ids separated by commas make a branch, *Connector Label* names each branch, for example *Yes, No*), *Shape Type* gives the step type and *Function* the lane. Any other column is kept as a detail on the step. The headings are matched without regard to case, and the exact names are from memory, not checked against every Visio version. A table with no *Next Step ID* column is linked in row order, as before.
  - *A drawing.* Import reads `.vsdx` (and `.vsdm`) files: steps, the connectors between them, swimlanes, and each shape's Shape Data (owner, responsible, accountable, consulted, informed, description, duration, notes). Visio's layout and styling are not copied: the steps are laid out again, and Tidy does that any time. It reads flowcharts well, and says in the preview what it left out; a drawing that is not a flowchart comes in as loose steps. Older binary files (`.vsd`) cannot be read: in Visio choose *File, Save As* and pick *Visio Drawing (.vsdx)*, then import that.
  - *Export a drawing.* *Visio drawing* in Export writes a `.vsdx` with the swimlanes, the steps and connectors that are glued to the steps (Visio's own dynamic connector, so they should follow a step when you move it). Each step carries Responsible, Accountable, Consulted, Informed, Description, Time limit, Notes and Step ID as Shape Data. Document steps are drawn as Visio's Document shape and process steps as Subprocess; a step's files become hyperlinks on its shape, and where they are kept, who can edit and read a document and the process a step stands for are Shape Data too. The notes from the change log become **comments** on the step, link or lane they are about (or on the page), each marked with its version; the switch *Notes from the change log as comments* in Export turns that off. Import reads Document and Subprocess shapes and the hyperlinks on shapes back, but not comments. **This has not been opened in Microsoft Visio itself**, because no copy of Visio was available where it was built. It was checked by reading it back here and with an independent Visio reader (libvisio, which LibreOffice uses), and its structure follows a file saved by Visio. If Visio shows a repair message or opens it wrongly, that is a bug to report.
  - *Editing.* There is no live link to a Visio file. To change a process that lives in Visio: import the `.vsdx`, edit it here, export a new drawing. Colours, fonts and shapes that are not part of the process do not make the trip.
- **A folder of Microsoft files.** A folder that holds Visio drawings and Excel workbooks (one `.vsdx` per version with a page for each process, `.xlsx` RACI workbooks, a register of documents, and a Word list of improvement ideas) can be brought in as processes in one go. Open the folder in the file list; when it holds Visio or Excel files and no processes yet, the list offers **Import into a folder…**. Choose a new, empty folder for the result. The files you started from are left alone and also kept inside the result as `originals.zip`; the newest drawing and workbook become the live processes, older versions are kept as dated copies under `history/`, and `import-report.md` says what was read and what was left out. The reverse is a script, not a button: `node scripts/run.mjs scripts/ms-export.ts <process folder> <output folder>` writes the edited processes into copies of the original Visio, Excel and Word files and touches only what was edited, so what the app does not understand stays as it was (with nothing edited, the copies are the originals byte for byte); `export-report.md` lists what was written. `scripts/ms-import.ts` does the import from the command line the same way.
- The **report page** is one HTML file with the diagram, the RACI table, a card per role and a table of the steps. It has no scripts and loads nothing, so it can be mailed, kept in a wiki or opened anywhere. `Ctrl P` (or Print in the Export dialog) prints it, or saves it as a PDF, instead of printing the app's own buttons.
- **PDF to sign** is the report with a last page for signatures: a line for each stakeholder and a fingerprint of this exact version, so a signed copy can be matched to the version it was signed on. It is saved as a page and printed or saved as a PDF like the report.

**People and shared roles**
- *People and shared roles* (toolbar, More menu, `Ctrl K`) opens the workspace's list of shared roles and of the people who fill them: name, job title, email, phone, notes, and an icon (an emoji or letters, a small picture, or initials on a colour).
- A process role is matched to a shared role by id, then by name, so a process can show who fills each role. *Share its roles* copies the open process's roles to the workspace, and *Add shared roles to it* does the reverse. A role is never added twice.
- This lives in one `workspace.raci-workspace.json` at the root of the folder, repository or browser store, described by [`process-raci.workspace.schema.json`](process-raci.workspace.schema.json). It is not a process, so it is not in the file list. It saves like a process does, and each save is a commit on GitHub.

**Make it yours**
- Light, dark or follow the device; six accent colours; comfortable or compact spacing; the text size of the whole app on a slider from 80 % to 150 %, and the text on the diagram's blocks fitted to each process or set by hand.
- **Corners:** sharp (the default), slightly rounded or rounded, for every card, chip, button and shape.
- **Colours:** five colour sets (Studio, Paper, Slate, Forest, High contrast), and a *Customise colours* section with a picker and hex field for every colour (page, text, accent, lines, diagram, the R A C I letters, status), kept separately for light and dark. It warns when text would be hard to read. *Reset colours* goes back to the Studio set.
- What a step shows (name only, plus Responsible, or the full RACI letters), link style, mini-map, snap, matrix column order, autosave on or off, ask for a commit message or not, show or hide non-process files in the file list.
- The file list, the side panel (RACI, records, versions, details, problems) and the comments are **panels**: each hides (`B` for the file list, `M` for the side panel) and comes back from a labelled tab, and each can be dragged to the width you want, or resized with the arrow keys. On a window narrower than about 1500 px the comments panel starts closed so the diagram keeps its room.
- Works on a phone: the file list becomes a drawer, the side panel a sheet, and the toolbar's extras move into the More menu.

## Older copies and backups

Work kept in the browser or in a folder saves itself, so a process that was changed by mistake needs a way back. The app puts a copy aside the first time you change a process on a day (the copy from before that change) and again before every restore, and keeps the last 30 (copies that were named in earlier releases are kept for good). *Backups and older copies…* in the ⋯ menu (or `Ctrl K`) lists them, says how much changed between each one and now, and *Restore this copy* puts one back; Undo takes the restore back. In a folder they live in a hidden `.versions` folder beside your files, and in the browser in its own storage. On GitHub every save is already a commit, so there is nothing extra to keep. Dated copies that came in with a folder of Microsoft files are listed there too.

These are a safety net, not the version history: the versions you publish, and what changed in each, are in the Versions tab.

## Keyboard

| Key | Does |
| --- | --- |
| `Ctrl S` / `Ctrl Shift S` | Save (commit on GitHub) / Save as |
| `Ctrl Z` / `Ctrl Shift Z` | Undo / redo |
| `Ctrl K` or `/` | Find a step or run a command |
| `Ctrl P` | Print the process, or save it as a PDF |
| `N` | Add a step after the selected one |
| `Enter` or `F2` | Rename the selected step |
| `Ctrl D` | Duplicate the selected step, or all the selected steps |
| `Ctrl G` / `Ctrl Shift G` | Draw a frame round the selected steps / take the frame away |
| `Ctrl C` `Ctrl X` `Ctrl V` | Copy, cut and paste the selected steps |
| `Shift` click, or `Shift` and drag a box | Select several steps |
| Right-click | A menu for what is under the pointer |
| `Delete` | Delete the selected step or link |
| `←` `→` / `↑` `↓` | Follow the links / go to the previous or next step |
| `F` | Fit the diagram in the window |
| `B` / `M` | Show or hide the file list / the side panel |
| `Esc` | Deselect, or close what is open |
| `?` | Help |

On a Mac use `⌘` for `Ctrl`.

## The file

One process per file, named `something.raci.json`. The format is described by [`process-raci.schema.json`](process-raci.schema.json); `src/sample.raci.json` is a complete example.

```json
{
  "schemaVersion": 1,
  "id": "invoice-approval",
  "name": "Invoice approval",
  "description": "How a supplier invoice gets paid.",
  "roles": [{ "id": "clerk", "name": "AP Clerk", "department": "Finance" }],
  "lanes": [{ "id": "fin", "name": "Finance" }],
  "nodes": [{ "id": "check", "type": "task", "label": "Check invoice", "lane": "fin",
              "raci": { "R": ["clerk"], "A": ["mgr"] } }],
  "edges": [{ "id": "e1", "source": "received", "target": "check", "label": "optional" }]
}
```

- Node positions are relative to their lane. Leave them out and the app lays the step out.
- Besides steps and links a file can hold review `comments` (on the process, a step or a link), `attachments` on a step (hyperlinks and storage paths), `access` on a document (who can edit and who can read), `subprocess` on a step that stands for another process, `handoffs` to other processes, and, in `metadata`, the look of a block (`look`), the hand-shaped route of a line (`via`) and the short key of a block or line (`ref`). The schema lists them all.
- A file made by the line of the app that kept a document's details in a `record` object and a step's linked process in `opens` is read and upgraded to this form when it is opened; saving writes the new form.
- Fields the app does not know about are kept when it saves, and every object has a `metadata` object for other tools to put their own data in.
- The app also checks what a schema cannot: unique ids and that every reference points at something that exists. It refuses a broken file with a reason instead of loading half of it.

## GitHub

Connect from the welcome screen or the file list, with the repository (`owner/name` or its URL), a branch and an optional folder.

- Use a **fine-grained personal access token**, limited to just that repository, with **Contents: Read and write**. Nothing else is needed.
- The token stays in memory for the visit by default. Tick *Remember* only on a device you trust; then it is kept in this browser's local storage.
- GitHub's browser sign-in flow needs a small server, so this version uses tokens.

## Browsers

| | Chrome, Edge | Firefox, Safari |
| --- | --- | --- |
| This browser, GitHub, import and export | yes | yes |
| A folder on this computer | yes | no (the browser has no API for it) |

If the browser blocks storage entirely (some embedded views do), the app still works for the visit, says so, and shows the status as *Kept in this tab only*; use Export to keep your work. Inside another page (a preview, an embed) downloads and printing are often blocked too; Export then offers Copy so the text can be pasted into a file.

## Layout of the code

| Path | What it is |
| --- | --- |
| `src/types.ts`, `src/model.ts` | The file's types and every edit as a pure function, including the upgrade of files from the older line when they are opened. |
| `src/validate.ts` | Reference checks and the Problems rules. |
| `src/theme.ts` | Colour sets, corner radii, contrast maths; turns the settings into CSS custom properties. |
| `src/workspace.ts` | The workspace file: shared roles and people, as pure functions like `model.ts`. |
| `src/legend.ts`, `src/fit.ts`, `src/route.ts`, `src/refs.ts` | The legend and the looks of blocks; the text size that fits the blocks of a process; the routing of lines; the short keys of blocks and lines. |
| `src/comments.ts`, `src/register.ts` | Review comments, the small file and the review copy that carry them between people; the register of documents and the outline of processes that the review page shows. |
| `src/backups.ts` | The automatic backups of a process, and the copies named in earlier releases. |
| `src/layout.ts` | Auto-layout of steps inside lanes. |
| `src/history.ts` | Undo and redo. |
| `src/diff.ts`, `src/versions.ts`, `src/changelog.ts`, `src/useVersions.tsx` | The difference between two versions of a process, the version history (a value with pure functions), the change log and its notes, and the hook that keeps the history file beside the open process. |
| `src/views.ts`, `src/attachments.ts`, `src/catalog.ts` | Per-role and per-person views, where a link or path is kept, and the list of processes in a workspace with the hand-offs between them. |
| `src/storage/` | One interface, four adapters: memory, browser, local folder, GitHub. |
| `src/codecs/` | Import and export: CSV (including Visio's flowchart table), the monday board CSV, the comments CSV, Mermaid, Markdown, SVG and PNG, the report page (HTML) and the PDF to sign, and Visio drawings (`vsdx.ts`, with a small XML reader in `xml.ts`). The Microsoft round trip is `msImport.ts`, `msProcess.ts`, `msExport.ts` and `msPatch.ts`, with `xlsx.ts`, `docx.ts` and `raciSheet.ts` reading and writing the workbooks and the Word list. |
| `scripts/` | `ms-import.ts` and `ms-export.ts`, the Microsoft round trip from the command line, and `run.mjs`, which runs a TypeScript script from this repository: `node scripts/run.mjs scripts/ms-import.ts <source folder> <output folder>`. |
| `src/studio.tsx` | Open file, save queue, autosave, conflicts, unsaved-changes guard. |
| `src/ui/` | Canvas, RACI table, details editor, comments, dialogs, file list, palette, the panels (`Dock.tsx`), backups, and the review page (`Review.tsx`, `Register.tsx`). |
| `src/pwa/`, `serve.mjs`, `make-icons.mts` | The files that let a browser install the page as an app (manifest, service worker, icons), the small local server, and the script that draws the icons. |
| `test/unit/`, `test/e2e.py` | Tests. The e2e suite drives a real browser, saves files and validates them against the schema. |
| `HANDOFF.md` | Context for the next working session. |
| `docs/brief.md` | The original brief. |

## Not in this version

DMAIC tracking, real-time collaboration, an Excel `.xlsx` writer in the Export dialog (CSV opens in Excel; the Microsoft export script writes workbooks), reading `.xlsx` in the Import dialog (the folder import reads them), reading old binary Visio files (`.vsd`), reading comments from a Visio drawing, a packaged desktop app (a browser can install the page, see above), and separate layouts for the role view and the department view. See `HANDOFF.md` for the thinking on each.
