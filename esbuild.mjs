// Builds the extension host bundle (dist/extension.js) and the webview bundle (media/webview.js + .css).
// The production build also writes ThirdPartyNotices.txt: the licenses of the packages bundled in.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

const common = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  metafile: production,
  logLevel: 'info',
};

const configs = [
  {
    ...common,
    entryPoints: ['src/extension.ts'],
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    // jsonc-parser's default UMD build uses dynamic requires that esbuild can't bundle; use its ESM build.
    mainFields: ['module', 'main'],
  },
  {
    ...common,
    entryPoints: ['webview/main.ts'],
    platform: 'browser',
    format: 'iife',
    target: 'chrome120',
    outfile: 'media/webview.js',
    loader: { '.ttf': 'file' },
  },
];

/** ThirdPartyNotices.txt from the packages that actually ended up in the bundles. */
function writeNotices(results) {
  const packages = new Set();
  for (const r of results) {
    for (const input of Object.keys(r.metafile.inputs)) {
      const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (m) packages.add(m[1]);
    }
  }
  // Packages with the very same license text are listed together (e.g. all of CodeMirror).
  const byText = new Map();
  for (const name of [...packages].sort()) {
    const dir = path.join('node_modules', name);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const files = fs.readdirSync(dir).filter((f) => /^licen[cs]e/i.test(f)).sort();
    if (!files.length) throw new Error(`No license file in ${dir}`);
    const text = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim()).join('\n\n');
    const entry = byText.get(text) ?? { text, packages: [] };
    entry.packages.push(`${name} ${pkg.version} (${pkg.license})`);
    byText.set(text, entry);
  }
  const parts = [...byText.values()].map((e) => `${e.packages.join('\n')}\n\n${e.text}`);
  const header = 'JB Commit Panel includes the following third-party software. Their licenses follow.\n';
  fs.writeFileSync('ThirdPartyNotices.txt', `${header}\n${parts.join(`\n\n${'-'.repeat(72)}\n\n`)}\n`);
  console.log(`  ThirdPartyNotices.txt  ${packages.size} packages`);
}

if (watch) {
  for (const config of configs) await (await esbuild.context(config)).watch();
} else {
  const results = await Promise.all(configs.map((config) => esbuild.build(config)));
  if (production) writeNotices(results);
}
