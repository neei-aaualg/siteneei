// Revisão de dependências de um pull request, sem depender do dependency graph do GitHub.
// Compara o package-lock.json do PR com o da branch base. Para cada entrada nova ou alterada
// (qualquer campo, não só a versão), extrai o pacote publicado com o `pacote` do npm (integridade
// verificada contra o lockfile) e é a partir do package.json do próprio pacote (e também do manifesto
// do registo, para detetar manifest confusion) que verifica:
//   - a integridade do lockfile corresponde ao tarball e ao dist.integrity publicado;
//   - a licença está aprovada;
//   - não há scripts de instalação (preinstall/install/postinstall, binding.gyp) não autorizados;
//   - não há dependências agrupadas (bundled) não autorizadas.
// As vulnerabilidades são verificadas pelo `npm audit` no mesmo job.
//
// Uso: node .github/scripts/dependency-review.mjs <lockfile-base> [lockfile-pr]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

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
  // Copyleft fraco ao nível do ficheiro: sem obrigações ao usar o pacote sem o modificar
  // (ex.: lightningcss, usado pelo Vite 8 apenas no build).
  'MPL-2.0',
  'Python-2.0',
  'Unlicense',
  'Zlib',
]);
// Pacotes autorizados a correr scripts de instalação (postinstall, node-gyp, etc.).
const ALLOWED_INSTALL_SCRIPTS = new Set(['@google/genai', 'esbuild', 'fsevents', 'protobufjs']);
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
// Pacotes autorizados a incluir dependências agrupadas (bundleDependencies / node_modules).
const ALLOWED_BUNDLED = new Set();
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

async function fetchWithRetry(url, accept) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept } });
      if (res.ok) return res;
      if (res.status === 404 || attempt >= 3) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt >= 3) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
}

async function fetchManifest(name, version) {
  const res = await fetchWithRetry(
    `${REGISTRY}${encodeURIComponent(name)}/${version}`,
    'application/json'
  );
  return res.json();
}

// Extração com o `pacote` do próprio npm (o mesmo código e o mesmo parser de tar, node-tar,
// usados por `npm install`), para não haver diferenças de interpretação do arquivo.
// No CI vem com o npm instalado globalmente; PACOTE_PATH permite indicar outra cópia.
const require = createRequire(import.meta.url);
const pacote = require(
  process.env.PACOTE_PATH ??
    path.join(
      execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(),
      'npm/node_modules/pacote'
    )
);
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-review-'));
process.on('exit', () => fs.rmSync(workDir, { recursive: true, force: true }));

/**
 * Extrai o pacote publicado como o npm o instalaria (integridade verificada pelo pacote
 * contra o lockfile) e inspeciona o resultado: package.json, binding.gyp na raiz e
 * dependências agrupadas (bundled), que trariam código não revisto.
 */
async function extractVerified(name, version, integrity) {
  const dest = fs.mkdtempSync(path.join(workDir, 'pkg-'));
  await pacote.extract(`${name}@${version}`, dest, {
    registry: REGISTRY,
    integrity,
    cache: path.join(workDir, 'cache'),
    preferOnline: true,
  });
  const packageJson = JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'));
  const bundled = packageJson.bundleDependencies ?? packageJson.bundledDependencies;
  return {
    packageJson,
    hasBindingGyp: fs.existsSync(path.join(dest, 'binding.gyp')),
    hasBundled:
      (Array.isArray(bundled) ? bundled.length > 0 : Boolean(bundled)) ||
      fs.existsSync(path.join(dest, 'node_modules')),
  };
}

const licenseOf = (meta) =>
  typeof meta?.license === 'string' ? meta.license : meta?.license?.type;

/**
 * Verifica uma entrada nova/alterada. A fonte de verdade é o tarball publicado (verificado
 * contra a integridade do lockfile); o manifesto do registo e as flags do lockfile são
 * sinais adicionais, e qualquer um deles basta para bloquear (manifest confusion).
 */
async function reviewEntry(key, pkg) {
  const errors = [];
  const name = pkg.name ?? packageName(key);
  const id = `${name}@${pkg.version}`;
  if (pkg.link) return { name, errors: [`${key}: link não autorizado`] };
  if (!NAME_RE.test(name) || typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    return { name, errors: [`${key}: nome ou versão inválidos (${id})`] };
  }
  if (pkg.scripts) errors.push(`${id}: campo scripts inesperado no lockfile`);

  let manifest;
  let tarball;
  try {
    manifest = await fetchManifest(name, pkg.version);
    tarball = await extractVerified(name, pkg.version, pkg.integrity);
  } catch (err) {
    return { name, errors: [...errors, `${id}: verificação no registo falhou (${err.message})`] };
  }

  const { packageJson, hasBindingGyp, hasBundled } = tarball;
  if (hasBundled && !ALLOWED_BUNDLED.has(name)) {
    errors.push(`${id}: dependências agrupadas (bundled) não autorizadas`);
  }
  if (packageJson.name !== name || packageJson.version !== pkg.version) {
    errors.push(`${id}: o tarball declara ${packageJson.name}@${packageJson.version}`);
  }
  if (manifest.dist?.integrity !== pkg.integrity) {
    errors.push(`${id}: integridade do lockfile difere da publicada (${manifest.dist?.integrity})`);
  }

  const license = licenseOf(packageJson);
  for (const candidate of new Set([license, licenseOf(manifest)])) {
    if (!isLicenseAllowed(candidate)) {
      errors.push(`${id}: licença não aprovada (${candidate ?? 'sem licença'})`);
    }
  }

  const scripts = new Set([
    ...INSTALL_SCRIPTS.filter((s) => packageJson.scripts?.[s]),
    ...INSTALL_SCRIPTS.filter((s) => manifest.scripts?.[s]),
  ]);
  if (hasBindingGyp || manifest.gypfile) scripts.add('binding.gyp');
  if (pkg.hasInstallScript) scripts.add('hasInstallScript (lockfile)');
  if (scripts.size > 0 && !ALLOWED_INSTALL_SCRIPTS.has(name)) {
    errors.push(`${id}: scripts de instalação não autorizados (${[...scripts].join(', ')})`);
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
