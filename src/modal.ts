// Our webviews as windows above the whole VS Code: custom editors in VS Code's modal editor part
// (the overlay Settings opens in), with a size of their own.
import * as vscode from 'vscode';
import type { FromWebview, ToWebview } from './shared/protocol';
import { errorText } from './util';

/** VS Code's MODAL_GROUP editor group id (src/vs/workbench/services/editor/common/editorService.ts). */
const MODAL_GROUP = -4;
/** VS Code's modal frame around the editor: 1px border on each side and the 33px title bar. */
const MODAL_CHROME = { width: 2, height: 35 };
const MIN = { width: 400, height: 300 };

export interface Size {
  width: number;
  height: number;
}

/** False when the user turned modal editors off: custom editors then open as normal tabs. */
export function modalEditorsEnabled(): boolean {
  return vscode.workspace.getConfiguration().get<string>('workbench.editor.useModal') !== 'off';
}

/**
 * Opens a custom editor in the modal editor part. ViewColumn can't express MODAL_GROUP, but the
 * internal "_workbench.openWith" passes the group through as is; with workbench.editor.useModal =
 * "off" it opens as a normal tab. A `size` (for a new modal) also keeps it from opening maximized:
 * otherwise VS Code reuses whatever the last modal editor (Settings included) had.
 * Returns false when the command is missing (another VS Code version).
 */
export async function openModalEditor(uri: vscode.Uri, viewType: string, size?: Size): Promise<boolean> {
  const options: Record<string, unknown> = { preserveFocus: false };
  if (size) options.modal = { maximized: false, size };
  try {
    await vscode.commands.executeCommand('_workbench.openWith', uri, viewType, [MODAL_GROUP, options]);
    return true;
  } catch (e) {
    console.warn(`[jb-commit-panel] ${viewType} as a modal editor failed, using a tab: ${errorText(e)}`);
    return false;
  }
}

/** The size a modal window was last left at (its webview reports its size after a resize). */
export class ModalSize {
  constructor(private readonly memento: vscode.Memento, private readonly key: string, private readonly fallback: Size) {}

  get(): Size {
    const saved = this.memento.get<Size>(this.key);
    return saved && saved.width >= MIN.width && saved.height >= MIN.height ? saved : this.fallback;
  }

  async remember(webviewWidth: number, webviewHeight: number): Promise<void> {
    const size = {
      width: Math.round(webviewWidth + MODAL_CHROME.width),
      height: Math.round(webviewHeight + MODAL_CHROME.height),
    };
    const known = this.get();
    // A pixel or two off is rounding, not the user resizing.
    if (Math.abs(size.width - known.width) <= 4 && Math.abs(size.height - known.height) <= 4) return;
    if (size.width < MIN.width || size.height < MIN.height) return;
    await this.memento.update(this.key, size);
  }
}

export interface ModalWindowOptions {
  viewType: string;
  /** The "file" the custom editor is opened for (no file provider needed). */
  uri: vscode.Uri;
  /** The size a new window opens at, and where a size the user drags it to is kept (if at all). */
  size: Pick<ModalSize, 'get' | 'remember'>;
  webviewOptions(): vscode.WebviewOptions;
  html(webview: vscode.Webview): string;
  /** The webview has loaded (or the window is shown again): send it what it shows. */
  onReady(): void;
  /** Messages other than ready, cancel and dialogSize, which the window handles itself. */
  onMessage(m: FromWebview): void | Promise<void>;
  /** The window closed: Cancel, Esc, a click outside it, or close(). */
  onClose(): void;
}

/**
 * A dialog window above VS Code: a custom editor in the modal part (a tab with modal editors off,
 * a webview panel without the internal command), one at a time of each kind.
 */
export class ModalWindow implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private modal = false;
  /** open() is waiting for VS Code to resolve the custom editor. */
  private requested = false;
  private title = '';

  constructor(private readonly o: ModalWindowOptions) {}

  readonly provider: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: (uri) => ({ uri, dispose: () => {} }),
    resolveCustomEditor: (_document, panel) => {
      const requested = this.requested;
      this.requested = false;
      if (!requested) {
        panel.dispose(); // restored by VS Code with nothing to show
        return;
      }
      this.attach(panel, modalEditorsEnabled());
    },
  };

  get isOpen(): boolean {
    return !!this.panel;
  }

  async open(title: string): Promise<void> {
    this.title = title;
    if (this.panel) {
      this.panel.title = title;
      if (this.ready) this.o.onReady();
      // reveal() would take a modal editor out of the modal part (and close it); opening it again shows it.
      if (this.modal) await openModalEditor(this.o.uri, this.o.viewType);
      else this.panel.reveal(undefined, false);
      return;
    }
    this.requested = true;
    if (await openModalEditor(this.o.uri, this.o.viewType, this.o.size.get())) return;
    this.requested = false;
    const panel = vscode.window.createWebviewPanel(
      this.o.viewType,
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...this.o.webviewOptions(), retainContextWhenHidden: true },
    );
    this.attach(panel, false);
  }

  post(m: ToWebview): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(m);
  }

  /** A local file (an icon) as the window's webview loads it. */
  webviewUri(file: vscode.Uri): string {
    return this.panel?.webview.asWebviewUri(file).toString() ?? file.toString();
  }

  close(): void {
    this.panel?.dispose();
  }

  /** Closes the window when it is a modal one (another modal window is about to open). */
  closeModal(): void {
    if (this.modal) this.panel?.dispose();
  }

  dispose(): void {
    this.panel?.dispose();
  }

  private attach(panel: vscode.WebviewPanel, modal: boolean): void {
    if (this.panel && this.panel !== panel) this.panel.dispose();
    this.panel = panel;
    this.modal = modal;
    this.ready = false;
    panel.title = this.title;
    panel.webview.options = this.o.webviewOptions();
    const subscription = panel.webview.onDidReceiveMessage(async (m: FromWebview) => {
      if (panel !== this.panel) return;
      try {
        if (m.type === 'ready') {
          this.ready = true;
          this.o.onReady();
        } else if (m.type === 'cancel') {
          panel.dispose();
        } else if (m.type === 'dialogSize') {
          if (this.modal) await this.o.size.remember(m.width, m.height);
        } else {
          await this.o.onMessage(m);
        }
      } catch (e) {
        void vscode.window.showErrorMessage(errorText(e));
      }
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      if (this.panel !== panel) return;
      this.panel = undefined;
      this.ready = false;
      this.o.onClose();
    });
    panel.webview.html = this.o.html(panel.webview);
  }
}
