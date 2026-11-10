// Resolves file icons from the active VS Code file icon theme (SVG/PNG and font-based themes).
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parse } from 'jsonc-parser';
import * as vscode from 'vscode';
import type { IconRef } from './shared/protocol';

interface IconDef {
  iconPath?: string;
  fontCharacter?: string;
  fontColor?: string;
  fontId?: string;
  fontSize?: string;
}

interface Associations {
  file?: string;
  folder?: string;
  folderExpanded?: string;
  fileExtensions?: Record<string, string>;
  fileNames?: Record<string, string>;
  languageIds?: Record<string, string>;
}

interface LoadedTheme extends Associations {
  baseDir: string;
  extensionDir: string;
  defs: Record<string, IconDef>;
  fonts: Array<{ id: string; src: Array<{ path: string; format?: string }>; weight?: string; style?: string; size?: string }>;
}

export class IconResolver {
  private theme?: LoadedTheme;
  private languageByExt = new Map<string, string>();
  private languageByName = new Map<string, string>();

  /** Folders the webview must be allowed to load icons from. */
  get resourceRoots(): vscode.Uri[] {
    return this.theme ? [vscode.Uri.file(this.theme.extensionDir)] : [];
  }

  async load(): Promise<void> {
    this.theme = undefined;
    this.indexLanguages();
    const id = vscode.workspace.getConfiguration().get<string>('workbench.iconTheme');
    if (!id) return;
    for (const ext of vscode.extensions.all) {
      const themes: Array<{ id: string; path: string }> = ext.packageJSON?.contributes?.iconThemes ?? [];
      const t = themes.find((x) => x.id === id);
      if (!t) continue;
      const file = path.join(ext.extensionPath, t.path);
      try {
        const json = parse(await fs.readFile(file, 'utf8'), [], { allowTrailingComma: true }) ?? {};
        const kind = vscode.window.activeColorTheme.kind;
        const variant: Associations | undefined =
          kind === vscode.ColorThemeKind.Light ? json.light
            : kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight ? json.highContrast
              : undefined;
        this.theme = {
          baseDir: path.dirname(file),
          extensionDir: ext.extensionPath,
          defs: json.iconDefinitions ?? {},
          fonts: Array.isArray(json.fonts) ? json.fonts : [],
          file: variant?.file ?? json.file,
          folder: variant?.folder ?? json.folder,
          folderExpanded: variant?.folderExpanded ?? json.folderExpanded,
          fileExtensions: { ...lowerKeys(json.fileExtensions), ...lowerKeys(variant?.fileExtensions) },
          fileNames: { ...lowerKeys(json.fileNames), ...lowerKeys(variant?.fileNames) },
          languageIds: { ...json.languageIds, ...variant?.languageIds },
        };
      } catch {
        this.theme = undefined;
      }
      return;
    }
  }

  /** Icon definition id for a file path, following VS Code's precedence: name, extension, language, default. */
  private iconIdFor(filePath: string): string | undefined {
    const t = this.theme;
    if (!t) return undefined;
    const name = path.posix.basename(filePath).toLowerCase();
    const byName = t.fileNames?.[name];
    if (byName) return byName;
    for (let i = name.indexOf('.'); i >= 0; i = name.indexOf('.', i + 1)) {
      const ext = name.slice(i + 1);
      const byExt = t.fileExtensions?.[ext];
      if (byExt) return byExt;
    }
    const lang = this.languageByName.get(name) ?? this.languageByExt.get(path.posix.extname(name));
    if (lang && t.languageIds?.[lang]) return t.languageIds[lang];
    return t.file;
  }

  resolve(filePath: string, toUri: (file: vscode.Uri) => string): IconRef | undefined {
    return this.refFor(this.iconIdFor(filePath), toUri);
  }

  folderIcons(toUri: (file: vscode.Uri) => string): { closed?: IconRef; open?: IconRef } {
    return {
      closed: this.refFor(this.theme?.folder, toUri),
      open: this.refFor(this.theme?.folderExpanded ?? this.theme?.folder, toUri),
    };
  }

  private refFor(id: string | undefined, toUri: (file: vscode.Uri) => string): IconRef | undefined {
    const t = this.theme;
    if (!t || !id) return undefined;
    const def = t.defs[id];
    if (!def) return undefined;
    if (def.iconPath) return { src: toUri(vscode.Uri.file(path.resolve(t.baseDir, def.iconPath))) };
    if (def.fontCharacter) return { cls: iconClass(id) };
    return undefined;
  }

  /** CSS for font-based icon themes: @font-face rules plus one class per used icon. */
  css(usedIcons: Iterable<IconRef | undefined>, toUri: (file: vscode.Uri) => string): string {
    const t = this.theme;
    if (!t || !t.fonts.length) return '';
    const out: string[] = [];
    for (const f of t.fonts) {
      const src = f.src
        .map((s) => `url("${toUri(vscode.Uri.file(path.resolve(t.baseDir, s.path)))}")${s.format ? ` format("${cssText(s.format)}")` : ''}`)
        .join(', ');
      out.push(`@font-face { font-family: "jbcp-${cssText(f.id)}"; src: ${src}; font-weight: ${cssText(f.weight ?? 'normal')}; font-style: ${cssText(f.style ?? 'normal')}; }`);
    }
    const defaultFont = t.fonts[0];
    const seen = new Set<string>();
    for (const ref of usedIcons) {
      if (!ref || !('cls' in ref) || seen.has(ref.cls)) continue;
      seen.add(ref.cls);
      const id = Object.keys(t.defs).find((k) => iconClass(k) === ref.cls);
      const def = id ? t.defs[id] : undefined;
      if (!def?.fontCharacter) continue;
      const font = def.fontId ?? defaultFont.id;
      const size = def.fontSize ?? t.fonts.find((f) => f.id === font)?.size;
      out.push(`.${ref.cls}::before { content: "${cssText(def.fontCharacter)}"; font-family: "jbcp-${cssText(font)}";`
        + `${def.fontColor ? ` color: ${cssText(def.fontColor)};` : ''}${size ? ` font-size: ${cssText(size)};` : ''} }`);
    }
    return out.join('\n');
  }

  private indexLanguages(): void {
    this.languageByExt.clear();
    this.languageByName.clear();
    for (const ext of vscode.extensions.all) {
      const langs: Array<{ id: string; extensions?: string[]; filenames?: string[] }> =
        ext.packageJSON?.contributes?.languages ?? [];
      for (const l of langs) {
        for (const e of l.extensions ?? []) this.languageByExt.set(e.toLowerCase(), l.id);
        for (const n of l.filenames ?? []) this.languageByName.set(n.toLowerCase(), l.id);
      }
    }
  }
}

function lowerKeys(rec: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec ?? {})) out[k.toLowerCase()] = v;
  return out;
}

function iconClass(id: string): string {
  return 'ic-' + id.replace(/[^a-zA-Z0-9_-]/g, (c) => '_' + c.charCodeAt(0).toString(16));
}

/** Strips characters that could break out of a CSS string or declaration. */
function cssText(s: string): string {
  return String(s).replace(/["\n\r;{}<>]/g, '');
}
