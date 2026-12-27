// Post-build: mark CJS tree as CommonJS, emit format-specific _module-dir.js, copy CJS types.
import { mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
mkdirSync(join(root, 'dist', 'cjs'), { recursive: true });
writeFileSync(join(root, 'dist', 'cjs', 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2));

writeFileSync(
  join(root, 'dist', 'esm', '_module-dir.js'),
  [
    "import { fileURLToPath } from 'node:url';",
    "import { dirname } from 'node:path';",
    'export const moduleDir = dirname(fileURLToPath(import.meta.url));',
    '',
  ].join('\n'),
);
writeFileSync(
  join(root, 'dist', 'cjs', '_module-dir.js'),
  [
    "'use strict';",
    "Object.defineProperty(exports, '__esModule', { value: true });",
    'exports.moduleDir = __dirname;',
    '',
  ].join('\n'),
);

rmSync(join(root, 'dist', 'types-cjs'), { recursive: true, force: true });
cpSync(join(root, 'dist', 'types'), join(root, 'dist', 'types-cjs'), { recursive: true });
writeFileSync(
  join(root, 'dist', 'types-cjs', 'package.json'),
  JSON.stringify({ type: 'commonjs' }, null, 2),
);
console.log('postbuild: wrote dist/cjs/package.json, _module-dir.js shims and dist/types-cjs');
