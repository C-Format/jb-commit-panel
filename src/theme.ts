// Reads syntax colors from the active VS Code color theme so the diff matches the editor.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parse } from 'jsonc-parser';
import * as vscode from 'vscode';
import type { StyleSpec, SyntaxCategory, SyntaxPalette } from './shared/protocol';

interface Rule {
  selectors: string[];
  foreground?: string;
  fontStyle?: string;
}

interface ThemeData {
  rules: Rule[];
  semantic: Record<string, unknown>;
}

/** TextMate scopes to try for each category, most specific first. */
const SCOPES: Record<SyntaxCategory, string[]> = {
  keyword: ['keyword.control', 'keyword', 'storage.type', 'storage.modifier'],
  string: ['string.quoted.double', 'string.quoted', 'string'],
  escape: ['constant.character.escape'],
  regexp: ['string.regexp'],
  number: ['constant.numeric'],
  constant: ['constant.language', 'constant'],
  comment: ['comment.line', 'comment'],
  docComment: ['comment.block.documentation', 'comment.block', 'comment'],
  function: ['entity.name.function', 'support.function'],
  type: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class'],
  property: ['variable.other.property', 'variable.other.object.property', 'support.type.property-name', 'meta.property-name'],
  variable: ['variable.other.readwrite', 'variable.other', 'variable'],
  parameter: ['variable.parameter'],
  self: ['variable.language'],
  namespace: ['entity.name.namespace', 'entity.name.module'],
  tag: ['entity.name.tag'],
  attribute: ['entity.other.attribute-name'],
  annotation: ['meta.decorator', 'entity.name.function.decorator', 'meta.attribute', 'storage.type.annotation'],
  macro: ['entity.name.function.macro', 'entity.name.function.preprocessor', 'meta.preprocessor'],
  heading: ['markup.heading', 'entity.name.section'],
  link: ['markup.underline.link'],
  invalid: ['invalid'],
};

/** Semantic token types that override TextMate colors when the theme defines them. */
const SEMANTIC: Partial<Record<SyntaxCategory, string[]>> = {
  keyword: ['keyword'],
  string: ['string'],
  number: ['number'],
  comment: ['comment'],
  function: ['function', 'method'],
  type: ['class', 'type', 'struct'],
  property: ['property'],
  variable: ['variable'],
  parameter: ['parameter'],
  self: ['selfKeyword'],
  namespace: ['namespace'],
  annotation: ['decorator'],
  macro: ['macro'],
  regexp: ['regexp'],
};

export async function loadSyntaxPalette(): Promise<SyntaxPalette> {
  const file = findColorThemeFile();
  if (!file) return {};
  try {
    const data: ThemeData = { rules: [], semantic: {} };
    await loadThemeFile(file, data, 0);
    return buildPalette(data);
  } catch {
    return {};
  }
}

function findColorThemeFile(): string | undefined {
  const config = vscode.workspace.getConfiguration();
  let id = config.get<string>('workbench.colorTheme');
  if (config.get<boolean>('window.autoDetectColorScheme')) {
    const kind = vscode.window.activeColorTheme.kind;
    id = kind === vscode.ColorThemeKind.Light
      ? config.get<string>('workbench.preferredLightColorTheme')
      : kind === vscode.ColorThemeKind.HighContrast
        ? config.get<string>('workbench.preferredHighContrastColorTheme')
        : kind === vscode.ColorThemeKind.HighContrastLight
          ? config.get<string>('workbench.preferredHighContrastLightColorTheme')
          : config.get<string>('workbench.preferredDarkColorTheme');
  }
  if (!id) return undefined;
  for (const ext of vscode.extensions.all) {
    const themes: Array<{ id?: string; label?: string; path?: string }> = ext.packageJSON?.contributes?.themes ?? [];
    for (const t of themes) {
      if (t.path && (t.id === id || t.label === id)) return path.join(ext.extensionPath, t.path);
    }
  }
  return undefined;
}

async function readJsonc(file: string): Promise<any> {
  return parse(await fs.readFile(file, 'utf8'), [], { allowTrailingComma: true });
}

async function loadThemeFile(file: string, data: ThemeData, depth: number): Promise<void> {
  const json = await readJsonc(file);
  if (!json || typeof json !== 'object') return;
  if (typeof json.include === 'string' && depth < 5) {
    await loadThemeFile(path.resolve(path.dirname(file), json.include), data, depth + 1);
  }
  let tokenColors = json.tokenColors;
  if (typeof tokenColors === 'string' && tokenColors.endsWith('.json')) {
    const sub = await readJsonc(path.resolve(path.dirname(file), tokenColors));
    tokenColors = Array.isArray(sub) ? sub : sub?.tokenColors;
  }
  if (Array.isArray(tokenColors)) {
    for (const r of tokenColors) {
      const scope = r?.scope;
      const selectors = (Array.isArray(scope) ? scope : typeof scope === 'string' ? scope.split(',') : [])
        .map((s: unknown) => String(s).trim())
        .filter((s: string) => s && !s.includes(' ')); // skip descendant selectors like "source.python string"
      if (selectors.length) {
        data.rules.push({ selectors, foreground: r.settings?.foreground, fontStyle: r.settings?.fontStyle });
      }
    }
  }
  if (json.semanticTokenColors && typeof json.semanticTokenColors === 'object') {
    Object.assign(data.semantic, json.semanticTokenColors);
  }
}

/** TextMate-style lookup: the longest matching scope prefix wins, later rules win ties. */
function lookup(rules: Rule[], scope: string, prop: 'foreground' | 'fontStyle'): string | undefined {
  let best: string | undefined;
  let bestLen = -1;
  for (const r of rules) {
    const value = r[prop];
    if (value === undefined) continue;
    for (const sel of r.selectors) {
      if ((scope === sel || scope.startsWith(sel + '.')) && sel.length >= bestLen) {
        best = value;
        bestLen = sel.length;
      }
    }
  }
  return best;
}

function toSpec(color: string | undefined, fontStyle: string | undefined): StyleSpec | undefined {
  if (!color && !fontStyle) return undefined;
  const spec: StyleSpec = {};
  if (color) spec.color = color;
  if (fontStyle?.includes('italic')) spec.italic = true;
  if (fontStyle?.includes('bold')) spec.bold = true;
  return spec;
}

function buildPalette(data: ThemeData): SyntaxPalette {
  const palette: SyntaxPalette = {};
  for (const [cat, scopes] of Object.entries(SCOPES) as [SyntaxCategory, string[]][]) {
    for (const scope of scopes) {
      const fg = lookup(data.rules, scope, 'foreground');
      if (fg) {
        const spec = toSpec(fg, lookup(data.rules, scope, 'fontStyle'));
        if (spec) palette[cat] = spec;
        break;
      }
    }
  }
  for (const [cat, types] of Object.entries(SEMANTIC) as [SyntaxCategory, string[]][]) {
    for (const t of types) {
      const v = data.semantic[t];
      const spec = typeof v === 'string'
        ? toSpec(v, undefined)
        : v && typeof v === 'object'
          ? toSpec((v as any).foreground, (v as any).fontStyle ?? [(v as any).italic && 'italic', (v as any).bold && 'bold'].filter(Boolean).join(' '))
          : undefined;
      if (spec?.color) {
        palette[cat] = { ...palette[cat], ...spec };
        break;
      }
    }
  }
  return palette;
}
