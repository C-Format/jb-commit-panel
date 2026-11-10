// Syntax highlighting style built from the editor's color theme, with JetBrains-like fallbacks.
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { tags as t } from '@lezer/highlight';
import type { StyleSpec, SyntaxCategory, SyntaxPalette } from '../src/shared/protocol';

/** Darcula-like defaults used for categories the theme doesn't define. */
const DARK: SyntaxPalette = {
  keyword: { color: '#CC7832' }, string: { color: '#6A8759' }, escape: { color: '#CC7832' },
  regexp: { color: '#6A8759' }, number: { color: '#6897BB' }, constant: { color: '#CC7832' },
  comment: { color: '#808080', italic: true }, docComment: { color: '#629755', italic: true },
  function: { color: '#FFC66D' }, type: { color: '#B9A36E' }, property: { color: '#9876AA' },
  self: { color: '#94558D' }, tag: { color: '#E8BF6A' }, attribute: { color: '#BABABA' },
  annotation: { color: '#BBB529' }, macro: { color: '#BBB529' }, heading: { color: '#CC7832', bold: true },
  link: { color: '#287BDE' }, invalid: { color: '#BC3F3C' },
};

/** IntelliJ Light-like defaults. */
const LIGHT: SyntaxPalette = {
  keyword: { color: '#0033B3' }, string: { color: '#067D17' }, escape: { color: '#0037A6' },
  regexp: { color: '#067D17' }, number: { color: '#1750EB' }, constant: { color: '#0033B3' },
  comment: { color: '#8C8C8C', italic: true }, docComment: { color: '#8C8C8C', italic: true },
  function: { color: '#00627A' }, type: { color: '#000000' }, property: { color: '#871094' },
  self: { color: '#0033B3' }, tag: { color: '#0033B3' }, attribute: { color: '#174AD4' },
  annotation: { color: '#9E880D' }, macro: { color: '#9E880D' }, heading: { color: '#0033B3', bold: true },
  link: { color: '#006DCC' }, invalid: { color: '#F50000' },
};

export function buildHighlight(palette: SyntaxPalette, dark: boolean): Extension {
  const base = dark ? DARK : LIGHT;
  const s = (cat: SyntaxCategory) => {
    const spec: StyleSpec | undefined = palette[cat] ?? base[cat];
    if (!spec) return {};
    return {
      ...(spec.color ? { color: spec.color } : {}),
      ...(spec.italic ? { fontStyle: 'italic' } : {}),
      ...(spec.bold ? { fontWeight: 'bold' } : {}),
    };
  };
  return syntaxHighlighting(HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword, t.modifier], ...s('keyword') },
    { tag: [t.string, t.special(t.string), t.character, t.docString], ...s('string') },
    { tag: t.escape, ...s('escape') },
    { tag: t.regexp, ...s('regexp') },
    { tag: [t.number, t.integer, t.float], ...s('number') },
    { tag: [t.bool, t.null, t.atom, t.constant(t.variableName), t.standard(t.variableName)], ...s('constant') },
    { tag: [t.comment, t.lineComment, t.blockComment], ...s('comment') },
    { tag: t.docComment, ...s('docComment') },
    { tag: [t.function(t.variableName), t.function(t.definition(t.variableName)), t.function(t.propertyName)], ...s('function') },
    { tag: [t.typeName, t.className, t.definition(t.typeName), t.standard(t.typeName)], ...s('type') },
    { tag: [t.propertyName, t.definition(t.propertyName)], ...s('property') },
    { tag: [t.variableName, t.definition(t.variableName)], ...s('variable') },
    { tag: t.self, ...s('self') },
    { tag: t.namespace, ...s('namespace') },
    { tag: t.tagName, ...s('tag') },
    { tag: t.attributeName, ...s('attribute') },
    { tag: [t.meta, t.annotation], ...s('annotation') },
    { tag: t.macroName, ...s('macro') },
    { tag: t.heading, ...s('heading') },
    { tag: [t.link, t.url], ...s('link') },
    { tag: t.invalid, ...s('invalid') },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strong, fontWeight: 'bold' },
    { tag: t.strikethrough, textDecoration: 'line-through' },
  ]));
}
