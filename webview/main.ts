// Webview entry. The same bundle runs the Local Changes panel and the Commit Changes dialog;
// the extension tells them apart with <body data-view="panel|dialog">.
import '@vscode/codicons/dist/codicon.css';
import './style.css';
import { startDialog } from './commitView';
import { startPanel } from './panelView';

if (document.body.dataset.view === 'dialog') startDialog();
else startPanel();
