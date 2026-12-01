const { neon } = require('@neondatabase/serverless');

const sql = neon(process.env.DATABASE_URL);

/**
 * Esencia LIBRE por materia prima = lo que hay en los almacenes de materia prima
 * (físico - comprometido) MENOS la esencia apartada por los pedidos pendientes.
 *
 * Apartada: por cada pedido que no está Completado ni Cancelado y cada presentación
 * (fórmula) que pide, los frascos que aún faltan por producir (cantidad pedida - órdenes de
 * producción Completadas de ese pedido y esa fórmula) x gramos de esencia por frasco.
 * No se guarda nada en el inventario: la esencia solo se descuenta al producir. Al producir,
 * sale del almacén y deja de estar apartada (no se cuenta dos veces); al cancelar, queda libre.
 *
 * Ejemplo: 100 g de esencia, 30 ml usa 10 g y hay 10 pedidos pendientes de 30 ml sin producir:
 * libre = 100 - 100 = 0, el 30 ml sale agotado en la tienda.
 */
const ESENCIA_LIBRE = `
  WITH almacen AS (
    SELECT i.producto_id, SUM(i.stock_fisico - i.stock_comprometido) AS disponible
    FROM inventario i
    JOIN almacenes a ON a.id = i.almacen_id
    WHERE a.es_materia_prima IS TRUE
    GROUP BY i.producto_id
  ),
  pendientes AS (
    SELECT l.pedido_venta_id, l.formula_id, SUM(l.cantidad) AS pedidos
    FROM pedido_venta_productos l
    JOIN pedidos_venta pv ON pv.id = l.pedido_venta_id
    WHERE l.formula_id IS NOT NULL
      AND LOWER(COALESCE(pv.estado, '')) NOT IN ('completado', 'cancelado')
    GROUP BY l.pedido_venta_id, l.formula_id
  ),
  producidos AS (
    SELECT o.pedido_venta_id, o.formula_id, SUM(o.cantidad) AS hechos
    FROM ordenes_produccion o
    WHERE o.estado = 'Completada' AND o.pedido_venta_id IN (SELECT pedido_venta_id FROM pendientes)
    GROUP BY o.pedido_venta_id, o.formula_id
  ),
  apartada AS (
    SELECT fc.materia_prima_id AS producto_id,
           SUM(fc.cantidad * GREATEST(0, pe.pedidos - COALESCE(pr.hechos, 0))) AS gramos
    FROM pendientes pe
    LEFT JOIN producidos pr ON pr.pedido_venta_id = pe.pedido_venta_id AND pr.formula_id = pe.formula_id
    JOIN formula_componentes fc ON fc.formula_id = pe.formula_id
    JOIN productos mp ON mp.id = fc.materia_prima_id
    WHERE mp.nombre ILIKE 'ESC.%INSP%' AND fc.cantidad > 0
    GROUP BY fc.materia_prima_id
  )
  SELECT COALESCE(al.producto_id, ap.producto_id) AS producto_id,
         COALESCE(al.disponible, 0) - COALESCE(ap.gramos, 0) AS disponible
  FROM almacen al
  FULL OUTER JOIN apartada ap ON ap.producto_id = al.producto_id
`;

/**
 * Esencia por presentación.
 *
 * Los perfumes se fabrican a pedido con su fórmula (presentación: 30 ml, 50 ml, 100 ml...).
 * Cada presentación se revisa por separado: está SIN ESENCIA si su esencia ("ESC. INSP. ...")
 * no alcanza para fabricar una unidad. Solo se revisa la esencia: el fijador y el alcohol
 * se asumen disponibles.
 *
 * El stock de la esencia es la esencia LIBRE (ver ESENCIA_LIBRE): lo que hay en los almacenes
 * de materia prima menos lo apartado por los pedidos pendientes que aún no se producen.
 *
 * Ejemplo: con 32 g de esencia, si el de 100 ml pide 40 g, el de 50 ml 20 g y el de 30 ml 12 g,
 * solo el de 100 ml queda sin esencia; el perfume sigue disponible en 30 y 50 ml.
 */

