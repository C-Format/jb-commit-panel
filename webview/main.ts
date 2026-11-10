// Webview entry. The same bundle runs the Git panel (Local Changes, Stash and Log), the Commit Changes
// dialog, the diff window of a commit and the Push Commits dialog; <body data-view> tells them apart.
import '@vscode/codicons/dist/codicon.css';
import './style.css';
import { startDialog } from './commitView';
import { startDiffWindow } from './diffView';
import { startPanel } from './panelView';
import { startPushDialog } from './pushView';

const view = document.body.dataset.view;
if (view === 'dialog') startDialog();
else if (view === 'diff') startDiffWindow();
else if (view === 'push') startPushDialog();
else startPanel();
