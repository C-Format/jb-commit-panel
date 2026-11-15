// The Git Branches popup, like JetBrains' (the branch in its title bar): actions on top (Update Project…,
// Commit…, Push…, New Branch…, Checkout Tag or Revision…), then the Local, Remote and Tags lists, favorites
// first with a ★ to toggle on each row, ↑ ↓ for what a branch has to push and to pull. Choosing a branch
// shows what can be done with it, as JetBrains' submenu does; the back button returns to the list.
import * as vscode from 'vscode';
import type { Git } from './git';
import type { BranchKind, LogActions } from './logActions';
import type { RefsInfo } from './shared/protocol';
import type { UpdateActions } from './updates';

export interface PopupHost {
  git(): Git;
  root(): string | undefined;
  readonly actions: LogActions;
  readonly updates: UpdateActions;
  favorites(refs: RefsInfo): string[];
  toggleFavorite(ref: string): Promise<void>;
  commit(): Promise<void>;
  /** The Push Commits dialog (of this branch, else the current one). */
  push(branch?: string): Promise<void>;
  compareWithCurrent(t: { ref: string; branchKind: BranchKind; current: boolean }): Promise<void>;
  showWorkingTreeDiff(rev: string, label: string): Promise<void>;
}

interface Target {
  kind: 'local' | 'remote' | 'tag';
  name: string;
  current: boolean;
}

interface Item extends vscode.QuickPickItem {
  run?: () => Promise<unknown>;
  target?: Target;
}

const star = (on: boolean): vscode.QuickInputButton => ({
  iconPath: new vscode.ThemeIcon(on ? 'star-full' : 'star-empty'),
  tooltip: on ? 'Unmark as Favorite' : 'Mark as Favorite',
});

export class BranchesPopup {
  constructor(private readonly host: PopupHost) {}

