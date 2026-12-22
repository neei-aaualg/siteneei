/**
 * Logging seguro: cada entrada é uma única linha, com quebras de linha e outros caracteres
 * de controlo escapados (via JSON.stringify), para que valores vindos de pedidos ou da Stripe
 * não forjem entradas falsas no log. As partes são juntas numa só string (sem argumentos
 * extra), pelo que um `%` num valor nunca é interpretado como formato pelo `console`.
 */
const toText = (value) => (value instanceof Error ? value.stack || value.message : String(value));

/** Texto numa única linha: escapa \n, \r e caracteres de controlo; mantém as aspas legíveis. */
export function logSafe(value) {
  return JSON.stringify(toText(value)).slice(1, -1).replace(/\\"/g, '"');
}

const line = (parts) => logSafe(parts.map(toText).join(' '));

export function logInfo(...parts) {
  console.log(line(parts));
}

export function logWarn(...parts) {
  console.warn(line(parts));
}

export function logError(...parts) {
  console.error(line(parts));
}
