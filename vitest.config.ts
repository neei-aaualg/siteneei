import path from 'path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const alias = { '@': path.resolve(__dirname, '.') };

// Código de backend sujeito à meta de cobertura de 100%.
export const BACKEND_COVERAGE_INCLUDE = ['server.js', 'server/**/*.js', 'scripts/**/*.js'];

export default defineConfig({
  plugins: [react()],
  resolve: { alias },
  test: {
    restoreMocks: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'backend',
          environment: 'node',
          include: ['tests/server/**/*.test.{js,ts}', 'tests/scripts/**/*.test.{js,ts}'],
        },
      },
      {
        extends: true,
        test: {
          name: 'frontend',
          environment: 'jsdom',
          setupFiles: ['./tests/setup.ts'],
          include: ['tests/**/*.test.{ts,tsx,js,jsx}'],
          exclude: ['tests/server/**', 'tests/scripts/**'],
          css: false,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: BACKEND_COVERAGE_INCLUDE,
      reporter: ['text', 'html', 'lcov', 'json-summary'],
      reportsDirectory: './coverage',
      thresholds: {
        lines: 100,
        branches: 100,
        functions: 100,
        statements: 100,
      },
    },
  },
});