  /** The popup; the search field filters branches and actions alike. */
  async show(): Promise<void> {
    const root = this.host.root();
    if (!root) {
      void vscode.window.showInformationMessage('No Git repository in this workspace.');
      return;
    }
    const qp = vscode.window.createQuickPick<Item>();
    qp.placeholder = 'Search for branches and actions';
    qp.matchOnDescription = false;
    const load = async () => {
      const refs = await this.host.git().refs(root);
      qp.title = `Git Branches${refs.head.branch ? `: ${refs.head.branch}` : ''}`;
      const active = qp.activeItems[0]?.label;
      qp.items = this.items(refs);
      const again = active && qp.items.find((i) => i.label === active);
      if (again) qp.activeItems = [again];
    };
    qp.busy = true;
    await load();
    qp.busy = false;
    const chosen = await new Promise<Item | undefined>((resolve) => {
      qp.onDidAccept(() => {
        resolve(qp.selectedItems[0]);
        qp.hide();
      });
      qp.onDidTriggerItemButton(async (e) => {
        const t = e.item.target;
        if (!t || t.kind === 'tag') return;
        await this.host.toggleFavorite(t.name);
        await load();
      });
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (chosen?.run) await chosen.run();
    else if (chosen?.target) await this.branchActions(chosen.target);
  }

  private items(refs: RefsInfo): Item[] {
    const current = refs.head.branch;
    const favorites = new Set(this.host.favorites(refs));
    const order = (a: string, b: string) => Number(favorites.has(b)) - Number(favorites.has(a)) || a.localeCompare(b, undefined, { numeric: true });
    const items: Item[] = [
      { label: '$(sync) Update Project…', description: '⌘T in the Git panel', run: () => this.host.updates.updateProject() },
      { label: '$(check) Commit…', description: '⌘K', run: () => this.host.commit() },
      { label: '$(repo-push) Push…', description: '⇧⌘K', run: () => this.host.push() },
      { label: '$(add) New Branch…', run: () => this.host.actions.newBranch('HEAD', current ?? 'HEAD') },
      { label: '$(tag) Checkout Tag or Revision…', run: () => this.checkoutRevision() },
    ];
    const local = refs.local.map((b) => b.name).sort(order);
    if (current) local.splice(0, local.length, current, ...local.filter((n) => n !== current));
    if (local.length) items.push({ label: 'Local', kind: vscode.QuickPickItemKind.Separator });
    for (const name of local) {
      const b = refs.local.find((x) => x.name === name)!;
      const track = [b.ahead ? `↑${b.ahead}` : '', b.behind ? `↓${b.behind}` : ''].filter(Boolean).join(' ');
      items.push({
        label: `$(${favorites.has(name) ? 'star-full' : 'git-branch'}) ${name}`,
        description: [name === current ? 'current' : '', track, b.upstream ?? ''].filter(Boolean).join('  '),
        target: { kind: 'local', name, current: name === current },
        buttons: [star(favorites.has(name))],
      });
    }
    const remote = refs.remote.map((b) => b.name).sort(order);
    if (remote.length) items.push({ label: 'Remote', kind: vscode.QuickPickItemKind.Separator });
    for (const name of remote) {
      items.push({
        label: `$(${favorites.has(name) ? 'star-full' : 'cloud'}) ${name}`,
        target: { kind: 'remote', name, current: false },
        buttons: [star(favorites.has(name))],
      });
    }
    const tags = refs.tags.map((t) => t.name).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (tags.length) items.push({ label: 'Tags', kind: vscode.QuickPickItemKind.Separator });
    for (const name of tags) items.push({ label: `$(tag) ${name}`, target: { kind: 'tag', name, current: false } });
    return items;
  }

  /** What can be done with a branch (or tag), JetBrains' names; ← goes back to the list. */
  private async branchActions(t: Target): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const current = (await this.host.git().refs(root)).head.branch ?? 'HEAD';
    const a = this.host.actions;
    const target = { ref: t.name, branchKind: t.kind as BranchKind, current: t.current };
    const start = t.kind === 'tag' ? `refs/tags/${t.name}` : t.name;
    const q = (s: string) => `'${s}'`;
    const all: Array<[boolean, string, () => Promise<unknown>]> = [
      [!t.current, 'Checkout', () => a.checkout(target)],
      [true, `New Branch from ${q(t.name)}…`, () => a.newBranch(start, t.name)],
      [t.kind === 'local' && !t.current, `Checkout and Rebase onto ${q(current)}`, () => a.checkoutAndRebase(target)],
      [!t.current, `Compare with ${q(current)}`, () => this.host.compareWithCurrent(target)],
      [!t.current, 'Show Diff with Working Tree', () => this.host.showWorkingTreeDiff(start, t.name)],
      [t.kind !== 'tag' && !t.current, `Rebase ${q(current)} onto ${q(t.name)}`, () => a.rebaseOnto(target)],
      [!t.current, `Merge ${q(t.name)} into ${q(current)}`, () => a.merge(target)],
      [t.kind === 'remote', `Pull into ${q(current)} Using Merge`, () => this.host.updates.pullFrom(t.name, 'merge')],
      [t.kind === 'remote', `Pull into ${q(current)} Using Rebase`, () => this.host.updates.pullFrom(t.name, 'rebase')],
      [t.kind === 'local', 'Update', () => a.update(target)],
      [t.kind === 'local', 'Push…', () => this.host.push(t.name)],
      [t.kind === 'tag', 'Push Tag…', () => a.pushTag(t.name)],
      [t.kind === 'local', 'Rename…', () => a.rename(target)],
      [!t.current, t.kind === 'tag' ? 'Delete Tag' : 'Delete', () => a.delete(target)],
    ];
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = `${t.kind === 'tag' ? 'Tag' : 'Branch'} ${q(t.name)}`;
    qp.placeholder = 'Choose what to do';
    qp.buttons = [vscode.QuickInputButtons.Back];
    qp.items = all.filter(([on]) => on).map(([, label, run]) => ({ label, run }));
    const chosen = await new Promise<Item | 'back' | undefined>((resolve) => {
      qp.onDidAccept(() => {
        resolve(qp.selectedItems[0]);
        qp.hide();
      });
      qp.onDidTriggerButton(() => {
        resolve('back');
        qp.hide();
      });
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (chosen === 'back') await this.show();
    else if (chosen?.run) await chosen.run();
  }

  /** Checkout Tag or Revision…: any tag, branch or commit, HEAD detached there. */
  private async checkoutRevision(): Promise<void> {
    const root = this.host.root();
    if (!root) return;
    const git = this.host.git();
    const isCommit = (ref: string) => git.run(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(() => true, () => false);
    const ref = (await vscode.window.showInputBox({
      title: 'Checkout Tag or Revision',
      prompt: 'A tag, a branch or a commit hash: HEAD will be detached there',
      validateInput: async (v) => (v.trim() && !(await isCommit(v.trim())) ? 'No tag or revision of that name' : undefined),
    }))?.trim();
    if (!ref) return;
    await this.host.actions.checkoutDetachedRef(ref);
  }
}
