import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  processDirectory,
  convertAssets,
  main,
  sharpToWebp,
  DEFAULT_ASSETS_DIR,
} from '../../scripts/convert-to-webp.js';
import { isMainModule } from '../../scripts/cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-webp-'));
fs.mkdirSync(path.join(dir, 'sub'));
fs.writeFileSync(path.join(dir, 'a.png'), Buffer.alloc(2048));
fs.writeFileSync(path.join(dir, 'sub', 'b.JPG'), Buffer.alloc(1024));
fs.writeFileSync(path.join(dir, 'c.jpeg'), Buffer.alloc(1024));
fs.writeFileSync(path.join(dir, 'ignore.svg'), '<svg/>');

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const fakeConvert = vi.fn(async (src, dst) => {
  fs.writeFileSync(dst, Buffer.alloc(Math.floor(fs.statSync(src).size / 2)));
});

describe('convert-to-webp', () => {
  it('converte PNG/JPEG recursivamente e ignora outros formatos', async () => {
    const log = vi.fn();
    const result = await processDirectory(dir, { convert: fakeConvert, log });
    expect(result).toEqual({ totalOrig: 4096, totalWebp: 2048, convertedCount: 3 });
    expect(fs.existsSync(path.join(dir, 'sub', 'b.webp'))).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(path.join('sub', 'b.JPG')));
    expect(fakeConvert).not.toHaveBeenCalledWith(
      expect.stringContaining('ignore.svg'),
      expect.anything()
    );
  });

  it('convertAssets imprime o resumo, mesmo sem imagens (sem dividir por zero)', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-webp-empty-'));
    const log = vi.fn();
    const result = await convertAssets({ assetsDir: empty, convert: fakeConvert, log });
    expect(result.convertedCount).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Redução global: -0.0%'));
    fs.rmSync(empty, { recursive: true });
  });

  it('convertAssets usa a consola e a pasta por omissão quando indicado', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await convertAssets({ assetsDir: dir, convert: fakeConvert });
    expect(log).toHaveBeenCalled();
    expect(DEFAULT_ASSETS_DIR).toMatch(/public[\\/]assets$/);
  });

  it('processDirectory usa console.log por omissão', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await processDirectory(dir, { convert: fakeConvert });
    expect(log).toHaveBeenCalled();
  });

  it('main só converte quando executado diretamente', async () => {
    expect(await main({ argv: ['node', '/outro.js'] })).toBeNull();
    const script = path.resolve(__dirname, '../../scripts/convert-to-webp.js');
    const result = await main({
      argv: ['node', script],
      assetsDir: dir,
      convert: fakeConvert,
      log: () => {},
    });
    expect(result?.convertedCount).toBe(3);
  });

  it('sharpToWebp gera um WebP real com o sharp', async () => {
    const sharp = (await import('sharp')).default;
    const src = path.join(dir, 'real.png');
    await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } })
      .png()
      .toFile(src);
    const dst = path.join(dir, 'real.webp');
    await sharpToWebp(src, dst);
    expect(fs.readFileSync(dst).subarray(8, 12).toString()).toBe('WEBP');
  });
});

describe('isMainModule', () => {
  it('compara o caminho do script com o módulo', () => {
    const url = new URL('../../scripts/cli.js', import.meta.url).href;
    expect(isMainModule(url, fileURLToPath(url))).toBe(true);
    expect(isMainModule(url, '/outro.js')).toBe(false);
    expect(isMainModule(url, undefined)).toBe(false);
    expect(isMainModule(url)).toBe(false);
  });
});
