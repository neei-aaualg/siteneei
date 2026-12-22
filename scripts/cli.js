import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Indica se o módulo `importMetaUrl` foi executado diretamente (`node script.js`).
 */
export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  return Boolean(argv1) && path.resolve(argv1) === fileURLToPath(importMetaUrl);
}