// Fórmulas activas sin esencia suficiente para una unidad.
// Devuelve [{ formula_id, producto_id }].
async function getFormulasSinEsencia(productIds, sqlClient = sql) {
  const ids = Array.from(new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  if (ids.length === 0) return [];
  const rows = await sqlClient`
    WITH esencia_disponible AS (${sqlClient.unsafe(ESENCIA_LIBRE)})
    SELECT DISTINCT f.id AS formula_id, f.producto_terminado_id AS producto_id
    FROM formulas f
    JOIN formula_componentes fc ON fc.formula_id = f.id
    JOIN productos mp ON mp.id = fc.materia_prima_id
    LEFT JOIN esencia_disponible ed ON ed.producto_id = mp.id
    WHERE f.producto_terminado_id = ANY(${ids})
      AND f.activo = TRUE
      AND mp.nombre ILIKE 'ESC.%INSP%'
      AND COALESCE(ed.disponible, 0) < fc.cantidad
  `;
  return (rows || []).map((r) => ({ formula_id: Number(r.formula_id), producto_id: Number(r.producto_id) }));
}

// Ids de las fórmulas (presentaciones) que no se pueden preparar. Set de formula_id.
async function getFormulaIdsSinEsencia(productIds, sqlClient = sql) {
  return new Set((await getFormulasSinEsencia(productIds, sqlClient)).map((r) => r.formula_id));
}

/**
 * Productos AGOTADOS: ninguna de sus presentaciones activas se puede preparar.
 * (Antes bastaba con que faltara esencia para una sola presentación.)
 * Si el perfume tiene al menos una presentación que alcanza, no está agotado.
 *
 * Devuelve un Set con los ids de producto agotados.
 */
async function getAgotadoProductIds(productIds, sqlClient = sql) {
  const ids = Array.from(new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  if (ids.length === 0) return new Set();
  const sinEsencia = await getFormulasSinEsencia(ids, sqlClient);
  if (sinEsencia.length === 0) return new Set();
  const faltantes = new Set(sinEsencia.map((r) => r.formula_id));
  const conProblema = Array.from(new Set(sinEsencia.map((r) => r.producto_id)));
  const activas = await sqlClient`
    SELECT id, producto_terminado_id AS producto_id FROM formulas
    WHERE producto_terminado_id = ANY(${conProblema}) AND activo = TRUE
  `;
  const porProducto = new Map();
  (activas || []).forEach((r) => {
    const p = Number(r.producto_id);
    if (!porProducto.has(p)) porProducto.set(p, []);
    porProducto.get(p).push(Number(r.id));
  });
  return new Set(conProblema.filter((p) => (porProducto.get(p) || []).every((fid) => faltantes.has(fid))));
}

/**
 * "Quedan pocos": la esencia disponible alcanza para preparar `frascos` (por defecto 3) o menos
 * frascos de 100 ml (con 3 ya sale). Se mide con la presentación activa de 100 ml del perfume (el tamaño se
 * lee del nombre de la fórmula, p. ej. "... Presentación 100 ml"). Si el perfume no tiene
 * presentación de 100 ml no se marca. La tienda no lo muestra si además está agotado.
 *
 * Devuelve un Set con los ids de producto.
 */
async function getQuedanPocosProductIds(productIds, frascos = 3, sqlClient = sql) {
  const ids = Array.from(new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  if (ids.length === 0) return new Set();
  const rows = await sqlClient`
    WITH esencia_disponible AS (${sqlClient.unsafe(ESENCIA_LIBRE)})
    SELECT DISTINCT f.producto_terminado_id AS producto_id
    FROM formulas f
    JOIN formula_componentes fc ON fc.formula_id = f.id
    JOIN productos mp ON mp.id = fc.materia_prima_id
    LEFT JOIN esencia_disponible ed ON ed.producto_id = mp.id
    WHERE f.producto_terminado_id = ANY(${ids})
      AND f.activo = TRUE
      AND f.nombre ~* '(^|[^0-9])100\s*ml'
      AND mp.nombre ILIKE 'ESC.%INSP%'
      AND fc.cantidad > 0
      AND FLOOR(COALESCE(ed.disponible, 0) / fc.cantidad) <= ${frascos}
  `;
  return new Set((rows || []).map((r) => Number(r.producto_id)));
}

/**
 * Esencia que pide cada presentación y esencia que queda, para que la tienda no deje
 * sumar en el carrito más frascos de los que se pueden preparar.
 * - porFormula: Map formula_id -> gramos de esencia por frasco
 * - porProducto: Map producto_id -> gramos disponibles de su esencia
 *   (solo si todas sus presentaciones usan una misma esencia; si no, no se envía y
 *   el límite lo pone el servidor al confirmar el pedido)
 */
async function getEsenciaCatalogo(productIds, sqlClient = sql) {
  const ids = Array.from(new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  const porFormula = new Map(); const porProducto = new Map();
  if (ids.length === 0) return { porFormula, porProducto };
  const rows = await sqlClient`
    WITH esencia_disponible AS (${sqlClient.unsafe(ESENCIA_LIBRE)})
    SELECT f.id AS formula_id, f.producto_terminado_id AS producto_id, fc.materia_prima_id AS esencia_id,
           fc.cantidad AS gramos, COALESCE(ed.disponible, 0) AS disponible
    FROM formulas f
    JOIN formula_componentes fc ON fc.formula_id = f.id
    JOIN productos mp ON mp.id = fc.materia_prima_id
    LEFT JOIN esencia_disponible ed ON ed.producto_id = mp.id
    WHERE f.producto_terminado_id = ANY(${ids}) AND f.activo = TRUE
      AND mp.nombre ILIKE 'ESC.%INSP%' AND fc.cantidad > 0
  `;
  const esenciasPorProducto = new Map();
  (rows || []).forEach((r) => {
    porFormula.set(Number(r.formula_id), Number(r.gramos));
    const p = Number(r.producto_id);
    if (!esenciasPorProducto.has(p)) esenciasPorProducto.set(p, new Map());
    esenciasPorProducto.get(p).set(Number(r.esencia_id), Math.max(0, Number(r.disponible)));
  });
  esenciasPorProducto.forEach((esencias, p) => { if (esencias.size === 1) porProducto.set(p, [...esencias.values()][0]); });
  return { porFormula, porProducto };
}

/**
 * Revisa un pedido completo: suma la esencia que piden todas las líneas (cantidad x gramos
 * por frasco) agrupada por esencia, y la compara con lo disponible. Así se detecta, por
 * ejemplo, 2 frascos de 50 ml cuando solo alcanza para 1, o 50 ml + 30 ml del mismo perfume.
 * lineas: [{ formula_id, cantidad }]. Devuelve [{ esencia_id, nombre, necesita, disponible, formulas: [ids] }]
 * con las esencias que no alcanzan (vacío si todo alcanza).
 */
async function getEsenciasQueNoAlcanzan(lineas, sqlClient = sql) {
  const cantPorFormula = new Map();
  (lineas || []).forEach((l) => {
    const fid = Number(l.formula_id); const c = Number(l.cantidad);
    if (Number.isInteger(fid) && fid > 0 && c > 0) cantPorFormula.set(fid, (cantPorFormula.get(fid) || 0) + c);
  });
  if (cantPorFormula.size === 0) return [];
  const rows = await sqlClient`
    WITH esencia_disponible AS (${sqlClient.unsafe(ESENCIA_LIBRE)})
    SELECT fc.formula_id, fc.materia_prima_id AS esencia_id, mp.nombre, fc.cantidad AS gramos, COALESCE(ed.disponible, 0) AS disponible
    FROM formula_componentes fc
    JOIN productos mp ON mp.id = fc.materia_prima_id
    LEFT JOIN esencia_disponible ed ON ed.producto_id = mp.id
    WHERE fc.formula_id = ANY(${Array.from(cantPorFormula.keys())})
      AND mp.nombre ILIKE 'ESC.%INSP%' AND fc.cantidad > 0
  `;
  const porEsencia = new Map();
  (rows || []).forEach((r) => {
    const e = Number(r.esencia_id);
    if (!porEsencia.has(e)) porEsencia.set(e, { esencia_id: e, nombre: r.nombre, necesita: 0, disponible: Number(r.disponible), formulas: [] });
    const x = porEsencia.get(e);
    x.necesita += Number(r.gramos) * cantPorFormula.get(Number(r.formula_id));
    x.formulas.push(Number(r.formula_id));
  });
  return [...porEsencia.values()].filter((x) => x.necesita > x.disponible + 1e-9);
}

module.exports = { getAgotadoProductIds, getFormulaIdsSinEsencia, getQuedanPocosProductIds, getEsenciaCatalogo, getEsenciasQueNoAlcanzan };
