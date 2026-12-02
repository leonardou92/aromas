// Nombre de un perfume para los avisos que ve el cliente en la tienda, igual que en Compartir:
// "Café de Medianoche · Inspirado en Black Opium (50 ml)".
// Si la ficha no tiene nombre Mirra: el nombre original limpio, "CH Good Girl (100 ml)".
const { nombreBonito } = require('../routes/compartir');

const tamanoDe = (nombreFormula) => {
  const m = String(nombreFormula || '').match(/([0-9]+(?:[.,][0-9]+)?)\s*ml/i);
  return m ? `${m[1].replace(',', '.')} ml` : null;
};

function nombreDe(producto, formula) {
  const ficha = producto?.ficha && typeof producto.ficha === 'object' ? producto.ficha : {};
  const nombreMirra = String(ficha.nombre_mirra || '').trim();
  const inspirado = String(ficha.inspirado_en || '').trim();
  const original = nombreBonito(producto?.nombre) || 'un perfume';
  const base = nombreMirra ? `${nombreMirra} · Inspirado en ${inspirado || original}` : original;
  const tamano = formula ? tamanoDe(formula.nombre) : null;
  return tamano ? `${base} (${tamano})` : base;
}

// lineas: [{ producto_id, formula_id? }] -> nombres sin repetir, en el mismo orden
async function nombresParaCliente(sql, lineas) {
  const lista = Array.isArray(lineas) ? lineas : [];
  const idsP = [...new Set(lista.map((l) => Number(l.producto_id)).filter((n) => Number.isInteger(n) && n > 0))];
  const idsF = [...new Set(lista.map((l) => Number(l.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
  const productos = idsP.length ? await sql`SELECT id, nombre, ficha FROM productos WHERE id = ANY(${idsP})` : [];
  const formulas = idsF.length ? await sql`SELECT id, nombre FROM formulas WHERE id = ANY(${idsF})` : [];
  const prodPorId = new Map((productos || []).map((r) => [Number(r.id), r]));
  const formPorId = new Map((formulas || []).map((r) => [Number(r.id), r]));
  return [...new Set(lista.map((l) => nombreDe(prodPorId.get(Number(l.producto_id)), formPorId.get(Number(l.formula_id)))))];
}

module.exports = { nombresParaCliente };
