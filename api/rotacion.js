/* ============================================================================
   api/rotacion.js — v71.5 «Análisis y Reposición» (Logística Lustrol)
   Endpoint serverless para Vercel (Node.js): GET /api/rotacion
   ============================================================================ */
const sql = require('mssql');

const SUCURSAL = 6084;          // depósito Lustrol (regla fija del negocio)
const ESTADO_STOCK = 1;         // EstadoStockID = 1 (stock disponible)
const DB_VISTAS = 'centum_bi';  // base donde viven las vistas del BI

const CANDIDATAS_ARTICULOS = [
  'Articulos_VIEW',
  'Articulo_VIEW',
  'ArticulosSucursales_VIEW',
  'Productos_VIEW',
];
const CANDIDATAS_PROVEEDORES = [
  'Proveedores_VIEW',
  'Proveedor_VIEW',
];
const CANDIDATAS_ITEMS_VENTA = [
  'Venta_Items_VIEW',
  'Ventas_Items_VIEW',
  'VentasItems_VIEW',
  'Comprobantes_Items_VIEW',
  'ComprobantesItems_VIEW',
  'Factura_Items_VIEW',
  'Facturas_Items_VIEW',
];
const CANDIDATAS_CABECERA_VENTAS = [
  'Ventas_VIEW',
  'VentasCabecera_VIEW',
  'Comprobantes_VIEW',
  'ComprobantesVenta_VIEW',
  'Facturas_VIEW',
];
const CANDIDATAS_STOCK = [
  'ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW',
  'ArticulosExistenciasSucursales_VIEW',
  'ArticulosExistencias_VIEW',
  'ExistenciasSucursales_VIEW',
  'StockSucursales_VIEW',
  'Existencias_VIEW',
];

const VENTANAS_VALIDAS = [30, 60, 90, 180];
const DIAS_DEFAULT = 90;
const INACTIVO_DEFAULT = 90;
const COB_MIN_DEFAULT = 10;
const COB_COMPRA_DEFAULT = 20;
const MAX_FILAS = 5000;
const ULTIMA_VENTA_DIAS = 365;
const MAX_DURATION_S = 60;
const PLAZO_INTERNO_MS = 52000;

function getPool() {
  if (getPool.promise) return getPool.promise;
  const cfg = {
    server: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '1433', 10),
    database: process.env.DB_NAME || DB_VISTAS,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
    requestTimeout: 45000,
    connectionTimeout: 15000,
    pool: { max: 4, min: 0, idleTimeoutMillis: 30000 },
  };
  if (!cfg.server || !cfg.database || !cfg.user || !cfg.password) {
    return Promise.reject(new Error('Faltan variables de entorno DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD en Vercel (Settings → Environment Variables).'));
  }
  const p = new sql.ConnectionPool(cfg).connect();
  p.catch(() => { getPool.promise = null; });
  getPool.promise = p;
  return p;
}

const corchetes = t => '[' + String(t).replace(/]/g, ']]') + ']';
const fqVista = (esquema, vista) => `${corchetes(DB_VISTAS)}.${corchetes(esquema || 'dbo')}.${corchetes(vista)}`;

function elegirVista(candidatas, todasLasVistas, regexFallback) {
  const mapa = new Map(todasLasVistas.map(f => [f.vista, f.esquema]));
  for (const cand of candidatas) {
    if (mapa.has(cand)) return fqVista(mapa.get(cand), cand);
  }
  if (regexFallback && todasLasVistas.length) {
    const match = todasLasVistas.find(f => regexFallback.test(f.vista));
    if (match) return fqVista(match.esquema, match.vista);
  }
  return null;
}

