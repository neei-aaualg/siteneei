/**
 * Logging seguro: cada entrada é uma única linha, com quebras de linha escapadas,
 * para que valores vindos de pedidos ou da Stripe não forjem entradas falsas no log.
 * As partes são juntas numa só string (sem argumentos extra), pelo que um `%` num
 * valor nunca é interpretado como especificador de formato pelo `console`.
 */
export function logSafe(value) {
  const text = value instanceof Error ? value.stack || value.message : String(value);
  return text.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

const line = (parts) => parts.map(logSafe).join(' ');

export function logInfo(...parts) {
  console.log(line(parts));
}

export function logWarn(...parts) {
  console.warn(line(parts));
}

export function logError(...parts) {
  console.error(line(parts));
}
