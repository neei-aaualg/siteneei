// Revisão de dependências de um pull request, sem depender do dependency graph do GitHub.
// Compara o package-lock.json do PR com o da branch base e, para cada pacote novo ou
// atualizado, exige uma licença aprovada e bloqueia scripts de instalação não autorizados.
// As vulnerabilidades são verificadas pelo `npm audit` no mesmo job.
//
// Uso: node .github/scripts/dependency-review.mjs <lockfile-base> [lockfile-pr]
import fs from 'node:fs';

// Licenças permissivas aceites. LGPL é aceite por ser usada apenas via ligação dinâmica
// (binários do libvips do sharp, já presentes no projeto).
const ALLOWED_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC-BY-4.0',
  'CC0-1.0',
  'ISC',
  'LGPL-3.0-or-later',
  'MIT',
  'MIT-0',
  'Python-2.0',
  'Unlicense',
  'Zlib',
]);
// Pacotes autorizados a correr scripts de instalação (postinstall, etc.).
const ALLOWED_INSTALL_SCRIPTS = new Set(['@google/genai', 'esbuild', 'fsevents', 'protobufjs']);

/** Aceita expressões SPDX simples: basta uma alternativa OR em que todas as partes AND são aceites. */
export function isLicenseAllowed(expression) {
  if (typeof expression !== 'string' || !expression.trim()) return false;
  return expression
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+/)
    .some((alternative) =>
      alternative
        .trim()
        .split(/\s+AND\s+/)
        .every((id) => ALLOWED_LICENSES.has(id.trim()))
    );
}

const packageName = (key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);

function readPackages(file) {
  const { packages } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return new Map(Object.entries(packages ?? {}).filter(([key]) => key !== ''));
}

const [basePath, headPath = 'package-lock.json'] = process.argv.slice(2);
if (!basePath) {
  console.error('Uso: dependency-review.mjs <lockfile-base> [lockfile-pr]');
  process.exit(2);
}

const base = readPackages(basePath);
const head = readPackages(headPath);
const added = [];
const updated = [];
const removed = [...base.keys()].filter((key) => !head.has(key));
const errors = [];

for (const [key, pkg] of head) {
  const previous = base.get(key);
  if (previous && previous.version === pkg.version) continue;
  (previous ? updated : added).push({ key, pkg, from: previous?.version });

  const name = pkg.name ?? packageName(key);
  if (!isLicenseAllowed(pkg.license)) {
    errors.push(`${name}@${pkg.version}: licença não aprovada (${pkg.license ?? 'sem licença'})`);
  }
  if (pkg.hasInstallScript && !ALLOWED_INSTALL_SCRIPTS.has(name)) {
    errors.push(`${name}@${pkg.version}: script de instalação não autorizado`);
  }
}

const row = ({ key, pkg, from }) =>
  `| \`${packageName(key)}\` | ${from ?? '—'} | ${pkg.version} | ${pkg.license ?? '—'} | ${pkg.dev ? 'dev' : 'prod'} |`;
const summary = [
  '## Revisão de dependências',
  '',
  `${added.length} adicionadas · ${updated.length} atualizadas · ${removed.length} removidas`,
  '',
  ...(added.length + updated.length > 0
    ? ['| Pacote | De | Para | Licença | Tipo |', '| :-- | :-- | :-- | :-- | :-- |']
    : []),
  ...added.map(row),
  ...updated.map(row),
  '',
  ...(errors.length > 0
    ? ['### ❌ Problemas', '', ...errors.map((e) => `- ${e}`)]
    : ['✅ Sem problemas.']),
].join('\n');

console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
process.exit(errors.length > 0 ? 1 : 0);
