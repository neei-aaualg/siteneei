import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ASSETS_DIR = path.resolve(__dirname, '../public/assets');
const CONVERTIBLE = new Set(['.png', '.jpg', '.jpeg']);

export async function sharpToWebp(source, target) {
  const { default: sharp } = await import('sharp');
  await sharp(source).webp({ quality: 82, effort: 4 }).toFile(target);
}

const kb = (bytes) => (bytes / 1024).toFixed(0);
const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(2);
const percent = (orig, webp) => (orig > 0 ? ((1 - webp / orig) * 100).toFixed(1) : '0.0');

/**
 * Converte recursivamente PNG/JPEG em WebP (ao lado do original).
 */
export async function processDirectory(
  dir,
  { convert = sharpToWebp, log = console.log, rootDir = dir } = {}
) {
  const totals = { totalOrig: 0, totalWebp: 0, convertedCount: 0 };

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await processDirectory(fullPath, { convert, log, rootDir });
      totals.totalOrig += sub.totalOrig;
      totals.totalWebp += sub.totalWebp;
      totals.convertedCount += sub.convertedCount;
      continue;
    }

    const ext = path.extname(entry.name);
    if (!CONVERTIBLE.has(ext.toLowerCase())) continue;

    const webpPath = path.join(dir, `${path.basename(entry.name, ext)}.webp`);
    const origSize = fs.statSync(fullPath).size;
    await convert(fullPath, webpPath);
    const webpSize = fs.statSync(webpPath).size;

    log(
      `✓ ${path.relative(rootDir, fullPath)}: ${kb(origSize)}KB -> ${kb(webpSize)}KB (-${percent(origSize, webpSize)}%)`
    );
    totals.totalOrig += origSize;
    totals.totalWebp += webpSize;
    totals.convertedCount++;
  }

  return totals;
}

export async function convertAssets({
  assetsDir = DEFAULT_ASSETS_DIR,
  convert,
  log = console.log,
} = {}) {
  log('--- A converter imagens em public/assets para WebP ---');
  const result = await processDirectory(assetsDir, { convert, log });
  log('----------------------------------------------------');
  log(`Total de ficheiros convertidos: ${result.convertedCount}`);
  log(`Tamanho original: ${mb(result.totalOrig)} MB`);
  log(`Tamanho WebP: ${mb(result.totalWebp)} MB`);
  log(
    `Redução global: -${percent(result.totalOrig, result.totalWebp)}% (${mb(result.totalOrig - result.totalWebp)} MB poupados)`
  );
  return result;
}

export async function main({ argv = process.argv, ...options } = {}) {
  if (!isMainModule(import.meta.url, argv[1])) return null;
  return convertAssets(options);
}

await main();
