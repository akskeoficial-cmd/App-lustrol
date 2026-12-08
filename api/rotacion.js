/* ============================================================================
   api/rotacion.js — v71.2 «Análisis y Reposición» (Logística Lustrol)
   Endpoint serverless para Vercel (Node.js): GET /api/rotacion

   Analiza rotación de ventas del depósito (SucursalFisicaID = 6084) desde
   SQL Server (centum_bi) y devuelve, por artículo, las métricas que la
   pestaña «Análisis y Reposición» de index.html consume para las 5 pestañas
   (reubicación, ranking, compra/quiebre, mínimos, vencimientos — los
   vencimientos viven aparte, en Supabase).

   Novedades v71.2 (contra el «Timeout: Request failed to complete in 15000ms»):
   · requestTimeout 45000 y connectionTimeout 15000 (antes se usaba el default
     de 15 s de mssql — exactamente el error que devolvía Producción).
   · maxDuration = 60 s exportado en la función → NO hace falta vercel.json.
   · Guardia interna a 52 s: si nada responde antes, la función devuelve un
     JSON con el motivo en vez de dejar que Vercel la mate a los 60 s sin
     mensaje (así el cartel de la app siempre explica qué pasó).
   · Consultas optimizadas:
       - El filtro de fechas se aplica PRIMERO sobre Ventas_VIEW (CTE) y el
         JOIN a Venta_Items_VIEW va después → ya no se escanea el histórico.
       - ultimaVenta acotada a los últimos 365 días (antes barría TODO el
         histórico — era la consulta que se pasaba de 15 s). La clasificación
         no cambia: inactivoDias ≤ 365, así que «sin venta hace más de 365»
         ya era SIN_MOVIMIENTO igual.
       - Solo columnas necesarias (nunca SELECT *) y las 4 consultas corren
         EN PARALELO (Promise.all) sobre un pool con hasta 4 conexiones.
   · Las 5 vistas se resuelven dinámicamente leyendo centum_bi.sys.views
     (esquema dbo, centum_bi o el que sea) — si falta alguna, el error dice
     exactamente cuál.
   · Si la conexión falla, el pool se reinicia y el próximo intento reconecta.
   · El body de error siempre es { ok:false, error: "<motivo real>" } y el
     front lo muestra en el cartel, para diagnosticar sin abrir logs.

   Variables de entorno requeridas (Vercel → Settings → Environment Variables,
   para Production/Preview/Development):
     DB_HOST, DB_PORT, DB_NAME (=centum_bi), DB_USER, DB_PASSWORD
   Dependencia: `mssql` en package.json (npm i mssql).

   Parámetros por query string (todos opcionales):
     dias                Ventana de análisis de ventas: 30 | 60 | 90 | 180 (default 90)
     inactivoDias        Días sin venta para clasificar SIN_MOVIMIENTO (default 90)
     coberturaMinimaDias Días de venta para el stock mínimo sugerido (default 10)
     coberturaCompraDias Días de venta objetivo para sugerir compra (default 20)

   Respuesta:
   { ok:true, generadoEn, sucursal:6084, parametros:{...}, total:N, articulos:[{
       articuloId, sku, nombre, proveedorId, proveedor,
       unidadesPeriodo, cantVentasPeriodo, cantPedidosPeriodo,
       promedioDiario, ultimaVenta (ISO|null), diasSinVenta (int|null),
       clasificacion: 'ALTA_ROTACION'|'BAJA_ROTACION'|'SIN_MOVIMIENTO',
       stockActual, stockMinimoSugerido, coberturaDiasActual (int|null),
       cantidadSugeridaCompra, enRiesgo (bool)
     }] }
   ============================================================================ */
const sql = require('mssql');

const SUCURSAL = 6084;          // depósito Lustrol (regla fija del negocio)
const ESTADO_STOCK = 1;         // EstadoStockID = 1 (stock disponible)
const DB_VISTAS = 'centum_bi';  // base donde viven las vistas del BI
const NOMBRES_VISTAS = [
  'Venta_Items_VIEW',
  'Ventas_VIEW',
  'Articulos_VIEW',
  'Proveedores_VIEW',
  'ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW',
];
const VENTANAS_VALIDAS = [30, 60, 90, 180];
const DIAS_DEFAULT = 90;
const INACTIVO_DEFAULT = 90;
const COB_MIN_DEFAULT = 10;
const COB_COMPRA_DEFAULT = 20;
const MAX_FILAS = 5000;              // cota de seguridad para el payload
const ULTIMA_VENTA_DIAS = 365;       // ventana máxima para buscar la última venta
const MAX_DURATION_S = 60;           // techo para Vercel (máx. del plan Hobby)
const PLAZO_INTERNO_MS = 52000;      // respondemos con error ANTES de que Vercel corte a los 60 s

