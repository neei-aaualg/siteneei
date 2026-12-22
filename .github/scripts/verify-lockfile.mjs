// Verifica que cada dependência do package-lock.json vem do registo oficial do npm,
// com o tarball exato do pacote e versão declarados e integridade sha512.
// Impede entradas adulteradas que apontem para outro pacote ou outro host.
import fs from 'node:fs';

const REGISTRY = 'https://registry.npmjs.org/';
// Aliases npm legítimos (`"x": "npm:y@..."`), na forma "chave no lockfile" -> "pacote real".
const ALLOWED_ALIASES = new Map();

const errors = [];

if (fs.existsSync('npm-shrinkwrap.json')) {
  errors.push('npm-shrinkwrap.json existe e teria prioridade sobre o package-lock.json');
}

const { lockfileVersion, packages } = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
if (lockfileVersion < 2 || !packages) {
  errors.push(`lockfileVersion ${lockfileVersion} não suportado (esperado >= 2)`);
}

for (const [key, pkg] of Object.entries(packages ?? {})) {
  if (key === '' || pkg.link) continue; // raiz do projeto e workspaces/links locais

  const installedAs = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const name = pkg.name ?? installedAs;
  if (name !== installedAs && ALLOWED_ALIASES.get(installedAs) !== name) {
    errors.push(`${key}: alias não autorizado para ${name}`);
  }

  const basename = name.startsWith('@') ? name.split('/')[1] : name;
  const expected = `${REGISTRY}${name}/-/${basename}-${pkg.version}.tgz`;
  if (pkg.resolved !== expected) {
    errors.push(`${key}: resolved ${pkg.resolved} (esperado ${expected})`);
  }
  if (!pkg.integrity?.startsWith('sha512-')) {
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
