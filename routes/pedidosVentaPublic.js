const express = require('express');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { sendTextMessage, formatOrderNotificationMessage } = require('../services/waha');
const { resolveClienteFromBody } = require('./clientes');
const { getAgotadoProductIds, getFormulaIdsSinEsencia, getEsenciasQueNoAlcanzan } = require('../services/productosAgotados');
const { faltanSieteMl, avisoSieteMl } = require('../services/minimoSieteMl');
const {
  normalizeCodigo,
  validarCupon,
  calcularDescuento,
  registrarUsoCupon,
} = require('../services/cupones');
const {
  calculateCommission,
  calculateCommissionableBase,
} = require('../services/influencerCommissions');
const { normalizeOrderFulfillment } = require('../services/orderFulfillment');
const { ensureSucursalesTable, sql: branchSql } = require('../services/sucursales');
const { asegurarColumnaSet, limpiarSetEtiqueta } = require('../services/setEtiqueta');
const {
  obtenerConfigDescuentoMayor,
  calcularDescuentoMayor,
  elegirDescuento,
  lineasDelPedido,
  reglasParaGuardar,
} = require('../services/descuentoMayor');

function formatOrderWhatsappNotificationPayload(pedido) {
  return {
    id: pedido.id,
    nombre_cliente: pedido.nombre_cliente,
    telefono: pedido.telefono,
    total: pedido.total,
    tasa_cambio_monto: pedido.tasa_cambio_monto,
    cupon_codigo: pedido.cupon_codigo,
    descuento_cupon: pedido.descuento_cupon,
    descuento_mayor: pedido.descuento_mayor,
    descuento_mayor_porcentaje: pedido.descuento_mayor_porcentaje,
    items: Array.isArray(pedido.productos)
      ? pedido.productos.map((p) => ({
        name: p.producto_nombre,
        quantity: Number(p.cantidad || 0),
        unitPrice: p.precio_venta,
        subtotal: p.subtotal,
      }))
      : [],
  };
}

async function notifyOrderCreatedByWhatsapp(pedido) {
  try {
    const order = formatOrderWhatsappNotificationPayload(pedido);
    const to = order.telefono;
    if (!to) return;
    const message = formatOrderNotificationMessage(order);
    await sendTextMessage({
      to,
      text: message,
      meta: { type: 'order-notification', orderId: pedido?.id || null },
    });
  } catch (error) {
    console.warn('[whatsapp] Error enviando alerta de nuevo pedido:', error.message);
  }
}

function validarPedido(body) {
  // Para pedidos públicos `cliente_id` es opcional (puede venir null/0).
  if (body.cliente_id != null && body.cliente_id !== '' && isNaN(Number(body.cliente_id)))
    return 'ID de cliente inválido';
  if (body.entrega != null) {
    if (!String(body.nombre_cliente || '').trim()) return 'nombre_cliente requerido';
    if (!String(body.telefono || '').trim()) return 'telefono requerido';
    if (!String(body.cedula || '').trim()) return 'cedula requerida';
    if (!/^\d{11,}$/.test(String(body.telefono).trim())) {
      return 'teléfono debe contener al menos 11 dígitos numéricos';
    }
  }
  // Aceptamos compatiblemente `productos` o `lineas` como nombre del array enviado desde el front
  const productosArray = Array.isArray(body.productos)
    ? body.productos
    : Array.isArray(body.lineas)
      ? body.lineas
      : null;
  if (!Array.isArray(productosArray) || productosArray.length === 0)
    return 'Productos (array `productos` o `lineas`) requeridos';
  for (const p of productosArray) {
    if (!p.producto_id || isNaN(Number(p.producto_id))) return 'ID de producto requerido';
    if (!p.cantidad || isNaN(Number(p.cantidad))) return 'Cantidad requerida';
  }
  // estado es opcional para pedidos públicos (se fuerza a 'Pendiente' en la inserción)
  if (body.estado != null && !['Pendiente', 'Enviado', 'Completado'].includes(body.estado))
    return 'Estado inválido';
  // Si se provee tasa_cambio_monto debe ser un número positivo
  if (
    body.tasa_cambio_monto != null &&
    (isNaN(Number(body.tasa_cambio_monto)) || Number(body.tasa_cambio_monto) <= 0)
  )
    return 'tasa_cambio_monto inválida';
  // El cupón es opcional; si viene debe ser un código no vacío
  if (body.cupon_codigo != null && body.cupon_codigo !== '' && !normalizeCodigo(body.cupon_codigo))
    return 'cupon_codigo inválido';
  if (body.entrega != null) {
    const fulfillment = normalizeOrderFulfillment(body.entrega);
    if (fulfillment.error) return fulfillment.error;
  }
  return null;
}

