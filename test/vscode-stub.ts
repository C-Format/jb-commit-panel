// Just enough of the `vscode` module to run theme.ts and icons.ts in plain Node against the real
// user settings and installed extensions (used by test/preview.ts).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'jsonc-parser';

export enum ColorThemeKind { Light = 1, Dark = 2, HighContrast = 3, HighContrastLight = 4 }

const settingsFile = path.join(os.homedir(), 'Library/Application Support/Code/User/settings.json');
const settings: Record<string, unknown> = fs.existsSync(settingsFile)
  ? parse(fs.readFileSync(settingsFile, 'utf8'), [], { allowTrailingComma: true }) ?? {}
  : {};

function loadExtensions(dir: string) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((name) => {
    const pkg = path.join(dir, name, 'package.json');
    if (!fs.existsSync(pkg)) return [];
    try {
      return [{ extensionPath: path.join(dir, name), packageJSON: JSON.parse(fs.readFileSync(pkg, 'utf8')) }];
    } catch {
      return [];
    }
  });
}

export const extensions = {
  all: [
    ...loadExtensions(path.join(os.homedir(), '.vscode/extensions')),
    ...loadExtensions('/Applications/Visual Studio Code.app/Contents/Resources/app/extensions'),
  ],
};

export const workspace = {
  getConfiguration: () => ({ get: <T>(key: string): T | undefined => settings[key] as T | undefined }),
};

export const window = { activeColorTheme: { kind: ColorThemeKind.Dark } };

export class Uri {
  private constructor(readonly fsPath: string) {}
  static file(p: string) {
    return new Uri(p);
  }
  toString() {
    return `file://${this.fsPath}`;
  }
}
