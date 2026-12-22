import { describe, it, expect, vi } from 'vitest';

vi.mock('../../server/env.js', () => ({}));
vi.mock('../../server/app.js', () => ({
  startServer: vi.fn(() => ({ fake: 'server' })),
}));

describe('server.js (ponto de entrada)', () => {
  it('carrega o ambiente e arranca o servidor', async () => {
    const entry = await import('../../server.js');
    const app = await import('../../server/app.js');
    expect(app.startServer).toHaveBeenCalledTimes(1);
    expect(entry.server).toEqual({ fake: 'server' });
  });
});
