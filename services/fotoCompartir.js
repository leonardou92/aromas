// Foto para la vista previa al compartir un perfume (WhatsApp, Instagram, Facebook).
// Maqueta aprobada: maquetas/compartir-foto.html, opción B (horizontal con panel), 2026-11-30.
//
// 1200 × 630 (la forma que esas apps muestran completa, sin recortar):
//   izquierda: la foto "Huele a" del perfume (cuadrada, 630 × 630)
//   derecha:   panel crema con el logo, "HUELE A · Pera, peonía y almizcle", una raya dorada,
//              "266. Pera Inglesa", "Inspirado en Burberry Her" y "MIRRA PERFUMERÍA".
//
// Letras: Libre Baskerville (parecida a Bell MT, que no se puede copiar al servidor) y Montserrat,
// ambas libres, en assets/fonts. Se arma en el momento y se guarda en memoria (las últimas 150).
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const ANCHO = 1200;
const ALTO = 630;
const FOTO = 630; // lado de la foto cuadrada
const PANEL_X = FOTO;
const MARGEN = 52; // margen izquierdo del texto dentro del panel
const ANCHO_TEXTO = ANCHO - PANEL_X - MARGEN * 2;

const LETRAS = path.join(__dirname, '..', 'assets', 'fonts');
const SERIF = { archivo: path.join(LETRAS, 'LibreBaskerville-Regular.ttf'), nombre: 'Libre Baskerville' };
const SANS = { archivo: path.join(LETRAS, 'Montserrat-Medium.ttf'), nombre: 'Montserrat Medium' };
const SANS_B = { archivo: path.join(LETRAS, 'Montserrat-Bold.ttf'), nombre: 'Montserrat Bold' };
const LOGO = path.join(__dirname, '..', 'assets', 'isotipo.png');

const COLOR = { fondo: '#f7f2ea', tinta: '#2b2622', suave: '#6b6258', oro: '#b08a57', oroOsc: '#8a6a3e', linea: '#e5dccf' };

// "Pera, peonía y almizcle": la primera nota de salida, corazón y fondo (igual que la tienda, fichaTienda.ts)
function textoHuele(ficha) {
  const n = (ficha && ficha.notas) || {};
  const tres = [n.salida && n.salida[0], n.corazon && n.corazon[0], n.fondo && n.fondo[0]]
    .filter(Boolean).map((x) => String(x).toLowerCase().trim()).filter(Boolean);
  const unicos = [...new Set(tres)];
  if (!unicos.length) return null;
  const t = unicos.length > 1 ? `${unicos.slice(0, -1).join(', ')} y ${unicos[unicos.length - 1]}` : unicos[0];
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Pango (el motor de texto) usa etiquetas tipo HTML: hay que escapar & < >
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Un bloque de texto como imagen transparente (con salto de línea si no cabe)
async function bloque(texto, letra, tamano, color, { espacio = 0, alinear = 'left' } = {}) {
  const marcado = `<span foreground="${color}"${espacio ? ` letter_spacing="${Math.round(espacio * 1024)}"` : ''}>${esc(texto)}</span>`;
  const { data, info } = await sharp({
    text: { text: marcado, font: `${letra.nombre} ${tamano}`, fontfile: letra.archivo, width: ANCHO_TEXTO, dpi: 72, rgba: true, align: alinear, wrap: 'word' },
  }).png().toBuffer({ resolveWithObject: true });
  return { input: data, ancho: info.width, alto: info.height };
}

async function descargar(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`foto ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) throw new Error('foto muy pesada');
    return buf;
  } finally {
    clearTimeout(t);
  }
}

// datos: { fotoUrl, huele, nombre, inspirado }  →  JPG (Buffer)
async function armarFotoCompartir({ fotoUrl, huele, nombre, inspirado }) {
  const original = await descargar(fotoUrl);
  const foto = await sharp(original).rotate().resize(FOTO, FOTO, { fit: 'cover', position: 'centre' }).toBuffer();
  const logo = await sharp(LOGO).resize(64, 64).composite([{
    // círculo: recorta el logo redondo
    input: Buffer.from('<svg width="64" height="64"><circle cx="32" cy="32" r="32" fill="#fff"/></svg>'), blend: 'dest-in',
  }]).png().toBuffer();
  const aro = Buffer.from(`<svg width="68" height="68"><circle cx="34" cy="34" r="33" fill="#fff" stroke="${COLOR.linea}" stroke-width="2"/></svg>`);

  // Textos (de arriba abajo); los que falten no se ponen
  const partes = [];
  if (huele) {
    partes.push({ ...(await bloque('HUELE A', SANS_B, 15, COLOR.oro, { espacio: 4 })), sep: 10 });
    partes.push({ ...(await bloque(huele, SERIF, 34, COLOR.tinta)), sep: 30 });
    partes.push({ raya: true, alto: 3, sep: 28 });
  }
  if (nombre) partes.push({ ...(await bloque(nombre, SANS_B, 23, COLOR.tinta)), sep: 8 });
  if (inspirado) partes.push({ ...(await bloque(`Inspirado en ${inspirado}`, SANS, 18, COLOR.suave)), sep: 0 });

  // Bloque centrado en alto (dejando sitio arriba para el logo y abajo para la marca)
  const total = partes.reduce((s, p) => s + p.alto + p.sep, 0);
  let y = Math.max(110, Math.round((ALTO - total) / 2));
  const capas = [
    { input: foto, left: 0, top: 0 },
    { input: aro, left: ANCHO - 34 - 68, top: 30 },
    { input: logo, left: ANCHO - 34 - 66, top: 32 },
  ];
  for (const p of partes) {
    if (p.raya) capas.push({ input: { create: { width: 58, height: 3, channels: 4, background: COLOR.oro } }, left: PANEL_X + MARGEN, top: y });
    else capas.push({ input: p.input, left: PANEL_X + MARGEN, top: y });
    y += p.alto + p.sep;
  }
  const marca = await bloque('MIRRA PERFUMERÍA', SANS_B, 14, COLOR.oroOsc, { espacio: 3.5 });
  capas.push({ input: marca.input, left: PANEL_X + MARGEN, top: ALTO - 44 - marca.alto + 10 });

  return sharp({ create: { width: ANCHO, height: ALTO, channels: 3, background: COLOR.fondo } })
    .composite(capas)
    .jpeg({ quality: 84, mozjpeg: true })
    .toBuffer();
}

// Versión de la foto: cambia si cambia la foto o algún texto (así WhatsApp no se queda con una vieja)
function versionFoto(datos) {
  return crypto.createHash('sha1').update(JSON.stringify(datos)).digest('hex').slice(0, 10);
}

// Memoria: las últimas 150 fotos armadas (cada una pesa ~60-120 KB)
const memoria = new Map();
async function fotoCompartirEnMemoria(datos) {
  const clave = versionFoto(datos);
  if (memoria.has(clave)) {
    const buf = memoria.get(clave);
    memoria.delete(clave); memoria.set(clave, buf); // la más usada queda al final
    return buf;
  }
  const buf = await armarFotoCompartir(datos);
  memoria.set(clave, buf);
  if (memoria.size > 150) memoria.delete(memoria.keys().next().value);
  return buf;
}

module.exports = { armarFotoCompartir, fotoCompartirEnMemoria, versionFoto, textoHuele, ANCHO, ALTO };
