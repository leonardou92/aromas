// Prueba de despliegue
require('dotenv').config();
const express = require('express');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const app = express();
app.use(express.json());
const corsOptions = {
  origin: (origin, callback) => {
    const allowedOrigins = [
      'https://www.mirraperfumeria.com',
      'https://mirraperfumeria.com',
      'https://s3.mirraperfumeria.com',
      'https://minio.mirraperfumeria.com',
      'http://localhost:5173',
      'http://localhost:8080',
      'http://localhost:8081',
      'http://localhost:3000',
      'http://192.168.0.254:8080'
    ];
    // Permitir si no hay origin (como apps móviles o curl) o si está en la lista
    // Solo el dominio real y sus subdominios (antes bastaba con "contener" mirraperfumeria.com)
    const esDominioMirra = /^https:\/\/([a-z0-9-]+\.)*mirraperfumeria\.com$/i.test(origin || '');
    if (!origin || allowedOrigins.includes(origin) || esDominioMirra) {
      callback(null, true);
    } else {
      callback(new Error('No permitido por CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin']
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions)); // Habilitar pre-flight para todas las rutas

// Human-friendly colorized console logger
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    let userId = '-';
    try {
      const auth = req.headers['authorization'];
      if (auth && auth.startsWith('Bearer ')) {
        const token = auth.split(' ')[1];
        const decoded = jwt.decode(token) || {};
        userId = decoded.id || decoded.userId || decoded.sub || '-';
      }
    } catch (e) { }

    const ip = (
      req.headers['x-forwarded-for'] ||
      req.ip ||
      (req.connection && req.connection.remoteAddress) ||
      '-'
    ).toString();
    const time = new Date().toISOString();
    const method = req.method;
    const url = req.originalUrl || req.url;
    const status = res.statusCode;

    const reset = '\u001b[0m';
    const red = '\u001b[31m';
    const yellow = '\u001b[33m';
    const green = '\u001b[32m';
    let color = green;
    if (status >= 500) color = red;
    else if (status >= 400) color = red;
    else if (status >= 300) color = yellow;

    const line = `${time} | ${method} ${url} | ${color}${status}${reset} | ${duration}ms | ip=${ip} | user=${userId}`;
    console.log(line);
  });
  next();
});

const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./swagger.json');
const whatsappRoutes = require('./routes/whatsapp');

const JWT_SECRET = process.env.JWT_SECRET;

function authMiddleware(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return res.status(401).json({ error: 'Token requerido' });
  const token = authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Token inválido' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token inválido' });
  }
}

// Rutas públicas
app.use('/api/auth', require('./routes/auth'));
// Clientes: solo la búsqueda por cédula del checkout es pública.
// La lista, el resumen y el detalle exigen sesión del personal (no influencers).
function clientesSoloLookupPublico(req, res, next) {
  if (req.path === '/lookup' || req.path === '/lookup-or-create') return next();
  return authMiddleware(req, res, () => {
    if (req.user?.rol === 'influencer') return res.status(403).json({ error: 'No autorizado' });
    return next();
  });
}
app.use('/api/clientes', clientesSoloLookupPublico, require('./routes/clientes'));
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// Permitir creación pública de pedidos de venta sin token (POST)
// Montamos antes de las rutas protegidas para que solo el POST quede público
app.use('/api/pedidos-venta', require('./routes/pedidosVentaPublic'));
app.use('/api/cupones', require('./routes/cuponesPublic'));
app.use('/api/sucursales', require('./routes/sucursalesPublic'));

// Catálogo público de productos (no requiere token)
app.use('/api/productos/catalogo', require('./routes/productosCatalogo'));

// Endpoint público para obtener la tasa de cambio activa
app.use('/api/tasas-cambio/activa', require('./routes/tasasCambioPublic'));
app.use('/api/cintillo/activos', require('./routes/cintilloMensajesPublic'));
app.use('/api/descuento-mayor/activo', require('./routes/descuentoMayorPublic'));
// Reseñas de Google Maps para la página Comunidad (público, guardadas 6 h en memoria)
app.use('/api/resenas-google', require('./routes/resenasGooglePublic'));
app.post('/api/whatsapp/webhook', whatsappRoutes.webhookHandler);

