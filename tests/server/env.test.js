import { describe, it, expect, vi } from 'vitest';
import { loadEnvFile } from '../../server/env.js';

describe('server/env - loadEnvFile', () => {
  it('não faz nada quando o ficheiro não existe', () => {
    const load = vi.fn();
    expect(loadEnvFile('.env.inexistente', { exists: () => false, load })).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it('carrega o ficheiro quando existe', () => {
    const load = vi.fn();
    expect(loadEnvFile('.env.test', { exists: () => true, load })).toBe(true);
    expect(load).toHaveBeenCalledWith('.env.test');
  });

  it('regista um aviso e continua se o ficheiro for inválido', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn(() => {
      throw new Error('mau formato');
    });
    expect(loadEnvFile('.env', { exists: () => true, load })).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('usa process.loadEnvFile e fs.existsSync por omissão', () => {
    expect(loadEnvFile('/caminho/que/nao/existe/.env')).toBe(false);
  });
});
