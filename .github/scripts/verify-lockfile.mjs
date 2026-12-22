// Verifica que cada dependência do package-lock.json vem do registo oficial do npm,
// com o tarball exato do pacote e versão declarados e integridade sha512.
// Impede entradas adulteradas que apontem para outro pacote ou outro host.
import fs from 'node:fs';

const REGISTRY = 'https://registry.npmjs.org/';
// Aliases npm legítimos (`"x": "npm:y@..."`), na forma "chave no lockfile" -> "pacote real".
const ALLOWED_ALIASES = new Map();
// Validação estrita antes de construir o URL esperado (impede `../`, `?`, `#`, etc.).
const NAME_RE = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const SHA512_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;

const errors = [];

if (fs.existsSync('npm-shrinkwrap.json')) {
  errors.push('npm-shrinkwrap.json existe e teria prioridade sobre o package-lock.json');
}

const { lockfileVersion, packages } = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
if (lockfileVersion < 2 || !packages) {
  errors.push(`lockfileVersion ${lockfileVersion} não suportado (esperado >= 2)`);
}

for (const [key, pkg] of Object.entries(packages ?? {})) {
  if (key === '') continue; // raiz do projeto
  if (pkg.link) {
    // O projeto não usa workspaces nem links locais.
    errors.push(`${key}: link não autorizado (${pkg.resolved})`);
    continue;
  }

  const installedAs = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const name = pkg.name ?? installedAs;
  if (name !== installedAs && ALLOWED_ALIASES.get(installedAs) !== name) {
    errors.push(`${key}: alias não autorizado para ${name}`);
  }

  if (!NAME_RE.test(name) || !NAME_RE.test(installedAs)) {
    errors.push(`${key}: nome de pacote inválido (${name})`);
    continue;
  }
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    errors.push(`${key}: versão inválida (${pkg.version})`);
    continue;
  }

  const basename = name.startsWith('@') ? name.split('/')[1] : name;
  const expected = `${REGISTRY}${name}/-/${basename}-${pkg.version}.tgz`;
  if (pkg.resolved !== expected || new URL(expected).href !== expected) {
    errors.push(`${key}: resolved ${pkg.resolved} (esperado ${expected})`);
  }
  if (typeof pkg.integrity !== 'string' || !SHA512_RE.test(pkg.integrity)) {
    errors.push(`${key}: integridade ausente ou fraca (${pkg.integrity})`);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log(
  `${Object.keys(packages).length - 1} dependências verificadas contra ${REGISTRY} (sha512)`
);
