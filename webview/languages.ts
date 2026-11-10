// Picks a CodeMirror language for syntax highlighting by file name.
import { cpp } from '@codemirror/lang-cpp';
import { css } from '@codemirror/lang-css';
import { go } from '@codemirror/lang-go';
import { html } from '@codemirror/lang-html';
import { java } from '@codemirror/lang-java';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { StreamLanguage, type StreamParser } from '@codemirror/language';
import { csharp, dart, kotlin, objectiveC, scala } from '@codemirror/legacy-modes/mode/clike';
import { cmake } from '@codemirror/legacy-modes/mode/cmake';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { protobuf } from '@codemirror/legacy-modes/mode/protobuf';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import type { Extension } from '@codemirror/state';

const legacy = (p: StreamParser<unknown>) => () => StreamLanguage.define(p);

const BY_EXT: Record<string, () => Extension> = {
  js: () => javascript(), mjs: () => javascript(), cjs: () => javascript(),
  jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }), mts: () => javascript({ typescript: true }), cts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  py: () => python(), pyi: () => python(), pyw: () => python(),
  rs: () => rust(),
  c: () => cpp(), h: () => cpp(), cc: () => cpp(), cpp: () => cpp(), cxx: () => cpp(), hpp: () => cpp(), hh: () => cpp(), hxx: () => cpp(), ino: () => cpp(),
  json: () => json(), jsonc: () => json(), json5: () => json(),
  md: () => markdown(), markdown: () => markdown(),
  html: () => html(), htm: () => html(), vue: () => html(), svelte: () => html(),
  css: () => css(), scss: () => css(), less: () => css(),
  yaml: () => yaml(), yml: () => yaml(),
  xml: () => xml(), svg: () => xml(), xaml: () => xml(), plist: () => xml(), csproj: () => xml(), xsd: () => xml(),
  sql: () => sql(),
  java: () => java(),
  go: () => go(),
  kt: legacy(kotlin), kts: legacy(kotlin),
  cs: legacy(csharp), scala: legacy(scala), dart: legacy(dart), m: legacy(objectiveC),
  swift: legacy(swift), rb: legacy(ruby), lua: legacy(lua),
  sh: legacy(shell), bash: legacy(shell), zsh: legacy(shell),
  toml: legacy(toml), ini: legacy(properties), cfg: legacy(properties), properties: legacy(properties), env: legacy(properties),
  diff: legacy(diff), patch: legacy(diff), ps1: legacy(powerShell), psm1: legacy(powerShell),
  cmake: legacy(cmake), proto: legacy(protobuf), dockerfile: legacy(dockerFile),
};

const BY_NAME: Record<string, () => Extension> = {
  dockerfile: legacy(dockerFile), 'cmakelists.txt': legacy(cmake), 'nginx.conf': legacy(nginx),
  '.env': legacy(properties), '.gitignore': legacy(properties), '.editorconfig': legacy(properties),
  '.bashrc': legacy(shell), '.zshrc': legacy(shell), '.profile': legacy(shell),
  'cargo.lock': legacy(toml), 'poetry.lock': legacy(toml),
};

const cache = new Map<string, Extension | null>();

export function languageFor(path: string): Extension | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  const key = BY_NAME[name] ? `n:${name}` : `e:${ext}`;
  if (!cache.has(key)) {
    const make = BY_NAME[name] ?? BY_EXT[ext] ?? (name.startsWith('dockerfile') ? BY_NAME.dockerfile : undefined);
    cache.set(key, make ? make() : null);
  }
  return cache.get(key) ?? null;
}
