// @vitest-environment node
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackup, runCli, main } from '../../scripts/backup-db.js';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('SQLite Backup & Integrity (createBackup)', () => {
  const tempDir = path.resolve(__dirname, '../../data/test-backup-tmp');
  const tempDbPath = path.join(tempDir, 'test-source.db');
  const tempTargetPath = path.join(tempDir, 'test-target.db');

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('cria com sucesso um snapshot atómico e valida a integridade', () => {
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    // Cria uma base de dados SQLite de teste
    const db = new DatabaseSync(tempDbPath);
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO users (name) VALUES ('Test Student');
    `);
    db.close();

    const result = createBackup({
      sourcePath: tempDbPath,
      targetPath: tempTargetPath,
      verbose: false,
    });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(tempTargetPath)).toBe(true);
    expect(result.sizeBytes).toBeGreaterThan(0);

    // Verifica que os dados no backup estão intactos
    const backupDb = new DatabaseSync(tempTargetPath, { readOnly: true });
    const rows = backupDb.prepare('SELECT * FROM users;').all();
    backupDb.close();

    expect(rows).toEqual([{ id: 1, name: 'Test Student' }]);
  });

  it('lança erro se a base de dados de origem não existir', () => {
    expect(() =>
      createBackup({
        sourcePath: path.join(tempDir, 'non-existent.db'),
        targetPath: tempTargetPath,
        verbose: false,
      })
    ).toThrow(/Base de dados de origem não encontrada/);
  });
});

describe('createBackup - casos de erro e opções', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neei-backup-'));
  const source = path.join(dir, 'src.db');
  const seed = new DatabaseSync(source);
  seed.exec('CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);');
  seed.close();

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('gera um nome com timestamp em backupDir quando não há destino', () => {
    const backupDir = path.join(dir, 'auto');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = createBackup({ sourcePath: source, backupDir });
    expect(path.dirname(result.targetPath)).toBe(backupDir);
    expect(path.basename(result.targetPath)).toMatch(/^activities-snapshot-.*\.db$/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Integridade: OK'));
  });

  it('substitui um ficheiro de destino existente', () => {
    const target = path.join(dir, 'existing.db');
    fs.writeFileSync(target, 'lixo');
    expect(createBackup({ sourcePath: source, targetPath: target, verbose: false }).ok).toBe(true);
  });

  it('usa DATABASE_PATH por omissão', () => {
    const original = process.env.DATABASE_PATH;
    process.env.DATABASE_PATH = path.join(dir, 'nao-existe.db');
    expect(() => createBackup({ verbose: false })).toThrow(/nao-existe\.db/);
    if (original === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = original;
  });

  it('sem DATABASE_PATH usa data/activities.db do projeto', () => {
    const original = process.env.DATABASE_PATH;
    delete process.env.DATABASE_PATH;
    let source;
    try {
      source = createBackup({
        targetPath: path.join(dir, 'default.db'),
        verbose: false,
      }).sourcePath;
    } catch (err) {
      source = err.message;
    }
    expect(source).toContain(path.join('data', 'activities.db'));
    if (original !== undefined) process.env.DATABASE_PATH = original;
  });

  it('falha se o VACUUM INTO não criar o ficheiro', () => {
    const openDb = () => ({ exec: () => {}, close: () => {} });
    expect(() =>
      createBackup({
        sourcePath: source,
        targetPath: path.join(dir, 'x.db'),
        verbose: false,
        openDb,
      })
    ).toThrow(/não foi criado/);
  });

  it('remove o snapshot e falha quando a verificação de integridade não passa', () => {
    const target = path.join(dir, 'corrupt.db');
    const closes = [];
    const openDb = (file, options) => {
      if (options?.readOnly) {
        return {
          prepare: () => ({ all: () => [{ integrity_check: 'page 2 is never used' }] }),
          close: () => closes.push('check'),
        };
      }
      return {
        exec: () => fs.writeFileSync(target, 'snapshot'),
        close: () => closes.push('source'),
      };
    };
    expect(() =>
      createBackup({ sourcePath: source, targetPath: target, verbose: false, openDb })
    ).toThrow(/integridade/);
    expect(fs.existsSync(target)).toBe(false);
    expect(closes).toEqual(['source', 'check']);
  });

  it('propaga erros de abertura sem tentar fechar ligações inexistentes', () => {
    const openDb = () => {
      throw new Error('locked');
    };
    expect(() =>
      createBackup({
        sourcePath: source,
        targetPath: path.join(dir, 'y.db'),
        verbose: false,
        openDb,
      })
    ).toThrow('locked');
  });

  it('propaga erros na abertura da verificação de integridade', () => {
    const target = path.join(dir, 'z.db');
    const openDb = (file, options) => {
      if (options?.readOnly) throw new Error('ro-fail');
      return { exec: () => fs.writeFileSync(target, 's'), close: () => {} };
    };
    expect(() =>
      createBackup({ sourcePath: source, targetPath: target, verbose: false, openDb })
    ).toThrow('ro-fail');
  });
});

describe('backup-db CLI', () => {
  it('modo JSON imprime o resultado e devolve 0', () => {
    const log = vi.fn();
    const backup = vi.fn(() => ({ ok: true }));
    expect(runCli(['out.db', '--json'], { backup, log })).toBe(0);
    expect(backup).toHaveBeenCalledWith({ targetPath: 'out.db', verbose: false });
    expect(log).toHaveBeenCalledWith('{"ok":true}');
  });

  it('modo normal não imprime JSON', () => {
    const log = vi.fn();
    const backup = vi.fn(() => ({ ok: true }));
    expect(runCli([], { backup, log })).toBe(0);
    expect(backup).toHaveBeenCalledWith({ targetPath: undefined, verbose: true });
    expect(log).not.toHaveBeenCalled();
  });

  it('erros devolvem 1, em JSON ou texto', () => {
    const error = vi.fn();
    const backup = () => {
      throw new Error('falhou');
    };
    expect(runCli(['--json'], { backup, error })).toBe(1);
    expect(error).toHaveBeenCalledWith('{"ok":false,"error":"falhou"}');
    expect(runCli([], { backup, error })).toBe(1);
    expect(error).toHaveBeenLastCalledWith('falhou');
  });

  it('runCli usa createBackup e a consola por omissão', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = process.env.DATABASE_PATH;
    process.env.DATABASE_PATH = '/nao/existe.db';
    expect(runCli(['--json'])).toBe(1);
    expect(error).toHaveBeenCalled();
    if (original === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = original;
  });

  it('main só executa quando o script é chamado diretamente', () => {
    const exit = vi.fn();
    const backup = vi.fn(() => ({ ok: true }));
    main({ argv: ['node', '/outro/script.js'], exit, backup });
    expect(exit).not.toHaveBeenCalled();

    const scriptPath = path.resolve(__dirname, '../../scripts/backup-db.js');
    main({ argv: ['node', scriptPath, '--json'], exit, backup, log: () => {} });
    expect(exit).toHaveBeenCalledWith(0);
  });
});
