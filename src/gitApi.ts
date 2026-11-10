// Minimal typings for the built-in `vscode.git` extension API (only what this extension uses).
// Full definition: https://github.com/microsoft/vscode/blob/main/extensions/git/src/api/git.d.ts
import * as vscode from 'vscode';

export interface Branch {
  readonly name?: string;
  readonly upstream?: { readonly remote: string; readonly name: string };
}

export interface Remote {
  readonly name: string;
}

export interface RepositoryState {
  readonly HEAD: Branch | undefined;
  readonly remotes: Remote[];
  readonly onDidChange: vscode.Event<void>;
}

/** `ForcePushMode.ForceWithLease` of the API: `git push --force-with-lease`. */
export const FORCE_WITH_LEASE = 1;

export interface Repository {
  readonly rootUri: vscode.Uri;
  readonly state: RepositoryState;
  /** `git push [--force-with-lease] [-u] <remote> <refspec>`: `branchName` goes to git as is. */
  push(remoteName?: string, branchName?: string, setUpstream?: boolean, force?: number): Promise<void>;
  /** `git fetch` with VS Code's credentials. */
  fetch(options?: { remote?: string; ref?: string; all?: boolean; prune?: boolean }): Promise<void>;
  fetch(remote?: string, ref?: string): Promise<void>;
  pull(unshallow?: boolean): Promise<void>;
  status(): Promise<void>;
}

export interface GitAPI {
  readonly git: { readonly path: string };
  readonly repositories: Repository[];
  readonly onDidOpenRepository: vscode.Event<Repository>;
  readonly onDidCloseRepository: vscode.Event<Repository>;
  getRepository(uri: vscode.Uri): Repository | null;
}

interface GitExtension {
  getAPI(version: 1): GitAPI;
}

export async function getGitApi(): Promise<GitAPI | undefined> {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext) return undefined;
  try {
    const exports = ext.isActive ? ext.exports : await ext.activate();
    return exports.getAPI(1);
  } catch {
    return undefined; // git disabled (`git.enabled: false`) or not available
  }
}
