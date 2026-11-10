# Changelog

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