/* Pool de conexiones reutilizable entre invocaciones (patrón estándar Vercel + mssql).
   Si una conexión falla, se limpia la promesa cacheada para que el próximo
   intento reconecte en lugar de devolver el mismo error para siempre. */
function getPool() {
  if (getPool.promise) return getPool.promise;
  const cfg = {
    server: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '1433', 10),
    database: process.env.DB_NAME || DB_VISTAS,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    options: { encrypt: true, trustServerCertificate: true },
    requestTimeout: 45000,      // antes 15000 (default de mssql) → ahí moría el análisis
    connectionTimeout: 15000,
    pool: { max: 4, min: 0, idleTimeoutMillis: 30000 },
  };
  if (!cfg.server || !cfg.database || !cfg.user || !cfg.password) {
    return Promise.reject(new Error('Faltan variables de entorno DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD en Vercel (Settings → Environment Variables).'));
  }
  const p = new sql.ConnectionPool(cfg).connect();
  p.catch(() => { getPool.promise = null; });   // el próximo intento reconecta
  getPool.promise = p;
  return p;
}

/* Resuelve el esquema real de cada vista leyendo centum_bi.sys.views.
   Devuelve { nombreVista: '[centum_bi].[esquema].[vista]' } y se recuerda por pool. */
async function resolverVistas(pool) {
  if (pool.__vistasResueltas) return pool.__vistasResueltas;
  const corchetes = t => '[' + String(t).replace(/]/g, ']]') + ']';
  let mapa = null;
  try {
    const r = await pool.request().query(
      `SELECT v.name AS vista, s.name AS esquema
       FROM ${corchetes(DB_VISTAS)}.sys.views v
       JOIN ${corchetes(DB_VISTAS)}.sys.schemas s ON s.schema_id = v.schema_id
       WHERE v.name IN (${NOMBRES_VISTAS.map(n => `'${n}'`).join(',')})`);
    mapa = new Map(r.recordset.map(f => [f.vista, f.esquema]));
  } catch (eSys) {
    /* sin permiso para leer metadatos: asumimos el esquema dbo clásico */
    mapa = new Map(NOMBRES_VISTAS.map(n => [n, 'dbo']));
  }
  const faltan = NOMBRES_VISTAS.filter(n => !mapa.has(n));
  if (faltan.length) {
    throw new Error(`No se encontraron estas vistas en ${DB_VISTAS}: ${faltan.join(', ')}. Verificá nombres y esquema (se buscó en ${DB_VISTAS}.sys.views).`);
  }
  const resuelto = {};
  for (const n of NOMBRES_VISTAS) resuelto[n] = `${corchetes(DB_VISTAS)}.${corchetes(mapa.get(n))}.${corchetes(n)}`;
  pool.__vistasResueltas = resuelto;
  return resuelto;
}

/* Respuesta segura: si el plazo interno ya respondió, no volver a escribir */
function enviar(res, code, data) {
  if (res.headersSent) return;
  res.status(code).json(data);
}

