const express = require('express');
const { fichaPublica } = require('../services/fichaPerfume');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { getAgotadoProductIds, getFormulaIdsSinEsencia, getQuedanPocosProductIds, getEsenciaCatalogo } = require('../services/productosAgotados');
const { getCategoriasPorProducto } = require('../services/productoCategorias');
const { getMasPedidosIds } = require('../services/productosMasPedidos');

// GET / -> catálogo público de productos
// Query params opcionales:
//  - q: texto a buscar en el nombre o en el nombre Mirra de la ficha (LIKE)
//  - includeOutOfStock=true: incluir productos con stock <= 0
//  - limit: número máximo de resultados
// opciones (solo la lista del panel, /api/productos/para-pedido):
//  - incluirOcultos: también los perfumes ocultos de la tienda (con oculto: true)
//  - quitarAgotados: sin perfumes agotados ni tamaños sin esencia
function crearCatalogo({ incluirOcultos = false, quitarAgotados = false } = {}) {
  return async (req, res) => {
  try {
    // Filtro de visibilidad: la tienda solo ve los visibles; el panel ve todos
    const soloVisibles = incluirOcultos ? sql`` : sql`AND p.visible_en_catalogo IS NOT FALSE`;
    const { q, includeOutOfStock, limit } = req.query;
    const hasQ = q && q.toString().trim() !== '';
    const includeOut = includeOutOfStock === 'true';
    const lim = limit && !isNaN(Number(limit)) ? Number(limit) : null;

    // Sin acentos ni mayúsculas: "Sandalo" encuentra "Sándalo" (el nombre se compara igual, con translate)
    const sinAcentos = (t) => String(t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[%_]/g, '');
    const patternClause = hasQ ? `%${sinAcentos(q)}%` : null;
    let prodIdRows;

    if (hasQ) {
      prodIdRows = await sql`
        SELECT DISTINCT p.id
        FROM productos p
        JOIN inventario i ON i.producto_id = p.id
        JOIN almacenes a ON a.id = i.almacen_id
        WHERE a.es_materia_prima IS NOT TRUE
          ${soloVisibles}
          AND (translate(lower(p.nombre), 'áéíóúüàèìòùñ', 'aeiouuaeioun') LIKE ${patternClause} OR translate(lower(p.ficha->>'nombre_mirra'), 'áéíóúüàèìòùñ', 'aeiouuaeioun') LIKE ${patternClause})
        ${lim ? sql`LIMIT ${lim}` : sql``}
      `;
    } else {
      prodIdRows = await sql`
        SELECT DISTINCT p.id
        FROM productos p
        JOIN inventario i ON i.producto_id = p.id
        JOIN almacenes a ON a.id = i.almacen_id
        WHERE a.es_materia_prima IS NOT TRUE
          ${soloVisibles}
        ${lim ? sql`LIMIT ${lim}` : sql``}
      `;
    }

    const prodIds = (prodIdRows || []).map((r) => r.id);
    let rows;
    if (prodIds.length === 0) {
      if (includeOut) {
        rows = await sql`
          SELECT p.*, c.nombre AS categoria_nombre, c.descripcion AS categoria_descripcion, m.nombre AS marca_nombre, 0 AS stock, '[]'::json AS inventario
          FROM productos p
          LEFT JOIN categorias c ON c.id = p.categoria_id
          LEFT JOIN marcas m ON m.id = p.marca_id
          WHERE TRUE ${soloVisibles}
          ${patternClause ? sql`AND (translate(lower(p.nombre), 'áéíóúüàèìòùñ', 'aeiouuaeioun') LIKE ${patternClause} OR translate(lower(p.ficha->>'nombre_mirra'), 'áéíóúüàèìòùñ', 'aeiouuaeioun') LIKE ${patternClause})` : sql``}
          ORDER BY RANDOM()
          ${lim ? sql`LIMIT ${lim}` : sql``}
        `;
      } else {
        return res.json([]);
      }
    } else {
      rows = await sql`
        SELECT p.*, c.nombre AS categoria_nombre, c.descripcion AS categoria_descripcion, m.nombre AS marca_nombre, COALESCE(inv_tot.stock_disponible_total, 0) AS stock, COALESCE(inv_arr.inventario, '[]'::json) AS inventario
        FROM productos p
        LEFT JOIN categorias c ON c.id = p.categoria_id
        LEFT JOIN marcas m ON m.id = p.marca_id
        LEFT JOIN (
          SELECT producto_id, json_agg(json_build_object(
            'id', i.id,
            'almacen_id', i.almacen_id,
            'almacen_nombre', a.nombre,
            'almacen_tipo', a.tipo,
            'stock_fisico', i.stock_fisico,
            'stock_comprometido', i.stock_comprometido,
            'stock_disponible', (i.stock_fisico - i.stock_comprometido)
          ) ORDER BY (i.stock_fisico - i.stock_comprometido) DESC) AS inventario
          FROM inventario i
          LEFT JOIN almacenes a ON a.id = i.almacen_id
          WHERE a.es_materia_prima IS NOT TRUE
          GROUP BY producto_id
        ) inv_arr ON inv_arr.producto_id = p.id
        LEFT JOIN (
          SELECT producto_id, SUM(i.stock_fisico - i.stock_comprometido) AS stock_disponible_total
          FROM inventario i
          JOIN almacenes a ON a.id = i.almacen_id
          WHERE a.es_materia_prima IS NOT TRUE
          GROUP BY producto_id
        ) inv_tot ON inv_tot.producto_id = p.id
        WHERE p.id = ANY(${prodIds})
          ${soloVisibles}
        ORDER BY RANDOM()
      `;
    }
    // Obtener fórmulas (presentaciones) para los productos listados
    const productIds = (rows || []).map((r) => r.id);
    let formulasRows = [];
    if (productIds.length > 0) {
      formulasRows = await sql`
        SELECT id, producto_terminado_id AS producto_id, nombre AS formula_nombre, costo, precio_venta
        FROM formulas WHERE producto_terminado_id = ANY(${productIds}) AND activo = TRUE ORDER BY producto_terminado_id, nombre
      `;
    }
    // Presentaciones sin esencia para una unidad: la tienda las muestra apagadas ("Agotado")
    const formulasSinEsencia = await getFormulaIdsSinEsencia(productIds);
    // Gramos por frasco y gramos que quedan: el carrito no deja sumar más frascos de los que se pueden preparar
    const esencia = await getEsenciaCatalogo(productIds).catch((err) => {
      console.error('No se pudo calcular la esencia del catálogo:', err.message);
      return { porFormula: new Map(), porProducto: new Map() };
    });
    // Agrupar 'formulas' (presentaciones) por producto usando las filas de `formulas`
    const formulasPorProducto = {};
    (formulasRows || []).forEach((f) => {
      const entry = {
        id: f.id,
        nombre: f.formula_nombre || null,
        cantidad: null,
        unidad: null,
        costo: f.costo != null ? Number(f.costo) : null,
        precio_venta: f.precio_venta != null ? Number(f.precio_venta) : null,
        factor_multiplicador_venta: null,
        precio_calculado: null,
        costo_pedido: f.costo != null ? Number(f.costo) : null,
        agotada: formulasSinEsencia.has(Number(f.id)),
        esencia_g: esencia.porFormula.get(Number(f.id)) ?? null,
      };
      if (!formulasPorProducto[f.producto_id]) formulasPorProducto[f.producto_id] = [];
      formulasPorProducto[f.producto_id].push(entry);
    });

    // Productos sin esencia para ninguna presentación: se muestran con el cartel AGOTADO (no se ocultan)
    const agotados = await getAgotadoProductIds(productIds);
    // "Quedan pocos": esencia para 3 o menos frascos de 100 ml. Si falla, el catálogo sale igual sin etiqueta.
    const quedanPocos = await getQuedanPocosProductIds(productIds).catch((err) => {
      console.error('No se pudo calcular "Quedan pocos":', err.message);
      return new Set();
    });
    // Un perfume puede estar en varias categorías (Hombre y Mujer = unisex)
    const categoriasPorProducto = await getCategoriasPorProducto(productIds);
    // Etiqueta "🔥 Más pedido": solo entre los que se ven en la tienda y no están agotados.
    // Si falla el cálculo, el catálogo se muestra igual sin etiqueta.
    const candidatosMasPedido = (rows || [])
      .filter((p) => !agotados.has(Number(p.id)) && (formulasPorProducto[p.id] || []).length > 0)
      .map((p) => Number(p.id));
    const masPedidos = await getMasPedidosIds(candidatosMasPedido, categoriasPorProducto).catch((err) => {
      console.error('No se pudo calcular "Más pedido":', err.message);
      return new Set();
    });

    const enriched = (rows || []).map((p) => {
      const inventario =
        p.inventario && Array.isArray(p.inventario)
          ? p.inventario.map((i) => ({
            id: i.id,
            almacen_id: i.almacen_id,
            almacen_nombre: i.almacen_nombre,
            almacen_tipo: i.almacen_tipo,
            stock_fisico: Number(i.stock_fisico),
            stock_comprometido: Number(i.stock_comprometido),
            stock_disponible: Number(i.stock_disponible),
          }))
          : [];
      const categoria = p.categoria_id
        ? {
          id: p.categoria_id,
          nombre: p.categoria_nombre || null,
          descripcion: p.categoria_descripcion || null,
        }
        : null;
      const marca = p.marca_id
        ? {
          id: p.marca_id,
          nombre: p.marca_nombre || null,
        }
        : null;
      return {
        id: p.id,
        nombre: p.nombre,
        unidad: p.unidad,
        stock: Number(p.stock),
        precio_venta: p.precio_venta,
        destacado: Boolean(p.destacado),
        ...(incluirOcultos ? { oculto: p.visible_en_catalogo === false } : {}),
        agotado: agotados.has(Number(p.id)),
        quedan_pocos: !agotados.has(Number(p.id)) && quedanPocos.has(Number(p.id)),
        esencia_disponible_g: esencia.porProducto.get(Number(p.id)) ?? null,
        mas_pedido: masPedidos.has(Number(p.id)),
        formulas: formulasPorProducto[p.id] || [],
        image_url: p.image_url,
        categoria,
        categorias: categoriasPorProducto[Number(p.id)] || (categoria ? [categoria] : []),
        marca,
        inventario,
        // Ficha del perfume (notas, para quién, etc.): solo si está revisada en el panel
        ficha: fichaPublica(p.ficha),
      };
    })
      // Panel: sin perfumes agotados ni tamaños sin esencia
      .map((prod) => (quitarAgotados ? { ...prod, formulas: prod.agotado ? [] : prod.formulas.filter((f) => !f.agotada) } : prod))
      // Filtrar solo productos que tengan al menos una fórmula (presentación)
      .filter((prod) => Array.isArray(prod.formulas) && prod.formulas.length > 0);

    res.json(enriched);
  } catch (err) {
    console.error('Error en /api/productos/catalogo', err);
    res.status(500).json({ error: err.message });
  }
  };
}

// Tienda (pública): solo perfumes visibles, con los agotados marcados
router.get('/', crearCatalogo());

// Panel (con sesión): lista para "Agregar producto" en un pedido, con ocultos y sin agotados
const paraPedido = express.Router();
paraPedido.get('/', crearCatalogo({ incluirOcultos: true, quitarAgotados: true }));

module.exports = router;
module.exports.paraPedido = paraPedido;