async function resolverVistas(pool) {
  if (pool.__vistasResueltas) return pool.__vistasResueltas;

  let todasLasVistas = [];
  try {
    const r = await pool.request().query(
      `SELECT v.name AS vista, s.name AS esquema
       FROM ${corchetes(DB_VISTAS)}.sys.views v
       JOIN ${corchetes(DB_VISTAS)}.sys.schemas s ON s.schema_id = v.schema_id`
    );
    todasLasVistas = r.recordset.map(f => ({ vista: f.vista, esquema: f.esquema }));
  } catch (eSys) {
    todasLasVistas = [];
  }

  const resuelto = {
    articulosVista: elegirVista(CANDIDATAS_ARTICULOS, todasLasVistas, /articul|producto/i),
    proveedoresVista: elegirVista(CANDIDATAS_PROVEEDORES, todasLasVistas, /provee/i),
    itemsVentaVista: elegirVista(
      CANDIDATAS_ITEMS_VENTA,
      todasLasVistas,
      /(venta|comprobant|factur).*(item|detalle|renglon)|(item|detalle|renglon).*(venta|comprobant|factur)/i
    ),
    cabeceraVista: elegirVista(
      CANDIDATAS_CABECERA_VENTAS,
      todasLasVistas,
      /^(?=.*(venta|comprobant|factur))^(?!.*(item|detalle|renglon|articulo|cliente|vendedor)).*$/i
    ),
    stockVista: elegirVista(CANDIDATAS_STOCK, todasLasVistas, /existencia|stock/i),
    todasLasVistas: todasLasVistas.map(x => x.vista),
  };

  pool.__vistasResueltas = resuelto;
  return resuelto;
}

async function consultarVentasConFallback(pool, V, sucursal, dias, diasUltima) {
  const vacio = { recordset: [] };
  if (!V.itemsVentaVista) return { rsVentana: vacio, rsUltima: vacio };

  if (V.cabeceraVista) {
    try {
      const [rsVentana, rsUltima] = await Promise.all([
        pool.request()
          .input('sucursal', sql.Int, sucursal)
          .input('dias', sql.Int, dias)
          .query(`WITH VentasF AS (
                    SELECT VentaID
                    FROM ${V.cabeceraVista}
                    WHERE SucursalFisicaID = @sucursal
                      AND ISNULL(Anulado, 0) = 0
                      AND FechaDocumento >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
                  )
                  SELECT vi.ArticuloID,
                         SUM(vi.Cantidad) AS unidades,
                         COUNT(*) AS renglones,
                         COUNT(DISTINCT vi.VentaID) AS pedidos
                  FROM VentasF v
                  JOIN ${V.itemsVentaVista} vi ON vi.VentaID = v.VentaID
                  GROUP BY vi.ArticuloID`),
        pool.request()
          .input('sucursal', sql.Int, sucursal)
          .input('diasUltima', sql.Int, diasUltima)
          .query(`WITH VentasF AS (
                    SELECT VentaID, FechaDocumento
                    FROM ${V.cabeceraVista}
                    WHERE SucursalFisicaID = @sucursal
                      AND ISNULL(Anulado, 0) = 0
                      AND FechaDocumento >= DATEADD(DAY, -@diasUltima, CAST(GETDATE() AS date))
                  )
                  SELECT vi.ArticuloID, MAX(v.FechaDocumento) AS ultimaVenta
                  FROM VentasF v
                  JOIN ${V.itemsVentaVista} vi ON vi.VentaID = v.VentaID
                  GROUP BY vi.ArticuloID`),
      ]);
      return { rsVentana, rsUltima };
    } catch (errCabecera) {
      console.warn('[rotacion] fallback a itemsVentaVista:', errCabecera && errCabecera.message);
    }
  }

  try {
    const [rsVentana, rsUltima] = await Promise.all([
      pool.request()
        .input('sucursal', sql.Int, sucursal)
        .input('dias', sql.Int, dias)
        .query(`SELECT ArticuloID,
                       SUM(Cantidad) AS unidades,
                       COUNT(*) AS renglones,
                       COUNT(DISTINCT VentaID) AS pedidos
                FROM ${V.itemsVentaVista}
                WHERE (@sucursal IS NULL OR SucursalFisicaID = @sucursal)
                  AND ISNULL(Anulado, 0) = 0
                  AND FechaDocumento >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
                GROUP BY ArticuloID`),
      pool.request()
        .input('sucursal', sql.Int, sucursal)
        .input('diasUltima', sql.Int, diasUltima)
        .query(`SELECT ArticuloID,
                       MAX(FechaDocumento) AS ultimaVenta
                FROM ${V.itemsVentaVista}
                WHERE (@sucursal IS NULL OR SucursalFisicaID = @sucursal)
                  AND ISNULL(Anulado, 0) = 0
                  AND FechaDocumento >= DATEADD(DAY, -@diasUltima, CAST(GETDATE() AS date))
                GROUP BY ArticuloID`),
    ]);
    return { rsVentana, rsUltima };
  } catch (eItems) {
    return { rsVentana: vacio, rsUltima: vacio };
  }
}

