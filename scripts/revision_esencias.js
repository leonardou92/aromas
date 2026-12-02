#!/usr/bin/env node
/**
 * REVISIÓN DE ESENCIAS — SOLO LECTURA (no cambia nada en la base).
 *
 * Para entender por qué el sistema muestra más gramos de esencia de los que hay físicamente.
 * Arma 5 hojas (CSV para Excel, separadas por ";") en una carpeta nueva:
 *   1-resumen-por-esencia.csv           Por esencia: lo que dice el sistema y los gramos que pudieron quedar de más.
 *   2-pedidos-completados-sin-produccion.csv  Pedidos cerrados sin producción completada de ese pedido (no descontaron esencia).
 *   3-producciones-con-menos-esencia.csv     Producciones completadas que descontaron menos que la fórmula (o nada).
 *   4-devoluciones-al-cancelar.csv           Esencia devuelta al inventario al cancelar pedidos ya producidos.
 *   5-pendientes-con-produccion-no-ligada.csv Pedidos pendientes cuya producción no está ligada al pedido
 *                                             (se quedarían bloqueados si el servidor exige la producción del propio pedido).
 *
 * Uso:
 *   node scripts/revision_esencias.js [carpeta-de-salida]
 * Usa DATABASE_URL (o REVISION_DATABASE_URL si existe). Imprime a qué servidor se conecta.
 *
 * Notas:
 * - "Debió salir" se calcula con la fórmula ACTUAL: si una fórmula se cambió después de producir, puede haber diferencias.
 * - Esencia = materia prima cuyo nombre empieza con "ESC." y contiene "INSP" (igual que la tienda).
 * - El sistema cuenta solo la esencia en almacenes de materia prima; la que está en otros almacenes se muestra aparte.
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { neon } = require('@neondatabase/serverless');

const url = process.env.REVISION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL (o REVISION_DATABASE_URL).');
  process.exit(1);
}
const sqlBase = neon(url);

// Solo consultas de lectura: cualquier otra cosa se rechaza antes de enviarla
function leer(strings, ...valores) {
  const texto = strings.join('?').trim().toUpperCase();
  if (!/^(SELECT|WITH)\b/.test(texto) || /\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE)\b/.test(texto)) {
    throw new Error('Este programa solo puede leer la base');
  }
  return sqlBase(strings, ...valores);
}

const ESENCIA = `mp.nombre ILIKE 'ESC.%INSP%'`;

// ── Formato para Excel en español ───────────────────────────────────────────
const num = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  return (Math.round(v * 100) / 100).toString().replace('.', ',');
};
const fecha = (f) => (f ? new Date(f).toISOString().slice(0, 10) : '');
const celda = (v) => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function guardar(carpeta, nombre, columnas, filas) {
  const lineas = [columnas.map((c) => celda(c[0])).join(';')];
  for (const f of filas) lineas.push(columnas.map((c) => celda(c[1](f))).join(';'));
  // BOM para que Excel lea bien los acentos
  fs.writeFileSync(path.join(carpeta, nombre), '﻿' + lineas.join('\r\n'), 'utf8');
  return filas.length;
}

async function main() {
  const host = (() => { try { return new URL(url).host; } catch { return '(desconocido)'; } })();
  console.log(`Revisión de esencias (solo lectura) · servidor: ${host}`);

  const hoy = new Date().toISOString().slice(0, 10);
  const carpeta = path.resolve(process.argv[2] || `revision-esencias-${hoy}`);
  fs.mkdirSync(carpeta, { recursive: true });

  // Esencias
  const esencias = await leer`SELECT mp.id, mp.nombre FROM productos mp WHERE ${sqlBase.unsafe(ESENCIA)} ORDER BY mp.nombre`;

  // Lo que dice el sistema: almacenes de materia prima (cuenta para la tienda) y otros (no cuenta)
  const stock = await leer`
    SELECT i.producto_id,
           SUM(CASE WHEN a.es_materia_prima IS TRUE THEN i.stock_fisico ELSE 0 END) AS mp_fisico,
           SUM(CASE WHEN a.es_materia_prima IS TRUE THEN i.stock_comprometido ELSE 0 END) AS mp_comprometido,
           SUM(CASE WHEN a.es_materia_prima IS TRUE THEN 0 ELSE i.stock_fisico END) AS otros
    FROM inventario i JOIN almacenes a ON a.id = i.almacen_id
    GROUP BY i.producto_id`;

  // Apartada por pedidos pendientes (misma regla que la tienda)
  const apartada = await leer`
    WITH pendientes AS (
      SELECT l.pedido_venta_id, l.formula_id, SUM(l.cantidad) AS pedidos
      FROM pedido_venta_productos l JOIN pedidos_venta pv ON pv.id = l.pedido_venta_id
      WHERE l.formula_id IS NOT NULL AND LOWER(COALESCE(pv.estado, '')) NOT IN ('completado', 'cancelado')
      GROUP BY 1, 2),
    producidos AS (
      SELECT o.pedido_venta_id, o.formula_id, SUM(o.cantidad) AS hechos FROM ordenes_produccion o
      WHERE o.estado = 'Completada' GROUP BY 1, 2)
    SELECT fc.materia_prima_id AS producto_id, SUM(fc.cantidad * GREATEST(0, pe.pedidos - COALESCE(pr.hechos, 0))) AS gramos
    FROM pendientes pe
    LEFT JOIN producidos pr ON pr.pedido_venta_id = pe.pedido_venta_id AND pr.formula_id = pe.formula_id
    JOIN formula_componentes fc ON fc.formula_id = pe.formula_id
    JOIN productos mp ON mp.id = fc.materia_prima_id
    WHERE ${sqlBase.unsafe(ESENCIA)} AND fc.cantidad > 0
    GROUP BY 1`;

  // 3. Producciones completadas: esencia que debió salir (fórmula × frascos) frente a la que salió
  const producciones = await leer`
    WITH debio AS (
      SELECT o.id AS orden_id, o.fecha, o.pedido_venta_id, o.cantidad AS frascos, f.nombre AS presentacion,
             fc.materia_prima_id AS esencia_id, mp.nombre AS esencia, fc.cantidad * o.cantidad AS gramos
      FROM ordenes_produccion o
      JOIN formulas f ON f.id = o.formula_id
      JOIN formula_componentes fc ON fc.formula_id = o.formula_id
      JOIN productos mp ON mp.id = fc.materia_prima_id
      WHERE o.estado = 'Completada' AND ${sqlBase.unsafe(ESENCIA)} AND fc.cantidad > 0),
    salio AS (
      SELECT m.motivo, m.producto_id, SUM(m.cantidad) AS gramos FROM inventario_movimientos m
      WHERE m.tipo = 'salida' AND m.motivo LIKE 'Producción orden %' GROUP BY 1, 2)
    SELECT d.*, COALESCE(s.gramos, 0) AS salio
    FROM debio d
    LEFT JOIN salio s ON s.motivo = 'Producción orden ' || d.orden_id AND s.producto_id = d.esencia_id
    ORDER BY d.fecha, d.orden_id`;
  const produccionesMenos = producciones
    .map((p) => ({ ...p, falta: Number(p.gramos) - Number(p.salio) }))
    .filter((p) => p.falta > 0.001);

  // 4. Esencia devuelta al cancelar (menos lo que se volvió a sacar al activar el pedido)
  const devoluciones = await leer`
    SELECT m.creado_en, m.producto_id, mp.nombre AS esencia, m.tipo, m.cantidad, m.motivo,
           substring(m.motivo from '(?:Cancelación|Reactivación) pedido ([0-9]+)') AS pedido,
           substring(m.motivo from 'orden ([0-9]+)') AS orden
    FROM inventario_movimientos m JOIN productos mp ON mp.id = m.producto_id
    WHERE ${sqlBase.unsafe(ESENCIA)}
      AND ((m.tipo = 'entrada' AND m.motivo LIKE 'Cancelación pedido % - devolución componentes%')
        OR (m.tipo = 'salida' AND m.motivo LIKE 'Reactivación pedido % - %'))
    ORDER BY m.creado_en`;

  // 2. Pedidos completados: frascos pedidos frente a frascos producidos para ESE pedido
  //    (órdenes del pedido con esa presentación, o ligadas a la línea)
  const sinProduccion = await leer`
    WITH pares AS (
      SELECT l.pedido_venta_id, l.formula_id, SUM(l.cantidad) AS pedidos,
             MAX(COALESCE(pv.completado_en, pv.fecha)) AS completado, MAX(pv.nombre_cliente) AS cliente
      FROM pedido_venta_productos l JOIN pedidos_venta pv ON pv.id = l.pedido_venta_id
      WHERE pv.estado = 'Completado' AND l.formula_id IS NOT NULL
      GROUP BY 1, 2),
    ordenes AS (
      SELECT DISTINCT pa.pedido_venta_id, pa.formula_id, o.id, o.cantidad
      FROM pares pa
      JOIN ordenes_produccion o ON o.estado = 'Completada' AND (
        (o.pedido_venta_id = pa.pedido_venta_id AND o.formula_id = pa.formula_id)
        OR o.id IN (SELECT l2.orden_produccion_id FROM pedido_venta_productos l2
                    WHERE l2.pedido_venta_id = pa.pedido_venta_id AND l2.formula_id = pa.formula_id))),
    hechos AS (SELECT pedido_venta_id, formula_id, SUM(cantidad) AS hechos FROM ordenes GROUP BY 1, 2)
    SELECT pa.pedido_venta_id, pa.completado, pa.cliente, f.nombre AS presentacion, pa.pedidos,
           COALESCE(h.hechos, 0) AS hechos, pa.pedidos - COALESCE(h.hechos, 0) AS faltan,
           mp.id AS esencia_id, mp.nombre AS esencia, fc.cantidad * (pa.pedidos - COALESCE(h.hechos, 0)) AS gramos
    FROM pares pa
    LEFT JOIN hechos h ON h.pedido_venta_id = pa.pedido_venta_id AND h.formula_id = pa.formula_id
    JOIN formulas f ON f.id = pa.formula_id
    LEFT JOIN formula_componentes fc ON fc.formula_id = pa.formula_id AND fc.cantidad > 0
      AND fc.materia_prima_id IN (SELECT mp2.id FROM productos mp2 WHERE mp2.nombre ILIKE 'ESC.%INSP%')
    LEFT JOIN productos mp ON mp.id = fc.materia_prima_id
    WHERE pa.pedidos - COALESCE(h.hechos, 0) > 0
    ORDER BY pa.completado, pa.pedido_venta_id`;

  // 5. Pedidos pendientes con producción que no está ligada al pedido (orden de otro pedido o sin pedido)
  const noLigadas = await leer`
    SELECT pv.id AS pedido_venta_id, pv.fecha, pv.nombre_cliente AS cliente, l.formula_nombre AS presentacion,
           l.cantidad, o.id AS orden_id, o.estado AS estado_orden, o.pedido_venta_id AS orden_pedido, o.formula_id AS orden_formula, l.formula_id
    FROM pedido_venta_productos l
    JOIN pedidos_venta pv ON pv.id = l.pedido_venta_id
    JOIN ordenes_produccion o ON o.id = l.orden_produccion_id
    WHERE LOWER(COALESCE(pv.estado, '')) NOT IN ('completado', 'cancelado')
      AND l.formula_id IS NOT NULL
      AND (o.pedido_venta_id IS DISTINCT FROM pv.id OR o.formula_id IS DISTINCT FROM l.formula_id)
    ORDER BY pv.id`;

  // ── 1. Resumen por esencia ────────────────────────────────────────────────
  const porId = (filas, campo = 'producto_id') => new Map(filas.map((f) => [Number(f[campo]), f]));
  const stockPor = porId(stock);
  const apartadaPor = porId(apartada);
  const suma = (filas, campo, valor) => {
    const m = new Map();
    for (const f of filas) {
      const k = Number(f[campo]);
      if (!Number.isFinite(k)) continue;
      m.set(k, (m.get(k) || 0) + valor(f));
    }
    return m;
  };
  const debioPor = suma(producciones, 'esencia_id', (p) => Number(p.gramos));
  const salioPor = suma(producciones, 'esencia_id', (p) => Number(p.salio));
  const menosPor = suma(produccionesMenos, 'esencia_id', (p) => p.falta);
  const devPor = suma(devoluciones, 'producto_id', (d) => (d.tipo === 'entrada' ? 1 : -1) * Number(d.cantidad));
  const sinProdPor = suma(sinProduccion, 'esencia_id', (s) => Number(s.gramos) || 0);

  const resumen = esencias.map((e) => {
    const id = Number(e.id);
    const s = stockPor.get(id) || {};
    const fisico = Number(s.mp_fisico) || 0;
    const comp = Number(s.mp_comprometido) || 0;
    const apart = Number(apartadaPor.get(id)?.gramos) || 0;
    const menos = menosPor.get(id) || 0;
    const dev = Math.max(0, devPor.get(id) || 0);
    const sinProd = sinProdPor.get(id) || 0;
    return {
      nombre: e.nombre, fisico, comp, otros: Number(s.otros) || 0, apart, libre: fisico - comp - apart,
      debio: debioPor.get(id) || 0, salio: salioPor.get(id) || 0, menos, dev, sinProd,
      deMas: menos + dev + sinProd,
    };
  }).sort((a, b) => b.deMas - a.deMas || a.nombre.localeCompare(b.nombre));

  const n1 = guardar(carpeta, '1-resumen-por-esencia.csv', [
    ['Esencia', (r) => r.nombre],
    ['Sistema: almacén materia prima (g)', (r) => num(r.fisico)],
    ['Comprometido (g)', (r) => num(r.comp)],
    ['Apartada por pedidos pendientes (g)', (r) => num(r.apart)],
    ['Libre para la tienda (g)', (r) => num(r.libre)],
    ['En otros almacenes, no cuenta (g)', (r) => num(r.otros)],
    ['Producción: debió salir (g)', (r) => num(r.debio)],
    ['Producción: salió (g)', (r) => num(r.salio)],
    ['Producción que no descontó (g)', (r) => num(r.menos)],
    ['Devuelta al cancelar (g)', (r) => num(r.dev)],
    ['Pedidos completados sin producción (g)', (r) => num(r.sinProd)],
    ['TOTAL que pudo quedar de más en el sistema (g)', (r) => num(r.deMas)],
    ['Conteo físico (g) — llenar en la tienda', () => ''],
  ], resumen);

  const n2 = guardar(carpeta, '2-pedidos-completados-sin-produccion.csv', [
    ['Pedido', (r) => r.pedido_venta_id],
    ['Completado', (r) => fecha(r.completado)],
    ['Cliente', (r) => r.cliente],
    ['Presentación', (r) => r.presentacion],
    ['Frascos pedidos', (r) => num(r.pedidos)],
    ['Frascos producidos para este pedido', (r) => num(r.hechos)],
    ['Faltan', (r) => num(r.faltan)],
    ['Esencia', (r) => r.esencia || '(la fórmula no tiene esencia)'],
    ['Gramos que no se descontaron', (r) => num(r.gramos)],
  ], sinProduccion);

  const n3 = guardar(carpeta, '3-producciones-con-menos-esencia.csv', [
    ['Orden de producción', (r) => r.orden_id],
    ['Fecha', (r) => fecha(r.fecha)],
    ['Pedido', (r) => r.pedido_venta_id ?? ''],
    ['Presentación', (r) => r.presentacion],
    ['Frascos', (r) => num(r.frascos)],
    ['Esencia', (r) => r.esencia],
    ['Debió salir (g)', (r) => num(r.gramos)],
    ['Salió (g)', (r) => num(r.salio)],
    ['Diferencia (g)', (r) => num(r.falta)],
  ], produccionesMenos);

  const n4 = guardar(carpeta, '4-devoluciones-al-cancelar.csv', [
    ['Fecha', (r) => fecha(r.creado_en)],
    ['Pedido', (r) => r.pedido],
    ['Orden de producción', (r) => r.orden ?? ''],
    ['Esencia', (r) => r.esencia],
    ['Movimiento', (r) => (r.tipo === 'entrada' ? 'Devuelta al cancelar' : 'Retirada al activar de nuevo')],
    ['Gramos', (r) => num((r.tipo === 'entrada' ? 1 : -1) * Number(r.cantidad))],
  ], devoluciones);

  const n5 = guardar(carpeta, '5-pendientes-con-produccion-no-ligada.csv', [
    ['Pedido', (r) => r.pedido_venta_id],
    ['Fecha', (r) => fecha(r.fecha)],
    ['Cliente', (r) => r.cliente],
    ['Presentación', (r) => r.presentacion],
    ['Frascos', (r) => num(r.cantidad)],
    ['Orden de producción ligada', (r) => r.orden_id],
    ['Estado de la orden', (r) => r.estado_orden],
    ['La orden es del pedido', (r) => r.orden_pedido ?? '(sin pedido)'],
    ['Misma presentación', (r) => (Number(r.orden_formula) === Number(r.formula_id) ? 'sí' : 'no')],
  ], noLigadas);

  const conDeMas = resumen.filter((r) => r.deMas > 0.001);
  console.log(`\nListo. Carpeta: ${carpeta}`);
  console.log(`  1 · Esencias revisadas: ${n1} (con gramos de más posibles: ${conDeMas.length}, total ${num(conDeMas.reduce((s, r) => s + r.deMas, 0))} g)`);
  console.log(`  2 · Pedidos completados sin producción: ${n2} filas`);
  console.log(`  3 · Producciones con menos esencia: ${n3} filas`);
  console.log(`  4 · Movimientos de devolución al cancelar: ${n4} filas`);
  console.log(`  5 · Pendientes con producción no ligada: ${n5} filas`);
  if (conDeMas.length) {
    console.log('\nLas 10 esencias con más gramos de más posibles:');
    conDeMas.slice(0, 10).forEach((r) => console.log(`  ${num(r.deMas).padStart(8)} g  ${r.nombre}`));
  }
}

main().catch((err) => {
  console.error('Error en la revisión:', err.message || err);
  process.exit(1);
});
