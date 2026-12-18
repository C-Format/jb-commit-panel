# Changelog

## 0.24.2

- Hide the History tab and its close button when no file history is open.

## 0.24.1

- Added a GitHub repository link to the Marketplace listing.
- Added screenshots of Local Changes and the commit log, plus links to JB Run Widget and JB Dark.

## 0.24.0

- The diff's **⚙**: **Ignore** whitespace (trimmed at the ends, everywhere, or also empty lines), **Highlight Words** or **Highlight Lines**, Show Whitespaces, Show Line Numbers, Use Soft Wraps; kept for each place on its own.
- Log: the **Branch**, **User**, **Date** and **Paths** filters are drop-downs with a search, **Select…** (several branches or users, a period, files and folders) and **Recent**.
- Log: **Graph Options**: By Commit Date (now the default, as in JetBrains IDEs) or Topologically, First Parent, No Merges.
- Log: clicking a branch whose commit isn't loaded yet loads the log up to it; **Go To Hash/Branch/Tag** (⌘F) does the same. When the filters hide the commit, you can reset them.

## 0.23.0

- **Git Branches** popup (the branch icon in the panel's title, the command palette, optionally the branch in the status bar: `jbCommitPanel.branchInStatusBar`): Update Project…, Commit…, Push…, New Branch…, Checkout Tag or Revision…; local and remote branches and tags, favorites first with ★ to toggle, ↑ ↓ for the commits to push and to pull; each branch with its actions.
- **Update Project…** (⌘T in the Git panel): merge or rebase, remembered.
- **Pull…** and **Merge…** dialogs with git's options (`--rebase`, `--ff-only`, `--no-ff`, `--squash`, `--no-commit`, …).
- After a squash merge the commit dialog starts with the message git prepared.

## 0.22.0

- Interactive Rebase: **Edit** (E) stops the rebase after a commit to change it. The bar above Local Changes says where it stopped; **Continue** asks, then puts your changes into that commit and goes on.

## 0.21.0

- **Create Patch…** and **Copy as Patch to Clipboard** in Local Changes (unversioned files go in as new ones); **Apply Patch…** and **Apply Patch from Clipboard…** in the panel's "…" menu and the command palette.
- Stash: the **Stash Changes** dialog has **Keep index**; **Unstash As…** opens the Unstash Changes dialog with **Pop stash**, **Reinstate index** and **As new branch**.
- Log: **Tags** in the Branches pane, with Checkout, New Branch, Compare, Merge, **Push Tag…** and **Delete Tag** (Restore, Delete on Remote…).
- Log: favorite branches ★: mark and unmark them on the toolbar or in the context menu (master and main at first), kept per workspace.
- **Manage Remotes…** (the panel's "…" menu, the command palette), and Fetch, Edit Remote…, Remove Remote… on a remote in the Branches pane.
- **Annotate with Git Blame** (Git menu of the editor and the Explorer, Local Changes) turns on VS Code's Git blame; **Local History › Show History / Put Label…** use VS Code's Local History.

## 0.20.0

- **Commit Checks** in the Commit Changes dialog, as in JetBrains IDEs: **Reformat code** (the changed lines), **Optimize imports**, **Cleanup** (Fix All), **Analyze code** (errors in the files and warnings in the changed lines, from the Problems) and **Check TODO** (TODO and FIXME in the changed lines). When something is found, **Review** lists it and **Commit Anyway** commits. Off until turned on, kept per workspace; in the non-modal form the ⚙ next to Amend picks them.
- **Commit message hints**: a wavy underline where the subject or a body line is longer than 72 characters, or the body starts right below the subject, and the right margin. In the commit dialog, the non-modal form, Edit Commit Message and Interactive Rebase. Settings: `jbCommitPanel.commitMessage.subjectLength`, `bodyLength`, `blankLine`.

## 0.19.0

- **Partial commit**, as in JetBrains IDEs: the diff in the Commit Changes dialog has a checkbox at each change of a modified file. Unchecked changes are left out of the commit and stay in your file as local changes; the file then shows as checked in part. The file itself isn't touched, and what is staged for other files stays staged.
- ⌘Enter in the dialog's diff commits, instead of inserting a line into the file first.
- In the unified diff the revert arrow ↶ sits at the first line of a change, the old lines when it has them.

## 0.18.0

- **Show History**: a History tab in the Git panel with the commits that changed a file (following renames), the file's diff in each and its message. From Git → Show History in the editor and Explorer context menus, the editor tab menu, a changed file in Local Changes and the command palette. Its commits have the files menu of the Log, plus Show All Affected Files and Copy Revision Number.
- **Show History for Selection**: the commits that changed the selected lines.
- **History up to Here** opens the History tab from that commit back.
- **Compare with Revision…** and **Compare with Branch…** for a file.

## 0.17.0

- Log: a context menu for the files of a commit (and of several selected commits together): Show Diff, Compare with Local, Compare Before with Local, Jump to Source (F4), Open Repository Version, Revert Selected Changes, Cherry-Pick Selected Changes, Create Patch…, Get from Revision, History up to Here, Copy Path, Copy Absolute Path.
- Conflicts: the dialog that opens by itself after a merge or rebase no longer misses the first clicks now and then (with VS Code's frosted-glass modal background).

## 0.16.0

- **Conflicts** dialog, as in JetBrains IDEs: it opens by itself when a merge, rebase, cherry-pick, revert or stash stops on conflicts. Each file shows what Yours and Theirs did to it; **Accept Yours** / **Accept Theirs** take one side (several files at once), **Merge…** opens VS Code's three-way merge editor and comes back when it closes. When nothing is left in conflict it offers to Continue the rebase (cherry-pick, revert) or to Commit… the merge.
- **Resolve** next to Merge Conflicts in Local Changes, **Resolve…** in the bar of a stopped operation, **Resolve Conflicts…** in the context menu and the command palette.
- A merge commit starts from the message git prepared ("Merge branch …").

## 0.15.0

- Log: **Compare Versions** for two selected commits opens the diff window with the changes from the lower one to the upper one. They can be on different branches.

## 0.14.0

- Log, commits: **Push All up to Here…** opens the Push Commits dialog for the commits of the current branch up to the selected one; the newer ones stay local. A branch new on the remote then tracks it, as with a normal push.

## 0.13.0

- Log, commits: **Fixup…** and **Squash Into…**. The Commit Changes dialog opens with "fixup! <subject>" / "squash! <subject>"; **Commit and Rebase…** (⌘Enter) commits and opens Interactive Rebase with the new commit already in place, so the changes go into the old commit; plain **Commit** is in the Commit ∨ menu.
- Interactive Rebase puts "fixup! …" / "squash! …" commits in place by itself when git's `rebase.autoSquash` is on.
- Squashed messages leave out "fixup! …" / "squash! …" subject lines and repeated messages.

## 0.12.0

- Log: select several commits (Shift-click, ⌘-click, Shift+↑ ↓, ⌘A). The files pane shows their changes together, the details pane each commit, and Show Diff opens those changes together.
- With several commits selected: **Cherry-Pick** (oldest first), **Revert Commits** (newest first), **Drop Commits…**, **Squash Commits…** (one commit with a new message, at the place of the oldest), **Create Patch…** (one file) and **Copy Revision Numbers**. ⌘C copies all the selected hashes.
- Cherry-Pick of a merge commit takes its changes against the first parent, as Revert already did.

## 0.11.0

- Log, branches: **Compare with Current Branch** (the commits of the branch that the current one doesn't have, ⇄ Swap for the other way; also on the toolbar) and **Show Diff with Working Tree**.
- Log, commits: **Compare with Local**.
- Fixed: "All branches", "All users" and "All dates" in the filter pickers didn't clear the filter.

## 0.10.0

- The Local Changes diff (and the one in the Commit Changes dialog) is editable: type in the current version of the file, or revert a single change with its arrow (↶ in the unified view, » between the sides in side-by-side). Edits go to the file, or into its open editor when that has unsaved changes.
- In a narrow diff pane the "N differences" text gives way, so the side-by-side / unified buttons stay visible.

## 0.9.0

- Log, commits: **Edit Commit Message…** (F2), **Drop Commit…** and **Interactively Rebase from Here…** with a dialog to pick, reword, squash, fixup, drop and reorder the commits.
- Log, branches: **Rebase Current Branch onto Selected** and **Checkout and Rebase onto Current Branch**.
- A rebase, merge, cherry-pick or revert that stops on conflicts gets a bar above Local Changes with **Continue**, **Skip** and **Abort** (also in the command palette).

## 0.8.0

- **Push Commits** dialog (⇧⌘K / Ctrl+Shift+K outside the text editor): the commits to push and their files with a diff preview, the remote and the target branch can be changed, Push tags (All or Current Branch), Push and Force Push (`--force-with-lease`).
- A rejected push offers Merge or Rebase of the remote commits, then pushes again.
- **Commit and Push…** and **Push…** on a branch in the Log open the Push Commits dialog.

## 0.7.0

- **Stash** tab: stashes with their files and the diff of the selected file; Apply, Pop, Drop, Unstash as Branch…, Show Diff, Clear All.
- **Stash Changes…** in Local Changes: all changes from the toolbar, the selected files from the context menu, unversioned files included.

## 0.6.0

- Multi-selection in the file trees: Shift-click, ⌘-click (Ctrl-click), Shift+arrows and ⌘A. Commit, Rollback, Add to VCS, Add to .gitignore, Delete, Jump to Source and Copy Path work on the whole selection; Space checks or unchecks all selected files.
- Delete key in Local Changes deletes the selected files (after asking).

## 0.5.0

First public release.

- **Local Changes**: changes list with icons and status colors, flat or by directory; diff preview in the panel (unified or side-by-side); Rollback, Add to VCS, Add to .gitignore, Delete.
- **Commit Changes** dialog above the window: checkboxes, message history, Author, Amend, Sign-off, diff, Commit and Push. The commit form can stay in the panel instead (`jbCommitPanel.nonModalCommit`).
- **Log**: branches with search, commit graph with labels, text / branch / user / date / path filters, commit details and diff window.
- Branch actions: Checkout, New Branch, Merge, Update, Push, Rename, Delete, Fetch.
- Commit actions: Cherry-Pick, Checkout Revision, Reset, Revert, Undo Commit, New Branch, New Tag, Create Patch.
