import { createRequire } from 'node:module';
import { join } from 'node:path';
import { moduleDir } from './_module-dir.js';

/**
 * Requires a CommonJS package (e.g. `opusscript`) resolving from the NodeLink install first,
 * then from the caller's working directory. Works identically in ESM and CJS builds.
 */
export function requireFromModule<T = unknown>(specifier: string): T {
  const bases = [join(moduleDir, 'noop.js'), join(process.cwd(), 'noop.js')];
  let lastErr: unknown;
  for (const base of bases) {
    try {
      return createRequire(base)(specifier) as T;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Dynamically imports an optional ESM/CJS dependency, returning null when unavailable. */
export async function optionalImport<T = unknown>(specifier: string): Promise<T | null> {
  try {
    const mod = (await import(specifier)) as T & { default?: T };
    return (mod && typeof mod === 'object' && 'default' in mod && mod.default !== undefined
      ? mod.default
      : mod) as T;
  } catch {
    return null;
  }
}