// Endpoint público para crear pedidos de venta (no requiere token)
router.post('/', async (req, res) => {
  console.log('Public POST /api/pedidos-venta body:', req.body);
  const error = validarPedido(req.body);
  if (error) return res.status(400).json({ error });
  try {
    // Asegurar columnas de snapshot por si la migración no se ejecutó en este entorno
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS costo_unitario NUMERIC;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS precio_venta NUMERIC;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS nombre_producto TEXT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS formula_id INT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS formula_nombre TEXT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS orden_produccion_id INT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS produccion_creada BOOLEAN DEFAULT FALSE;`;
    } catch (e) { }
    // Etiqueta del Set toda ocasión (para mostrar el pedido agrupado)
    await asegurarColumnaSet();
    // Columnas de cupón en pedidos_venta (por si la migración no se ejecutó en este entorno)
    try {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS cupon_id INTEGER;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS cupon_codigo TEXT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS descuento_cupon NUMERIC(12, 2) NOT NULL DEFAULT 0;`;
    } catch (e) { }
    await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS tipo_entrega TEXT;`;
    await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS datos_entrega JSONB NOT NULL DEFAULT '{}'::jsonb;`;
    // Note: no legacy tamano columns required here.
    const { cliente_id, estado, nombre_cliente, telefono, cedula, tasa_cambio_monto } = req.body;
    // Compatibilidad: aceptar `productos` o `lineas`
    const productos = Array.isArray(req.body.productos)
      ? req.body.productos
      : Array.isArray(req.body.lineas)
        ? req.body.lineas
        : [];
    const fulfillmentInput = req.body.entrega == null ? null : normalizeOrderFulfillment(req.body.entrega).value;
    let fulfillmentDetails = fulfillmentInput;
    if (fulfillmentInput?.tipo === 'tienda') {
      await ensureSucursalesTable();
      const branchRows = await branchSql`
        SELECT id, nombre, direccion
        FROM sucursales
        WHERE id = ${fulfillmentInput.sucursal_id} AND activa = TRUE
        LIMIT 1
      `;
      if (!branchRows.length) {
        return res.status(400).json({ error: 'La sucursal elegida ya no está disponible' });
      }
      fulfillmentDetails = {
        ...fulfillmentInput,
        sucursal_nombre: branchRows[0].nombre,
        sucursal_direccion: branchRows[0].direccion,
      };
    }

    // Validar el cupón en el servidor: el cliente nunca decide el monto del descuento
    const cuponCodigo = normalizeCodigo(req.body.cupon_codigo);
    let cuponAplicado = null;
    if (cuponCodigo) {
      const resultadoCupon = await validarCupon(cuponCodigo);
      if (!resultadoCupon.ok) {
        // 400: el cupón viene en el cuerpo de la petición y no se pudo aplicar
        return res.status(400).json({ error: resultadoCupon.error, cupon_invalido: true });
      }
      cuponAplicado = resultadoCupon.cupon;
    }

    // No se aceptan perfumes ocultos de la tienda ni tamaños desactivados, aunque sigan en el
    // carrito guardado del cliente (el panel usa otra ruta y no pasa por aquí).
    const idsPedidos = [...new Set(productos.map((p) => Number(p.producto_id)))];
    const idsFormPedidas = [...new Set(productos.map((p) => Number(p.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
    const filasProd = await sql`SELECT id, nombre, COALESCE(visible_en_catalogo, TRUE) AS visible FROM productos WHERE id = ANY(${idsPedidos})`;
    const filasForm = idsFormPedidas.length
      ? await sql`SELECT id, nombre, producto_terminado_id, COALESCE(activo, FALSE) AS activo FROM formulas WHERE id = ANY(${idsFormPedidas})`
      : [];
    const prodPorId = new Map((filasProd || []).map((r) => [Number(r.id), r]));
    const formPorId = new Map((filasForm || []).map((r) => [Number(r.id), r]));
    const noDisponibles = productos.filter((p) => {
      const prod = prodPorId.get(Number(p.producto_id));
      if (!prod || !prod.visible) return true;
      const fid = Number(p.formula_id);
      if (!(Number.isInteger(fid) && fid > 0)) return false;
      const f = formPorId.get(fid);
      return !f || !f.activo || Number(f.producto_terminado_id) !== Number(p.producto_id);
    });
    if (noDisponibles.length > 0) {
      const nombres = noDisponibles.map((p) => {
        const f = formPorId.get(Number(p.formula_id));
        const prod = prodPorId.get(Number(p.producto_id));
        return (prod && prod.visible && f?.nombre) || prod?.nombre || 'un perfume';
      });
      return res.status(400).json({
        error: `Ya no está disponible: ${[...new Set(nombres)].join(', ')}. Quítalo del carrito para continuar.`,
        productos_no_disponibles: [...new Set(noDisponibles.map((p) => Number(p.producto_id)))],
      });
    }

    // No se aceptan tamaños sin esencia suficiente, aunque estén en el carrito.
    // Cada línea se revisa por su presentación (formula_id); si no trae, por el perfume completo.
    const idsProducto = productos.map((p) => p.producto_id);
    const formulasSinEsencia = await getFormulaIdsSinEsencia(idsProducto);
    const agotados = await getAgotadoProductIds(idsProducto);
    const lineasSinEsencia = productos.filter((p) => {
      const fid = Number(p.formula_id);
      return Number.isInteger(fid) && fid > 0 ? formulasSinEsencia.has(fid) : agotados.has(Number(p.producto_id));
    });
    if (lineasSinEsencia.length > 0) {
      const idsF = [...new Set(lineasSinEsencia.map((p) => Number(p.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
      const idsP = [...new Set(lineasSinEsencia.map((p) => Number(p.producto_id)))];
      const nombresF = idsF.length ? await sql`SELECT nombre FROM formulas WHERE id = ANY(${idsF})` : [];
      const nombresP = await sql`SELECT id, nombre FROM productos WHERE id = ANY(${idsP})`;
      const sinTamano = lineasSinEsencia.filter((p) => !(Number(p.formula_id) > 0)).map((p) => (nombresP || []).find((n) => Number(n.id) === Number(p.producto_id))?.nombre).filter(Boolean);
      const lista = [...(nombresF || []).map((n) => n.nombre), ...sinTamano];
      return res.status(400).json({
        error: `Ya no queda esencia para: ${lista.join(', ')}. Quítalo del carrito o elige otro tamaño para continuar.`,
        productos_agotados: idsP,
        formulas_agotadas: idsF,
      });
    }

    // Todo el pedido junto: la esencia que piden todas las líneas (p. ej. 2 de 50 ml, o 50 ml + 30 ml
    // del mismo perfume) no puede pasar de lo que queda
    const noAlcanzan = await getEsenciasQueNoAlcanzan(productos);
    if (noAlcanzan.length > 0) {
      const idsF = [...new Set(noAlcanzan.flatMap((x) => x.formulas))];
      const filas = await sql`
        SELECT f.id, p.nombre AS producto
        FROM formulas f JOIN productos p ON p.id = f.producto_terminado_id WHERE f.id = ANY(${idsF})`;
      // Nombre del perfume de cada esencia que no alcanza
      const nombres = noAlcanzan.map((x) => (filas || []).find((f) => x.formulas.includes(Number(f.id)))?.producto || x.nombre);
      return res.status(400).json({
        error: `No queda esencia suficiente para la cantidad pedida de: ${[...new Set(nombres)].join(', ')}. Baja la cantidad o elige otro tamaño para continuar.`,
        formulas_sin_esencia_suficiente: idsF,
      });
    }

    // Mínimo de 4 perfumes de 7 ml si el pedido no trae ninguno de 30 ml o más (el tamaño sale de la fórmula)
    const idsFormula = [...new Set(productos.map((p) => Number(p.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
    if (idsFormula.length > 0) {
      const formulas = await sql`SELECT id, nombre FROM formulas WHERE id = ANY(${idsFormula})`;
      const nombrePorId = new Map((formulas || []).map((f) => [Number(f.id), f.nombre]));
      const faltan = faltanSieteMl(productos.map((p) => ({ nombre: nombrePorId.get(Number(p.formula_id)), cantidad: p.cantidad })));
      if (faltan > 0) return res.status(400).json({ error: avisoSieteMl(faltan), faltan_7ml: faltan });
    }

    const resolvedCliente = await resolveClienteFromBody(req.body);
    const clienteIdValue =
      resolvedCliente && resolvedCliente.cliente_id != null ? Number(resolvedCliente.cliente_id) : null;
    const forcedEstado = 'Pendiente';
    // Capturar IP y User-Agent para trazabilidad
    const origenIp = (req.headers['x-forwarded-for'] || req.ip || '').toString();
    const userAgent = (req.headers['user-agent'] || '').toString();

    // Reglas del descuento al mayor (también crea sus columnas la primera vez).
    // Si no se pueden leer, el pedido se crea igual, sin descuento al mayor.
    let configMayor = null;
    try {
      configMayor = await obtenerConfigDescuentoMayor();
    } catch (error) {
      console.error('[descuento-mayor] No se pudieron leer las reglas; pedido sin descuento al mayor:', error.message || error);
    }

    // Ejecutar en transacción: crear pedido público y guardar snapshots por línea
    await sql`BEGIN`;
    try {
      // Tasa del pedido: la que envía la tienda; si no llega, se usa la tasa activa en ese momento
      // (así el pedido nunca queda sin tasa y el total en Bs se ve desde el inicio).
      let tasaMontoVal = tasa_cambio_monto != null ? Number(tasa_cambio_monto) : null;
      if (tasaMontoVal == null) {
        const activa = await sql`SELECT monto FROM tasas_cambio WHERE activo = TRUE ORDER BY id DESC LIMIT 1`;
        const montoActivo = activa?.[0]?.monto != null ? Number(activa[0].monto) : null;
        if (montoActivo != null && Number.isFinite(montoActivo) && montoActivo > 0) tasaMontoVal = montoActivo;
      }

      // Insertar pedido público (sin validar ni reservar stock)
      const pedido = await sql`
        INSERT INTO pedidos_venta (cliente_id, nombre_cliente, telefono, cedula, estado, fecha, origen_ip, user_agent, tasa_cambio_monto, tipo_entrega, datos_entrega)
        VALUES (
          ${clienteIdValue},
          ${resolvedCliente?.nombre_cliente || nombre_cliente || null},
          ${resolvedCliente?.telefono || telefono || null},
          ${resolvedCliente?.cedula || cedula || null},
          ${forcedEstado},
          CURRENT_TIMESTAMP AT TIME ZONE 'America/Caracas',
          ${origenIp || null},
          ${userAgent || null},
          ${tasaMontoVal},
          ${fulfillmentDetails?.tipo || null},
          ${JSON.stringify(fulfillmentDetails || {})}::jsonb
        ) RETURNING *
      `;

      for (const p of productos) {
        // Obtener snapshot: preferir fórmula si se provee, sino datos del producto
        let precioUnitario = null;
        let costoUnitario = null;
        let nombreProducto = null;
        let formulaIdToSave = null;
        let formulaNombreToSave = null;
        if (p.formula_id != null) {
          const fRow = await sql`SELECT precio_venta, costo, nombre FROM formulas WHERE id = ${p.formula_id} LIMIT 1`;
          if (fRow && fRow[0]) {
            precioUnitario = fRow[0].precio_venta != null ? fRow[0].precio_venta : null;
            costoUnitario = fRow[0].costo != null ? fRow[0].costo : null;
            nombreProducto = fRow[0].nombre != null ? fRow[0].nombre : null;
            formulaIdToSave = Number(p.formula_id);
            formulaNombreToSave = fRow[0].nombre != null ? fRow[0].nombre : null;
          }
        }
        if (precioUnitario == null || costoUnitario == null || nombreProducto == null) {
          const prodRow =
            await sql`SELECT precio_venta, costo, nombre FROM productos WHERE id = ${p.producto_id}`;
          if (prodRow && prodRow[0]) {
            precioUnitario = precioUnitario == null ? prodRow[0].precio_venta : precioUnitario;
            costoUnitario = costoUnitario == null ? prodRow[0].costo : costoUnitario;
            nombreProducto = nombreProducto == null ? prodRow[0].nombre : nombreProducto;
          }
        }
        // insertar la línea (guardando formula_id/formula_nombre si se proporcionó)
        await sql`INSERT INTO pedido_venta_productos (pedido_venta_id, producto_id, cantidad, costo_unitario, precio_venta, nombre_producto, formula_id, formula_nombre, orden_produccion_id, produccion_creada, set_etiqueta) VALUES (${pedido[0].id}, ${p.producto_id}, ${p.cantidad}, ${costoUnitario}, ${precioUnitario}, ${nombreProducto}, ${formulaIdToSave}, ${formulaNombreToSave}, ${null}, ${false}, ${limpiarSetEtiqueta(p.set_etiqueta)})`;
      }

      // Calcular el total bruto de las líneas ya guardadas (mismo criterio que el detalle final)
      const totalRow = await sql`
        SELECT COALESCE(SUM(pv.cantidad * COALESCE(pv.precio_venta, prod.precio_venta, 0)), 0) AS total
        FROM pedido_venta_productos pv
        LEFT JOIN productos prod ON prod.id = pv.producto_id
        WHERE pv.pedido_venta_id = ${pedido[0].id}
      `;
      const totalBase = totalRow && totalRow[0] ? Number(totalRow[0].total) || 0 : 0;

      // Descuento al mayor (solo perfumes de los tamaños configurados) frente al cupón:
      // se aplica únicamente el que descuenta más; nunca los dos.
      const mayor = configMayor
        ? calcularDescuentoMayor(await lineasDelPedido(pedido[0].id), configMayor)
        : { unidades: 0, base: 0, porcentaje: 0, descuento: 0, siguiente: null };
      const descuentoCuponPosible = cuponAplicado
        ? calcularDescuento(totalBase, cuponAplicado.descuento_porcentaje)
        : 0;
      const descuentoElegido = elegirDescuento(descuentoCuponPosible, mayor.descuento);
      let cuponNoAplicado = null;
      if (descuentoElegido === 'mayor' && cuponAplicado) {
        cuponNoAplicado = { codigo: cuponAplicado.codigo, descuento_porcentaje: cuponAplicado.descuento_porcentaje };
        cuponAplicado = null;
      }
      const descuentoMayor = descuentoElegido === 'mayor' ? mayor.descuento : 0;
      const porcentajeMayor = descuentoElegido === 'mayor' ? mayor.porcentaje : null;
      if (configMayor) {
        // Porcentaje 0 = pedido evaluado sin descuento: así, si el panel le agrega perfumes,
        // el descuento al mayor se recalcula (los pedidos viejos, con NULL, no se tocan).
        // Se guarda una copia de las reglas de hoy: si cambian en el panel, este pedido no cambia.
        await sql`
          UPDATE pedidos_venta
          SET descuento_mayor = ${descuentoMayor}, descuento_mayor_porcentaje = ${porcentajeMayor ?? 0},
              descuento_mayor_reglas = ${JSON.stringify(reglasParaGuardar(configMayor))}::jsonb
          WHERE id = ${pedido[0].id}
        `;
      }

      // Aplicar el cupón: descuento calculado en el servidor y registrado en el canje
      let descuentoCupon = 0;
      if (cuponAplicado) {
        descuentoCupon = descuentoCuponPosible;
        const esInfluencer = cuponAplicado.colaborador_tipo === 'influencer';
        const baseComisionable = esInfluencer
          ? calculateCommissionableBase(Math.max(0, totalBase - descuentoCupon), 0)
          : 0;
        const porcentajeComision = esInfluencer ? cuponAplicado.porcentaje_comision : 0;
        const comisionMonto = calculateCommission(baseComisionable, porcentajeComision);
        const uso = await registrarUsoCupon(
          cuponAplicado,
          pedido[0].id,
          descuentoCupon,
          clienteIdValue,
          {
            base_comisionable: baseComisionable,
            porcentaje_comision: porcentajeComision,
            comision_monto: comisionMonto,
          }
        );
        if (!uso.ok) {
          await sql`ROLLBACK`;
          return res.status(400).json({ error: uso.error, cupon_invalido: true });
        }
        await sql`
          UPDATE pedidos_venta
          SET cupon_id = ${cuponAplicado.id},
              cupon_codigo = ${cuponAplicado.codigo},
              descuento_cupon = ${descuentoCupon}
          WHERE id = ${pedido[0].id}
        `;
      }
      await sql`COMMIT`;

      const productosDetalle = await sql`
        SELECT pv.id, pv.pedido_venta_id, pv.producto_id, pv.cantidad, pv.formula_id, pv.formula_nombre, pv.set_etiqueta,
               COALESCE(pv.nombre_producto, prod.nombre) AS producto_nombre,
               COALESCE(pv.precio_venta, prod.precio_venta) AS precio_venta,
               COALESCE(pv.costo_unitario, prod.costo) AS costo,
               pv.orden_produccion_id,
               COALESCE(pv.produccion_creada, FALSE) AS produccion_creada,
               prod.image_url,
               (COALESCE(op.produced_total,0) >= pv.cantidad) AS produccion_completada
        FROM pedido_venta_productos pv
        LEFT JOIN productos prod ON prod.id = pv.producto_id
        LEFT JOIN (
          SELECT producto_terminado_id, COALESCE(SUM(cantidad),0) AS produced_total
          FROM ordenes_produccion WHERE estado = 'Completada' GROUP BY producto_terminado_id
        ) op ON op.producto_terminado_id = prod.id
        WHERE pv.pedido_venta_id = ${pedido[0].id}
      `;
      let total = 0;
      const productosMapeados = productosDetalle.map((item) => {
        const cantidad = Number(item.cantidad);
        const precio = item.precio_venta != null ? parseFloat(item.precio_venta) : 0;
        const costo = item.costo != null ? parseFloat(item.costo) : null;
        const subtotal = cantidad * (isNaN(precio) ? 0 : precio);
        total += subtotal;
        return {
          id: item.id,
          pedido_venta_id: item.pedido_venta_id,
          producto_id: item.producto_id,
          formula_id: item.formula_id || null,
          formula_nombre: item.formula_nombre || null,
          set_etiqueta: item.set_etiqueta || null,
          orden_produccion_id: item.orden_produccion_id || null,
          produccion_creada: !!item.produccion_creada,
          cantidad,
          producto_nombre: item.producto_nombre,
          precio_venta: isNaN(precio) ? null : precio,
          costo: costo,
          image_url: item.image_url,
          subtotal,
        };
      });
      // El total devuelto es el neto: ya incluye el descuento aplicado (cupón o al mayor)
      const totalFinal = Math.max(0, Number((total - descuentoCupon - descuentoMayor).toFixed(2)));
      // No incluir componentes en la respuesta pública: el front usará `formula_id` para crear la orden de producción
      const pedidoObj = {
        ...pedido[0],
        productos: productosMapeados,
        total: totalFinal,
        total_base: Number(total.toFixed(2)),
        descuento_cupon: Number(descuentoCupon.toFixed(2)),
        cupon_id: cuponAplicado ? cuponAplicado.id : (pedido[0].cupon_id ?? null),
        cupon_codigo: cuponAplicado ? cuponAplicado.codigo : (pedido[0].cupon_codigo ?? null),
        cupon_descuento_porcentaje: cuponAplicado ? cuponAplicado.descuento_porcentaje : null,
        descuento_mayor: Number(descuentoMayor.toFixed(2)),
        descuento_mayor_porcentaje: porcentajeMayor,
        descuento_mayor_unidades: mayor.unidades,
        // Si el cliente escribió un cupón pero el descuento al mayor era más alto, el cupón no se usó
        cupon_no_aplicado: cuponNoAplicado,
        // Compatibilidad cliente: antiguamente se devolvía `produccionesCreadas`.
        // Aquí no creamos producciones al momento de crear el pedido, así que devolvemos arreglo vacío.
        produccionesCreadas: [],
        producciones: [],
      };

      notifyOrderCreatedByWhatsapp(pedidoObj);
      res.status(201).json(pedidoObj);
    } catch (errTx) {
      try {
        await sql`ROLLBACK`;
      } catch (e) { }
      throw errTx;
    }
  } catch (err) {
    console.error('Error creating public pedido:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