/* CORS abierto (la app web llama desde el navegador) + manejo de preflight */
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
  const V = await resolverVistas(pool);   // V.Venta_Items_VIEW, V.Ventas_VIEW, ...

  /* Las 4 consultas son independientes: corren en paralelo sobre el pool.
     En las dos de ventas, el CTE filtra PRIMERO Ventas_VIEW (sucursal + no
     anulado + ventana de fechas) y recién después se une a Venta_Items_VIEW,
     para no escanear el histórico completo. Solo columnas necesarias. */
  const [rsVentana, rsUltima, rsStock, rsArt] = await Promise.all([
    pool.request()
      .input('sucursal', sql.Int, SUCURSAL)
      .input('dias', sql.Int, dias)
      .query(`WITH VentasF AS (
                SELECT VentaID
                FROM ${V.Ventas_VIEW}
                WHERE SucursalFisicaID = @sucursal
                  AND ISNULL(Anulado, 0) = 0
                  AND FechaDocumento >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
              )
              SELECT vi.ArticuloID,
                     SUM(vi.Cantidad) AS unidades,
                     COUNT(*) AS renglones,
                     COUNT(DISTINCT vi.VentaID) AS pedidos
              FROM VentasF v
              JOIN ${V.Venta_Items_VIEW} vi ON vi.VentaID = v.VentaID
              GROUP BY vi.ArticuloID`),
    /* última venta acotada a los últimos 365 días (antes barría todo el histórico) */
    pool.request()
      .input('sucursal', sql.Int, SUCURSAL)
      .input('diasUltima', sql.Int, ULTIMA_VENTA_DIAS)
      .query(`WITH VentasF AS (
                SELECT VentaID, FechaDocumento
                FROM ${V.Ventas_VIEW}
                WHERE SucursalFisicaID = @sucursal
                  AND ISNULL(Anulado, 0) = 0
                  AND FechaDocumento >= DATEADD(DAY, -@diasUltima, CAST(GETDATE() AS date))
              )
              SELECT vi.ArticuloID, MAX(v.FechaDocumento) AS ultimaVenta
              FROM VentasF v
              JOIN ${V.Venta_Items_VIEW} vi ON vi.VentaID = v.VentaID
              GROUP BY vi.ArticuloID`),
    pool.request()
      .input('sucursal', sql.Int, SUCURSAL)
      .input('estado', sql.Int, ESTADO_STOCK)
      .query(`SELECT ArticuloID, SUM(Existencias) AS stock
              FROM ${V.ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW}
              WHERE SucursalFisicaID = @sucursal
                AND EstadoStockID = @estado
                AND Existencias <> 0
              GROUP BY ArticuloID`),
    pool.request()
      .query(`SELECT a.ArticuloID, a.CodigoArticulo, a.NombreArticulo, a.ProveedorID,
                     p.RazonSocialProveedor AS proveedor
              FROM ${V.Articulos_VIEW} a
              LEFT JOIN ${V.Proveedores_VIEW} p ON p.ProveedorID = a.ProveedorID
              ORDER BY a.CodigoArticulo`),
  ]);

  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  const ventana = new Map();   // ArticuloID -> venta de la ventana
  for (const r of rsVentana.recordset) ventana.set(r.ArticuloID, r);
  const ultima = new Map();    // ArticuloID -> última venta histórica (hasta 365 días)
  for (const r of rsUltima.recordset) ultima.set(r.ArticuloID, r.ultimaVenta);
  const stock = new Map();     // ArticuloID -> stock disponible
  for (const r of rsStock.recordset) stock.set(r.ArticuloID, Number(r.stock) || 0);

  const articulos = [];
  for (const a of rsArt.recordset) {
    const v = ventana.get(a.ArticuloID);
    const stockActual = stock.get(a.ArticuloID) || 0;
    /* base del análisis: artículos con stock disponible o con ventas en el período */
    if (!stockActual && !v) continue;

    const unidadesPeriodo = v ? Math.round(Number(v.unidades) || 0) : 0;
    const cantVentasPeriodo = v ? Number(v.renglones) || 0 : 0;
    const cantPedidosPeriodo = v ? Number(v.pedidos) || 0 : 0;
    const promedioDiario = Math.round((unidadesPeriodo / dias) * 100) / 100;

    const ult = ultima.get(a.ArticuloID) || null;
    const ultimaVenta = ult ? new Date(ult).toISOString() : null;
    /* sin fila en los últimos 365 días → sin movimiento (inactivoDias ≤ 365 siempre) */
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

  /* ranking: primero lo que más sale */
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

  /* Plazo interno: si en 52 s nada respondió, contestamos con el motivo
     (a los 60 s Vercel cortaría sin mensaje útil para el usuario). */
  let timer = null;
  try {
    return await Promise.race([
      analizar(req, res),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('__PLAZO__')), PLAZO_INTERNO_MS); }),
    ]);
  } catch (err) {
    /* si la conexión quedó rota o el pool cayó, el próximo intento reconecta */
    getPool.promise = null;
    const esPlazo = err && err.message === '__PLAZO__';
    const motivo = esPlazo
      ? `El análisis excedió ${Math.round(PLAZO_INTERNO_MS / 1000)} s y se cortó para no quedarse colgado. Probá una ventana más corta (?dias=30). Si sigue lento, conviene índices sobre Ventas (FechaDocumento, SucursalFisicaID) y Venta_Items (VentaID).`
      : 'Error consultando centum_bi: ' + String((err && (err.precedingErrors && err.precedingErrors[0] && err.precedingErrors[0].message)) || (err && err.message) || err || 'Error desconocido').slice(0, 300);
    console.error('[rotacion] 500:', motivo);
    return enviar(res, 500, { ok: false, error: motivo });
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/* Techo de ejecución para Vercel (Node.js runtime acepta el export estático;
   con esto NO hace falta configurar maxDuration en vercel.json). */
module.exports.maxDuration = MAX_DURATION_S;
