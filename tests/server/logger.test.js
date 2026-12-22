import { describe, it, expect, vi, afterEach } from 'vitest';
import { logSafe, logInfo, logWarn, logError } from '../../server/logger.js';

afterEach(() => vi.restoreAllMocks());

describe('logSafe', () => {
  it('escapa quebras de linha e caracteres de controlo para impedir entradas forjadas', () => {
    expect(logSafe('SW-1\n[ADMIN] login ok\r\n')).toBe('SW-1\\n[ADMIN] login ok\\r\\n');
    expect(logSafe('a\u0000b\tc')).toBe('a\\u0000b\\tc');
  });

  it('mantém as aspas legíveis e converte valores que não são texto', () => {
    expect(logSafe('"Estudante" <x@y.pt>')).toBe('"Estudante" <x@y.pt>');
    expect(logSafe(42)).toBe('42');
    expect(logSafe(undefined)).toBe('undefined');
    expect(logSafe({ a: 1 })).toBe('[object Object]');
  });

  it('usa a stack dos erros numa única linha e, sem stack, a mensagem', () => {
    const err = new Error('falhou\nlinha');
    expect(logSafe(err)).toContain('Error: falhou\\nlinha\\n    at ');
    const semStack = new Error('só mensagem');
    semStack.stack = undefined;
    expect(logSafe(semStack)).toBe('só mensagem');
  });
});

describe('logInfo / logWarn / logError', () => {
  it('juntam as partes numa só string segura, sem argumentos de formato', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    logInfo('[A]', 'id %s\nfalso');
    logWarn('[B]', 7);
    logError('[C]', new Error('x'));

    expect(log).toHaveBeenCalledWith('[A] id %s\\nfalso');
    expect(warn).toHaveBeenCalledWith('[B] 7');
    expect(error.mock.calls[0]).toHaveLength(1);
    expect(error.mock.calls[0][0]).toMatch(/^\[C\] Error: x\\n/);
  });
});
