// Revisão de dependências de um pull request, sem depender do dependency graph do GitHub.
// Compara o package-lock.json do PR com o da branch base. Para cada entrada nova ou alterada
// (qualquer campo, não só a versão), obtém o manifesto da versão diretamente do registo npm
// e é a partir dele (não dos metadados do lockfile, controlados pelo PR) que verifica:
//   - a integridade do lockfile corresponde ao dist.integrity publicado;
//   - a licença está aprovada;
//   - não há scripts de instalação (preinstall/install/postinstall, binding.gyp) não autorizados.
// As vulnerabilidades são verificadas pelo `npm audit` no mesmo job.
//
// Uso: node .github/scripts/dependency-review.mjs <lockfile-base> [lockfile-pr]
import fs from 'node:fs';

const REGISTRY = 'https://registry.npmjs.org/';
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
// Pacotes autorizados a correr scripts de instalação (postinstall, node-gyp, etc.).
const ALLOWED_INSTALL_SCRIPTS = new Set(['@google/genai', 'esbuild', 'fsevents', 'protobufjs']);
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const NAME_RE = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** Aceita expressões SPDX simples: basta uma alternativa OR em que todas as partes AND são aceites. */
function isLicenseAllowed(expression) {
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
const sameEntry = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function readPackages(file) {
  const { packages } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return new Map(Object.entries(packages ?? {}).filter(([key]) => key !== ''));
}

async function fetchManifest(name, version) {
  const url = `${REGISTRY}${name.replace('/', '%2f')}/${version}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.ok) return await res.json();
      if (res.status === 404 || attempt >= 3) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt >= 3) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
}

/** Verifica uma entrada nova/alterada contra o manifesto publicado no registo. */
async function reviewEntry(key, pkg) {
  const errors = [];
  const name = pkg.name ?? packageName(key);
  if (pkg.link) return { name, errors: [`${key}: link não autorizado`] };
  if (!NAME_RE.test(name) || typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    return { name, errors: [`${key}: nome ou versão inválidos (${name}@${pkg.version})`] };
  }
  if (pkg.scripts) errors.push(`${name}@${pkg.version}: campo scripts inesperado no lockfile`);

  let manifest;
  try {
    manifest = await fetchManifest(name, pkg.version);
  } catch (err) {
    return {
      name,
      errors: [`${name}@${pkg.version}: manifesto indisponível no registo (${err.message})`],
    };
  }

  if (manifest.dist?.integrity !== pkg.integrity) {
    errors.push(
      `${name}@${pkg.version}: integridade do lockfile (${pkg.integrity}) difere da publicada (${manifest.dist?.integrity})`
    );
  }
  const license = typeof manifest.license === 'string' ? manifest.license : manifest.license?.type;
  if (!isLicenseAllowed(license)) {
    errors.push(`${name}@${pkg.version}: licença não aprovada (${license ?? 'sem licença'})`);
  }
  const scripts = INSTALL_SCRIPTS.filter((s) => manifest.scripts?.[s]);
  if (manifest.gypfile) scripts.push('binding.gyp');
  if (scripts.length > 0 && !ALLOWED_INSTALL_SCRIPTS.has(name)) {
    errors.push(
      `${name}@${pkg.version}: scripts de instalação não autorizados (${scripts.join(', ')})`
    );
  }
  return { name, license, errors };
}

const [basePath, headPath = 'package-lock.json'] = process.argv.slice(2);
if (!basePath) {
  console.error('Uso: dependency-review.mjs <lockfile-base> [lockfile-pr]');
  process.exit(2);
}

const base = readPackages(basePath);
const head = readPackages(headPath);
const removed = [...base.keys()].filter((key) => !head.has(key));
const changed = [...head].filter(([key, pkg]) => !sameEntry(base.get(key), pkg));

// Pedidos ao registo em lotes pequenos para não o sobrecarregar.
const results = [];
for (let i = 0; i < changed.length; i += 8) {
  const batch = changed.slice(i, i + 8);
  results.push(
    ...(await Promise.all(
      batch.map(async ([key, pkg]) => ({
        key,
        pkg,
        from: base.get(key),
        ...(await reviewEntry(key, pkg)),
      }))
    ))
  );
}

const errors = results.flatMap((r) => r.errors);
const status = (r) =>
  !r.from ? 'nova' : r.from.version === r.pkg.version ? 'metadados' : 'atualizada';
const row = (r) =>
  `| \`${r.name}\`${r.name !== packageName(r.key) ? ` (como \`${packageName(r.key)}\`)` : ''} | ${status(r)} | ${r.from?.version ?? '—'} | ${r.pkg.version} | ${r.license ?? '—'} | ${r.pkg.dev ? 'dev' : 'prod'} |`;
const summary = [
  '## Revisão de dependências',
  '',
  `${results.length} novas ou alteradas · ${removed.length} removidas (verificadas contra ${REGISTRY})`,
  '',
  ...(results.length > 0
    ? [
        '| Pacote | Alteração | De | Para | Licença | Tipo |',
        '| :-- | :-- | :-- | :-- | :-- | :-- |',
      ]
    : []),
  ...results.map(row),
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
