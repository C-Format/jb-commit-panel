// Webview entry. The same bundle runs the Git panel (Local Changes, Stash and Log), the Commit Changes
// dialog, the diff window of a commit, the Push Commits dialog, the Log's Edit Commit Message and
// Interactive Rebase dialogs, the Conflicts dialog and small form dialogs; <body data-view> tells them apart.
import '@vscode/codicons/dist/codicon.css';
import './style.css';
import { startDialog } from './commitView';
import { startConflictsDialog } from './conflictsView';
import { startDiffWindow } from './diffView';
import { startFormDialog } from './formView';
import { startMessageDialog } from './messageView';
import { startPanel } from './panelView';
import { startPushDialog } from './pushView';
import { startRebaseDialog } from './rebaseView';

const view = document.body.dataset.view;
if (view === 'dialog') startDialog();
else if (view === 'diff') startDiffWindow();
else if (view === 'push') startPushDialog();
else if (view === 'message') startMessageDialog();
else if (view === 'rebase') startRebaseDialog();
else if (view === 'conflicts') startConflictsDialog();
else if (view === 'form') startFormDialog();
else startPanel();
