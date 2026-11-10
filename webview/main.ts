// Webview entry. The same bundle runs the Git panel (Local Changes and Log), the Commit Changes
// dialog and the diff window of a commit; the extension tells them apart with <body data-view>.
import '@vscode/codicons/dist/codicon.css';
import './style.css';
import { startDialog } from './commitView';
import { startDiffWindow } from './diffView';
import { startPanel } from './panelView';

const view = document.body.dataset.view;
if (view === 'dialog') startDialog();
else if (view === 'diff') startDiffWindow();
else startPanel();
