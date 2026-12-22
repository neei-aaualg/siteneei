import fs from 'node:fs';

/**
 * Carrega variáveis de um ficheiro .env (desenvolvimento local), se existir.
 * Tem de ser importado ANTES dos restantes módulos do servidor, porque alguns
 * (ex.: auth.js) leem process.env no momento em que são importados.
 */
export function loadEnvFile(
  file = '.env',
  { exists = fs.existsSync, load = process.loadEnvFile } = {}
) {
  if (!exists(file)) return false;
  try {
    load(file);
    return true;
  } catch (err) {
    console.warn(`[ENV] Não foi possível carregar ${file}:`, err.message);
    return false;
  }
}

loadEnvFile();