async function consultarStockConFallback(pool, V, sucursal, estado) {
  if (!V.stockVista) return { recordset: [] };
  try {
    return await pool.request()
      .input('sucursal', sql.Int, sucursal)
      .input('estado', sql.Int, estado)
      .query(`SELECT ArticuloID, SUM(Existencias) AS stock
              FROM ${V.stockVista}
              WHERE (@sucursal IS NULL OR SucursalFisicaID = @sucursal)
                AND (@estado IS NULL OR EstadoStockID = @estado)
                AND Existencias <> 0
              GROUP BY ArticuloID`);
  } catch (e1) {
    try {
      return await pool.request()
        .input('sucursal', sql.Int, sucursal)
        .query(`SELECT ArticuloID, SUM(Existencias) AS stock
                FROM ${V.stockVista}
                WHERE (@sucursal IS NULL OR SucursalFisicaID = @sucursal)
                  AND Existencias <> 0
                GROUP BY ArticuloID`);
    } catch (e2) {
      return { recordset: [] };
    }
  }
}

async function consultarArticulosConFallback(pool, V) {
  if (!V.articulosVista) return { recordset: [] };
  if (V.proveedoresVista) {
    try {
      return await pool.request().query(
        `SELECT a.ArticuloID, a.CodigoArticulo, a.NombreArticulo, a.ProveedorID,
                p.RazonSocialProveedor AS proveedor
         FROM ${V.articulosVista} a
         LEFT JOIN ${V.proveedoresVista} p ON p.ProveedorID = a.ProveedorID
         ORDER BY a.CodigoArticulo`
      );
    } catch (eProv) {
      console.warn('[rotacion] fallback sin proveedores:', eProv && eProv.message);
    }
  }
  try {
    return await pool.request().query(
      `SELECT ArticuloID, CodigoArticulo, NombreArticulo, NULL AS ProveedorID, NULL AS proveedor
       FROM ${V.articulosVista}
       ORDER BY CodigoArticulo`
    );
  } catch (eArt) {
    return { recordset: [] };
  }
}