// Enlace propio por perfume (vista previa para WhatsApp/Instagram): /p/ch-good-girl-33
app.get('/p/:slug', require('./routes/compartir').paginaCompartir);
// Foto armada para esa vista previa (1200 × 630 con "Huele a", nombre Mirra e inspirado en)
app.get('/p/:slug/foto.jpg', require('./routes/compartir').fotoCompartir);

// "Avísame cuando llegue": la tienda deja el aviso sin sesión; el panel lo gestiona con sesión (más abajo)
const avisosLlegadaRoutes = require('./routes/avisosLlegada');
app.post('/api/avisos-llegada', avisosLlegadaRoutes.crearAvisoPublico);

// Rastreo MRW Venezuela (público — clientes sin cuenta pueden rastrear)
app.use('/api/mrw', require('./routes/mrw'));

app.use('/api', authMiddleware, (req, res, next) => {
  if (req.user?.rol === 'influencer' && !(req.method === 'GET' && req.path === '/cupones/influencer/dashboard')) {
    return res.status(403).json({ error: 'Tu usuario solo tiene acceso al panel de influencer' });
  }
  return next();
});

// Rutas protegidas
// Lista para "Agregar producto" en un pedido del panel: con ocultos y sin agotados (antes de /api/productos)
app.use('/api/productos/para-pedido', authMiddleware, require('./routes/productosCatalogo').paraPedido);
app.use('/api/productos', authMiddleware, require('./routes/productos'));
app.use('/api/almacenes', authMiddleware, require('./routes/almacenes'));
app.use('/api/sucursales', authMiddleware, require('./routes/sucursales'));
// Usuarios (lista) - requiere token
app.use('/api/users', authMiddleware, require('./routes/users'));
app.use('/api/formulas', authMiddleware, require('./routes/formulas'));
app.use('/api/ordenes-produccion', authMiddleware, require('./routes/ordenesProduccion'));
app.use('/api/inventario', authMiddleware, require('./routes/inventario'));
app.use('/api/pedidos-venta', authMiddleware, require('./routes/pedidosVenta'));
app.use('/api/bancos', authMiddleware, require('./routes/bancos'));
app.use('/api/formas-pago', authMiddleware, require('./routes/formasPago'));
app.use('/api/pagos', authMiddleware, require('./routes/pagos'));
app.use('/api/cupones', authMiddleware, require('./routes/cupones'));
// Precios calculados por el motor de reglas
app.use('/api/precios', authMiddleware, require('./routes/precios'));
// Tasas de cambio
app.use('/api/tasas-cambio', authMiddleware, require('./routes/tasasCambio'));
app.use('/api/cintillo', authMiddleware, require('./routes/cintilloMensajes'));
// Descuento al mayor (reglas editables por el administrador)
app.use('/api/descuento-mayor', authMiddleware, require('./routes/descuentoMayor'));
// Categorias
app.use('/api/categorias', authMiddleware, require('./routes/categorias'));
// Marcas
app.use('/api/marcas', authMiddleware, require('./routes/marcas'));
// Imágenes
app.use('/api/images', require('./routes/imagenes'));
app.use('/api/whatsapp', authMiddleware, whatsappRoutes);
// Nota: tamaños removidos — las presentaciones se manejan ahora vía `formulas`.

app.use('/api/dashboard', authMiddleware, require('./routes/dashboard'));
app.use('/api/alertas', authMiddleware, require('./routes/alertas'));
app.use('/api/avisos-llegada', authMiddleware, avisosLlegadaRoutes);

app.get('/', (req, res) => {
  res.send('API REST Aromas funcionando');
});

app.use((err, req, res, next) => {
  const status = err && Number.isInteger(err.status) ? err.status : 500;
  const message = err && err.message ? err.message : 'Error interno';
  console.error('API error:', message);
  return res.status(status).json({ ok: false, error: message });
});

module.exports = app;
