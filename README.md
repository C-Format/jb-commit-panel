# JB Commit Panel

A JetBrains-style **Git** tool window for VS Code: **Local Changes** with the diff right in the panel, a **Commit Changes** dialog, and a **Log** with the commit graph.

## Local Changes

- Changes, Unversioned Files and Merge Conflicts, with file icons from your icon theme and status colors, as a flat list or grouped by directory.
- Diff preview next to the list: unified or side-by-side, unchanged fragments collapsed, changed words highlighted.
- Commit with **Commit File…** in the context menu, the Commit button on the toolbar or ⌘K.

The **Commit Changes** dialog opens above the whole window. Drag it by its title and resize it; next time it opens at the same size. It has:

- the files, with checkboxes;
- the commit message, with message history (🕓);
- Author, Amend commit and Sign-off commit;
- the diff;
- Cancel and Commit ∨ (Commit and Push… is in its menu).

Exactly the checked files are committed, whatever is staged in the index.

Select several files with Shift-click or ⌘-click: Commit, Rollback, Add to VCS, Delete, Jump to Source and Copy Path then work on all of them, and Space checks or unchecks them together.

The context menu of a file also has Rollback…, Show Diff in Editor, Jump to Source, Copy Path, Reveal in Finder / Explorer, **Add to VCS** for unversioned files, **Add to .gitignore** and **Delete…** (moves the file to the trash).

Prefer the commit form inside the panel? Turn on **Use non-modal commit interface** (`jbCommitPanel.nonModalCommit`). Quick way to the setting: the panel's "…" menu → Open Settings.

## Log

- Branches on the left: HEAD (Current Branch), Local and Remote, with a "Branch or tag" search. Click a branch to jump to its latest commit, double-click it to see only its history.
- The commit graph with branch and tag labels, author and date. More history loads as you scroll.
- Filters: "Text or hash" (`.*` for a regular expression, `Cc` to match case), Branch, User, Date and Paths. The button shows the active value, × clears it.
- On the right, the changed files and details of the selected commit: message, hash, author, date and the branches that contain it.
- Double-click a file or a commit to open the commit's diff window: its files on the left, the diff on the right.

**Branch actions** (right-click a branch): Checkout, New Branch from Selected…, Merge into Current Branch, Update, Push…, Rename…, Delete. The toolbar next to the branches has New Branch, Update, Delete and Fetch.

**Commit actions** (right-click a commit): Copy Revision Number, Create Patch…, Show Diff, Cherry-Pick, Checkout Revision, Reset Current Branch to Here…, Revert Commit, Undo Commit…, New Branch…, New Tag…, Go to Child Commit, Go to Parent Commit.

Anything that rewrites history or deletes data asks first. The log refreshes by itself when branches, tags or HEAD move.

## Keyboard

On Windows and Linux use Ctrl instead of ⌘ and Alt instead of ⌥.

| Where | Keys | Action |
|---|---|---|
| Git panel | ⌘K | Commit…: the dialog with the selected files |
| Git panel | ⌥⌘K | The same, with Commit and Push… as the default button |
| Changes list | ↑ ↓ ← → | Move, collapse, expand |
| Changes list | Shift+↑ ↓, ⌘A | Extend the selection, select all |
| Changes list | Space | Check or uncheck (in the dialog and in the non-modal mode) |
| Changes list | Enter, F4, double-click | Open the file |
| Changes list | ⌥⌘Z | Rollback… |
| Changes list | ⌥⌘A | Add to VCS (unversioned files) |
| Changes list | Delete | Delete… the selected files |
| Commit dialog | ⌘Enter | Commit |
| Commit dialog | ⌥⌘K | Commit and Push |
| Commit dialog | Esc or a click outside | Cancel; the message is kept for next time |
| Diff | F7, ⇧F7 | Next or previous change |
| Log | ↑ ↓ PgUp PgDn | Select a commit |
| Log | Enter, ⌘D, double-click | The commit's diff window |
| Log | ⌘C | Copy the commit hash |
| Branches | Enter, double-click | Show only this branch |
| Branches | Delete | Delete the branch |
| Diff window | Esc | Close |

## Requirements

VS Code 1.90 or newer and git. The commit dialog and the diff window open above the window in VS Code versions with modal editors (the `workbench.editor.useModal` setting); otherwise they open as editor tabs.

## License

MIT. The licenses of the bundled open-source libraries are in ThirdPartyNotices.txt, which comes with the extension.
