// Our webviews as windows above the whole VS Code: custom editors in VS Code's modal editor part
// (the overlay Settings opens in), with a size of their own.
import * as vscode from 'vscode';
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
