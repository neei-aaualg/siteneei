// Revisão de dependências de um pull request, sem depender do dependency graph do GitHub.
// Compara o package-lock.json do PR com o da branch base. Para cada entrada nova ou alterada
// (qualquer campo, não só a versão), descarrega o tarball do registo npm, verifica-o contra a
// integridade do lockfile e é a partir do package.json do próprio tarball (e também do manifesto
// do registo, para detetar manifest confusion) que verifica:
//   - a integridade do lockfile corresponde ao tarball e ao dist.integrity publicado;
//   - a licença está aprovada;
//   - não há scripts de instalação (preinstall/install/postinstall, binding.gyp) não autorizados.
// As vulnerabilidades são verificadas pelo `npm audit` no mesmo job.
//
// Uso: node .github/scripts/dependency-review.mjs <lockfile-base> [lockfile-pr]
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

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

/**
 * Lê os ficheiros de topo de um tarball npm (.tgz). Devolve o package.json do pacote
 * e se existe binding.gyp na raiz (o npm corre `node-gyp rebuild` nesse caso).
 * Suporta cabeçalhos ustar (prefix) e pax (path).
 */
function inspectTarball(tgz) {
  const tar = zlib.gunzipSync(tgz);
  const files = new Map();
  let paxPath = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .replace(/\0.*$/s, '');
    const size = Number.parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1);
    const prefix = field(345, 155);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      const match = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      paxPath = match ? match[1] : null;
      continue;
    }
    const filePath = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = null;
    if (type !== '0' && type !== '') continue;
    // Raiz do pacote = primeiro segmento (normalmente "package/").
    const parts = filePath.split('/');
    if (parts.length === 2) files.set(parts[1], body);
  }
  const raw = files.get('package.json');
  return {
    packageJson: raw ? JSON.parse(raw.toString('utf8')) : null,
    hasBindingGyp: files.has('binding.gyp'),
  };
}

async function fetchVerifiedTarball(name, version, integrity) {
  const basename = name.startsWith('@') ? name.split('/')[1] : name;
  const res = await fetchWithRetry(`${REGISTRY}${name}/-/${basename}-${version}.tgz`, '*/*');
  const tgz = Buffer.from(await res.arrayBuffer());
  const digest = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  if (digest !== integrity)
    throw new Error(`sha512 do tarball (${digest}) não coincide com o lockfile`);
  return inspectTarball(tgz);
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
    tarball = await fetchVerifiedTarball(name, pkg.version, pkg.integrity);
  } catch (err) {
    return { name, errors: [...errors, `${id}: verificação no registo falhou (${err.message})`] };
  }

  const { packageJson, hasBindingGyp } = tarball;
  if (!packageJson) return { name, errors: [...errors, `${id}: tarball sem package.json`] };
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
