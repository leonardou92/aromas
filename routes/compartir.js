// Enlace propio por perfume: GET /p/:slug  (ej. /p/ch-good-girl-33)
// WhatsApp, Instagram y Facebook leen esta página para armar la vista previa (foto, nombre, precio).
// Las personas son llevadas enseguida a la tienda con ese perfume abierto (/?producto=33).
const { neon } = require('@neondatabase/serverless');
const { getAgotadoProductIds } = require('../services/productosAgotados');
const { fichaPublica } = require('../services/fichaPerfume');
const { fotoCompartirEnMemoria, versionFoto, textoHuele, ANCHO, ALTO } = require('../services/fotoCompartir');

const sql = neon(process.env.DATABASE_URL);
const TIENDA_URL = String(process.env.TIENDA_URL || 'https://www.mirraperfumeria.com').replace(/\/$/, '');

const escapar = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// "56. CH GOOD GIRL" -> "CH Good Girl"
function nombreBonito(nombre) {
  const limpio = String(nombre || '').replace(/^\s*\d+\.\s*/, '').trim().toLowerCase();
  return limpio
    .split(' ')
    // Siglas con puntos (V.S) o cortas conocidas (CH, YSL...) en mayúsculas; el resto con inicial mayúscula
    .map((w) => (/\./.test(w) || /^(ch|vs|ysl|dg|cr|jpg|ck)$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}
// Igual que slugPerfume del front (src/lib/compartir.ts): "279. MONTALE ROSES MUSK" + 634 -> "montale-roses-musk-634"
function slugPerfume(p) {
  const base = String(p.nombre || '').replace(/^\s*\d+\.\s*/, '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${base || 'perfume'}-${p.id}`;
}
const tamanoDe = (nombreFormula) => {
  const m = String(nombreFormula || '').match(/(\d+(?:[.,]\d+)?)\s*ml/i);
  return m ? Number(m[1].replace(',', '.')) : null;
};

// Datos de la foto armada (services/fotoCompartir.js): solo si la ficha tiene la foto "Huele a"
function datosFoto(p, ficha) {
  const fotoUrl = ficha?.fotos?.huele;
  if (!fotoUrl || !/^https?:\/\//i.test(fotoUrl)) return null;
  const numero = (/^\s*(\d+)\s*[.\-)]/.exec(p.nombre || '') || [])[1];
  const nombreMirra = String(ficha.nombre_mirra || '').trim();
  return {
    fotoUrl: fotoUrl.replace(/^http:\/\//i, 'https://'),
    huele: textoHuele(ficha),
    nombre: nombreMirra ? (numero ? `${numero}. ${nombreMirra}` : nombreMirra) : nombreBonito(p.nombre),
    inspirado: String(ficha.inspirado_en || '').trim() || null,
  };
}

async function buscarProducto(id) {
  const filas = await sql`
    SELECT p.*,
      (SELECT json_agg(json_build_object('nombre', f.nombre, 'precio', f.precio_venta) ORDER BY f.precio_venta)
         FROM formulas f WHERE f.producto_terminado_id = p.id AND f.activo = TRUE) AS presentaciones
    FROM productos p
    WHERE p.id = ${id} AND COALESCE(p.visible_en_catalogo, TRUE) = TRUE
    LIMIT 1
  `;
  return filas[0] || null;
}

async function paginaCompartir(req, res) {
  const id = Number((String(req.params.slug || '').match(/(\d+)$/) || [])[1]);
  const tiendaProducto = Number.isInteger(id) && id > 0 ? `${TIENDA_URL}/?producto=${id}` : TIENDA_URL;
  try {
    if (!Number.isInteger(id) || id <= 0) return res.redirect(302, TIENDA_URL);
    const p = await buscarProducto(id);
    if (!p) return res.redirect(302, TIENDA_URL);
    const agotado = (await getAgotadoProductIds([id], sql)).has(id);
    const ficha = fichaPublica(p.ficha);
    const pres = (p.presentaciones || []).filter((x) => x && x.precio != null);
    const tamanos = Array.from(new Set(pres.map((x) => tamanoDe(x.nombre)).filter(Boolean))).sort((a, b) => a - b);

    // Con nombre Mirra (estilo nuevo): "Café de Medianoche · Inspirado en Black Opium".
    // Sin nombre Mirra: como siempre, "Black Opium · Mirra Perfumería".
    const nombreMirra = String(ficha?.nombre_mirra || '').trim();
    const inspirado = String(ficha?.inspirado_en || '').trim();
    const nombre = nombreMirra || nombreBonito(p.nombre);
    const titulo = nombreMirra
      ? `${nombreMirra} · Inspirado en ${inspirado || nombreBonito(p.nombre)}`
      : `${nombre} · Mirra Perfumería`;
    const partes = [];
    if (!nombreMirra && inspirado) partes.push(`Inspirado en ${inspirado}.`);
    if (agotado) partes.push('Agotado por el momento: déjanos tu WhatsApp y te avisamos cuando llegue.');
    // Sin precio: WhatsApp guarda la vista previa en el mensaje y un precio (en $ o Bs) quedaría viejo.
    // El cliente ve el precio al día en la tienda.
    else if (tamanos.length) partes.push(`${tamanos.join(', ').replace(/, (\d+)$/, ' y $1')} ml`);
    if (nombreMirra) partes.push('Mirra Perfumería');
    const descripcion = partes.join(' · ').replace(' · Agotado', ' Agotado') || 'Perfumes inspirados en las grandes fragancias.';
    // Foto: si la ficha tiene la foto "Huele a", una foto armada de 1200 × 630 con el texto encima
    // (/p/<id>/foto.jpg; ?v= cambia si cambia algo, para que WhatsApp no se quede con una vieja).
    // Si no, la foto de siempre. WhatsApp a veces no muestra fotos con http: se pide siempre por https.
    const armada = datosFoto(p, ficha);
    const imagen = armada
      ? `${TIENDA_URL}/p/${id}/foto.jpg?v=${versionFoto(armada)}`
      : /^https?:\/\//i.test(p.image_url || '')
        ? p.image_url.replace(/^http:\/\//i, 'https://')
        : `${TIENDA_URL}/logo.png`;
    const enlace = `${TIENDA_URL}/p/${escapar(req.params.slug)}`;
    // Dirección oficial para Google: la página del perfume en la tienda (/perfume/<nombre>-<id>, la entrega
    // servidor-tienda.mjs del front). A las personas se las sigue llevando a /?producto=<id>.
    const paginaPerfume = `${TIENDA_URL}/perfume/${slugPerfume(p)}`;

    res.set('Cache-Control', 'public, max-age=600');
    res.type('html').send(`<!doctype html>
<html lang="es"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapar(titulo)}</title>
<meta name="description" content="${escapar(descripcion)}">
<meta property="og:type" content="product">
<meta property="og:site_name" content="Mirra Perfumería">
<meta property="og:title" content="${escapar(titulo)}">
<meta property="og:description" content="${escapar(descripcion)}">
<meta property="og:image" content="${escapar(imagen)}">${armada ? `
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="${ANCHO}">
<meta property="og:image:height" content="${ALTO}">
<meta property="og:image:alt" content="${escapar(titulo)}">` : ''}
<meta property="og:url" content="${enlace}">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${escapar(paginaPerfume)}">
<script>location.replace(${JSON.stringify(tiendaProducto)});</script>
</head><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px 16px">
<p>Abriendo <a href="${escapar(tiendaProducto)}">${escapar(nombre)} en Mirra Perfumería</a>…</p>
</body></html>`);
  } catch (error) {
    console.error('[compartir] Error armando la vista previa:', error && error.message ? error.message : error);
    return res.redirect(302, tiendaProducto);
  }
}

// GET /p/:id/foto.jpg — la foto armada para la vista previa (ver services/fotoCompartir.js)
async function fotoCompartir(req, res) {
  const id = Number((String(req.params.slug || '').match(/(\d+)$/) || [])[1]);
  try {
    if (!Number.isInteger(id) || id <= 0) return res.status(404).end();
    const p = await buscarProducto(id);
    const armada = p && datosFoto(p, fichaPublica(p.ficha));
    if (!armada) return res.status(404).end();
    const jpg = await fotoCompartirEnMemoria(armada);
    // Un día en caché: la dirección trae ?v=, así que un cambio de texto o foto pide una nueva
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/jpeg').send(jpg);
  } catch (error) {
    console.error('[compartir] Error armando la foto:', error && error.message ? error.message : error);
    // Si algo falla, la foto "Huele a" tal cual (mejor que nada)
    try {
      const p = await buscarProducto(id);
      const url = p && fichaPublica(p.ficha)?.fotos?.huele;
      if (url) return res.redirect(302, url.replace(/^http:\/\//i, 'https://'));
    } catch { /* sigue abajo */ }
    return res.status(500).end();
  }
}

module.exports = { paginaCompartir, fotoCompartir, nombreBonito };
