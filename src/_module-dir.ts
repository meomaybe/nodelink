/**
 * Directory of the currently executing module tree.
 * `scripts/postbuild.mjs` replaces the emitted `_module-dir.js` in `dist/esm` and `dist/cjs`
 * with format-specific implementations (`import.meta.url` vs `__dirname`); the source value
 * below is used by tests/tsx runs from the project root.
 */
export const moduleDir: string = process.cwd();
