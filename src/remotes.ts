// Remotes, like JetBrains' Manage Remotes… dialog and the menu of a remote in the Log's Branches pane: the
// remotes with their URLs, Define Remote (add), Edit Remote (name and URL), Remove Remote, Fetch.
import * as vscode from 'vscode';
import type { Git } from './git';
import type { Repository } from './gitApi';
import { runGitAction } from './logActions';
import type { FormQuestion, FormValues } from './shared/protocol';
import { errorText, firstLine } from './util';
import type { AnswerCheck } from './historyDialogs';

export interface RemotesHost {
  git(): Git;
  root(): string | undefined;
  repo(): Repository | undefined;
  refresh(): Promise<void>;
  showLocalChanges(): Promise<void>;
  resolveConflicts(): Promise<boolean>;
  /** A small form dialog: the values, or undefined when cancelled. */
  /** A form dialog; `check` can refuse an answer (the form stays open with the reason). */
  askForm(title: string, q: FormQuestion, check?: AnswerCheck<FormValues>): Promise<FormValues | undefined>;
}

interface RemoteItem extends vscode.QuickPickItem {
  remote?: string;
}

const EDIT: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('edit'), tooltip: 'Edit Remote…' };
const REMOVE: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Remove Remote…' };

export class Remotes {
  constructor(private readonly host: RemotesHost) {}

  /**
   * Manage Remotes…: the remotes with their URLs. Enter (or ✎) edits one, 🗑 removes it, Add Remote… defines
   * a new one; the list comes back after each, like the JetBrains dialog that stays open.
   */
  async manage(): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    for (;;) {
      const remotes = await this.host.git().remoteUrls(root);
      const qp = vscode.window.createQuickPick<RemoteItem>();
      qp.title = 'Manage Remotes';
      qp.placeholder = remotes.length ? 'Select a remote to edit it' : 'There are no remotes yet';
      qp.matchOnDescription = true;
      qp.items = [
        ...remotes.map((r) => ({ label: r.name, description: r.url, remote: r.name, buttons: [EDIT, REMOVE] })),
        { label: '$(add) Add Remote…', alwaysShow: true },
      ];
      const choice = await new Promise<{ action: 'add' | 'edit' | 'remove'; remote?: string } | undefined>((resolve) => {
        qp.onDidAccept(() => {
          const item = qp.selectedItems[0];
          resolve(!item ? undefined : item.remote ? { action: 'edit', remote: item.remote } : { action: 'add' });
          qp.hide();
        });
        qp.onDidTriggerItemButton((e) => {
          resolve({ action: e.button === REMOVE ? 'remove' : 'edit', remote: e.item.remote });
          qp.hide();
        });
        qp.onDidHide(() => resolve(undefined));
        qp.show();
      });
      qp.dispose();
      if (!choice) return;
      if (choice.action === 'add') await this.add();
      else if (choice.action === 'remove' && choice.remote) await this.remove(choice.remote);
      else if (choice.remote) await this.edit(choice.remote);
    }
  }

  /** Define Remote: a name and a URL (`git remote add`). Returns the name, or undefined when cancelled. */
  async add(): Promise<string | undefined> {
    const root = this.host.root();
    if (!root) return undefined;
    const git = this.host.git();
    const taken = new Set(await git.remotes(root));
    // Added while the form is open: what git refuses stays in the form with the reason.
    const answer = await this.host.askForm('Define Remote', { fields: this.fields({ name: taken.has('origin') ? '' : 'origin', url: '' }), ok: 'OK' },
      async (v) => {
        const name = String(v.name);
        if (taken.has(name)) return `Remote ${name} already exists`;
        try {
          await git.addRemote(root, name, String(v.url));
          return undefined;
        } catch (e) {
          return firstLine(errorText(e));
        }
      });
    if (!answer) return undefined;
    const name = String(answer.name);
    vscode.window.setStatusBarMessage(`$(check) Added remote ${name}`, 4000);
    await this.host.refresh();
    return name;
  }

  /** Edit Remote: its name (`git remote rename`, its branches follow) and its URL. */
  async edit(name: string): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const remote = (await git.remoteUrls(root)).find((r) => r.name === name);
    if (!remote) {
      void vscode.window.showInformationMessage(`There is no remote ${name} any more.`);
      return;
    }
    // Renamed and set while the form is open: what git refuses stays in the form with the reason.
    const answer = await this.host.askForm('Edit Remote', { fields: this.fields({ name: remote.name, url: remote.url }), ok: 'OK' }, async (v) => {
      const name = String(v.name);
      const url = String(v.url);
      try {
        if (name !== remote.name) await git.renameRemote(root, remote.name, name);
        remote.name = name;
        if (url !== remote.url) await git.setRemoteUrl(root, remote.name, url);
        remote.url = url;
        return undefined;
      } catch (e) {
        return firstLine(errorText(e));
      }
    });
    if (!answer) return;
    vscode.window.setStatusBarMessage(`$(check) Saved remote ${String(answer.name)}`, 4000);
    await this.host.refresh();
  }

  /** Remove Remote: after asking; its remote-tracking branches go too, nothing changes on the server. */
  async remove(name: string): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      `Remove remote ${name}?`,
      { modal: true, detail: 'Its remote branches go from this repository too. Nothing changes on the server.' },
      'Remove',
    );
    if (answer !== 'Remove') return;
    await runGitAction(this.host, `Removing ${name}…`, (root, git) => git.removeRemote(root, name), `Removed remote ${name}`);
  }

  /** Fetch of one remote (the menu of a remote in the Branches pane), with VS Code's sign-in. */
  async fetch(name: string): Promise<void> {
    const repo = this.host.repo();
    await runGitAction(this.host, `Fetching ${name}…`, async (root, git) => {
      if (repo) await repo.fetch({ remote: name, prune: true });
      else await git.run(root, ['fetch', '--prune', name]);
    }, `Fetched ${name}`);
  }

  private fields(values: { name: string; url: string }): FormQuestion['fields'] {
    return [
      { kind: 'text', id: 'name', label: 'Name:', value: values.name, required: 'Specify the name of the remote' },
      { kind: 'text', id: 'url', label: 'URL:', value: values.url, placeholder: 'https://… or git@…', required: 'Specify the URL of the remote' },
    ];
  }
}