function enviar(res, code, data) {
  if (res.headersSent) return;
  res.status(code).json(data);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function num(v, def, min, max) {
  const n = parseInt(String(v == null ? '' : v), 10);
  if (isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

async function analizar(req, res) {
  const q = req.query || {};
  const dias = VENTANAS_VALIDAS.includes(num(q.dias, DIAS_DEFAULT, 1, 365)) ? num(q.dias, DIAS_DEFAULT, 1, 365) : DIAS_DEFAULT;
  const inactivoDias = num(q.inactivoDias, INACTIVO_DEFAULT, 1, 365);
  const coberturaMinimaDias = num(q.coberturaMinimaDias, COB_MIN_DEFAULT, 1, 365);
  const coberturaCompraDias = num(q.coberturaCompraDias, COB_COMPRA_DEFAULT, 1, 365);

  const pool = await getPool();
  const V = await resolverVistas(pool);

  const [{ rsVentana, rsUltima }, rsStock, rsArt] = await Promise.all([
    consultarVentasConFallback(pool, V, SUCURSAL, dias, ULTIMA_VENTA_DIAS),
    consultarStockConFallback(pool, V, SUCURSAL, ESTADO_STOCK),
    consultarArticulosConFallback(pool, V),
  ]);

  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  const ventana = new Map();
  for (const r of rsVentana.recordset) ventana.set(r.ArticuloID, r);
  const ultima = new Map();
  for (const r of rsUltima.recordset) ultima.set(r.ArticuloID, r.ultimaVenta);
  const stock = new Map();
  for (const r of rsStock.recordset) stock.set(r.ArticuloID, Number(r.stock) || 0);

  const articulos = [];
  for (const a of rsArt.recordset) {
    const v = ventana.get(a.ArticuloID);
    const stockActual = stock.get(a.ArticuloID) || 0;
    if (!stockActual && !v) continue;

    const unidadesPeriodo = v ? Math.round(Number(v.unidades) || 0) : 0;
    const cantVentasPeriodo = v ? Number(v.renglones) || 0 : 0;
    const cantPedidosPeriodo = v ? Number(v.pedidos) || 0 : 0;
    const promedioDiario = Math.round((unidadesPeriodo / dias) * 100) / 100;

    const ult = ultima.get(a.ArticuloID) || null;
    const ultimaVenta = ult ? new Date(ult).toISOString() : null;
    const diasSinVenta = ult ? Math.max(0, Math.floor((hoy - new Date(ult)) / 86400000)) : null;

    let clasificacion;
    if (diasSinVenta === null || diasSinVenta >= inactivoDias) clasificacion = 'SIN_MOVIMIENTO';
    else if (promedioDiario >= 2 || unidadesPeriodo >= 100) clasificacion = 'ALTA_ROTACION';
    else clasificacion = 'BAJA_ROTACION';

    let stockMinimoSugerido = 0;
    if (clasificacion !== 'SIN_MOVIMIENTO') {
      stockMinimoSugerido = Math.max(cantVentasPeriodo > 0 ? 1 : 0, Math.ceil(promedioDiario * coberturaMinimaDias));
    }

    const coberturaDiasActual = promedioDiario > 0 ? Math.floor(stockActual / promedioDiario) : null;

    let cantidadSugeridaCompra = 0;
    if (clasificacion !== 'SIN_MOVIMIENTO' && promedioDiario > 0) {
      cantidadSugeridaCompra = Math.max(0, Math.ceil(promedioDiario * coberturaCompraDias) - stockActual);
    }

    const enRiesgo = clasificacion === 'ALTA_ROTACION' && (stockActual <= 0 || (coberturaDiasActual !== null && coberturaDiasActual < 3));

    articulos.push({
      articuloId: a.ArticuloID,
      sku: a.CodigoArticulo,
      nombre: a.NombreArticulo,
      proveedorId: a.ProveedorID || null,
      proveedor: a.proveedor || null,
      unidadesPeriodo, cantVentasPeriodo, cantPedidosPeriodo,
      promedioDiario, ultimaVenta, diasSinVenta,
      clasificacion,
      stockActual,
      stockMinimoSugerido,
      coberturaDiasActual,
      cantidadSugeridaCompra,
      enRiesgo,
    });
    if (articulos.length >= MAX_FILAS) break;
  }

  articulos.sort((x, y) => y.unidadesPeriodo - x.unidadesPeriodo || (x.nombre || '').localeCompare(y.nombre || ''));

  return enviar(res, 200, {
    ok: true,
    generadoEn: new Date().toISOString(),
    sucursal: SUCURSAL,
    parametros: { dias, inactivoDias, coberturaMinimaDias, coberturaCompraDias, estadoStock: ESTADO_STOCK, ultimaVentaDias: ULTIMA_VENTA_DIAS },
    total: articulos.length,
    articulos,
  });
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return enviar(res, 405, { ok: false, error: 'Método no permitido (usá GET).' });

  let timer = null;
  try {
    return await Promise.race([
      analizar(req, res),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('__PLAZO__')), PLAZO_INTERNO_MS); }),
    ]);
  } catch (err) {
    getPool.promise = null;
    const esPlazo = err && err.message === '__PLAZO__';
    const motivo = esPlazo
      ? `El análisis excedió ${Math.round(PLAZO_INTERNO_MS / 1000)} s y se cortó para no quedarse colgado. Probá una ventana más corta (?dias=30).`
      : 'Error consultando centum_bi: ' + String((err && (err.precedingErrors && err.precedingErrors[0] && err.precedingErrors[0].message)) || (err && err.message) || err || 'Error desconocido').slice(0, 300);
    console.error('[rotacion] 500:', motivo);
    return enviar(res, 500, { ok: false, error: motivo });
  } finally {
    if (timer) clearTimeout(timer);
  }
};

module.exports.maxDuration = MAX_DURATION_S;
