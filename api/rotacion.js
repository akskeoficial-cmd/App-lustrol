/* ============================================================================
   api/rotacion.js — v71.12 «Análisis y Reposición» (Logística Lustrol)
   Endpoint serverless para Vercel (Node.js): GET /api/rotacion
   ============================================================================ */
const sql = require('mssql');

const SUCURSAL = 6084;
const ESTADO_STOCK = 1;
const DB_VISTAS = 'centum_bi';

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
    return Promise.reject(new Error('Faltan variables de entorno DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD en Vercel.'));
  }
  const p = new sql.ConnectionPool(cfg).connect();
  p.catch(() => { getPool.promise = null; });
  getPool.promise = p;
  return p;
}

const corchetes = t => '[' + String(t).replace(/]/g, ']]') + ']';

function fqVista(esquema, vista) {
  const esc = esquema || 'dbo';
  if (esc.toLowerCase() === DB_VISTAS.toLowerCase()) {
    return `${corchetes(esc)}.${corchetes(vista)}`;
  }
  return `${corchetes(DB_VISTAS)}.${corchetes(esc)}.${corchetes(vista)}`;
}

async function inspeccionarCatalogo(pool) {
  if (pool.__catalogoBI) return pool.__catalogoBI;

  let vistas = [];
  let errorCatalogo = null;
  try {
    const rVistas = await pool.request().query(
      `SELECT v.object_id, v.name AS vista, s.name AS esquema
       FROM sys.views v
       JOIN sys.schemas s ON s.schema_id = v.schema_id
       ORDER BY v.name`
    );
    let colsPorObj = new Map();
    try {
      const rCols = await pool.request().query(
        `SELECT c.object_id, c.name AS columna
         FROM sys.columns c
         JOIN sys.views v ON v.object_id = c.object_id`
      );
      for (const row of rCols.recordset) {
        if (!colsPorObj.has(row.object_id)) colsPorObj.set(row.object_id, []);
        colsPorObj.get(row.object_id).push(row.columna);
      }
    } catch (_) {
      colsPorObj = new Map();
    }

    vistas = rVistas.recordset.map(v => ({
      vista: v.vista,
      esquema: v.esquema,
      fqn: fqVista(v.esquema, v.vista),
      columnas: colsPorObj.get(v.object_id) || [],
    }));
  } catch (e) {
    errorCatalogo = e && e.message ? e.message : String(e);
    vistas = [];
  }

  const pick = (preferidas, regex) => {
    for (const p of preferidas) {
      const hit = vistas.find(x => x.vista.toLowerCase() === p.toLowerCase());
      if (hit) return hit;
    }
    if (regex) {
      const hitRegex = vistas.find(x => regex.test(x.vista));
      if (hitRegex) return hitRegex;
    }
    return null;
  };

  const resuelto = {
    articulos: pick(['Articulos_VIEW', 'Articulo_VIEW', 'Productos_VIEW'], /articul|producto/i),
    proveedores: pick(['Proveedores_VIEW', 'Proveedor_VIEW'], /provee/i),
    clientes: pick(['Clientes_VIEW', 'Cliente_VIEW'], /^(?=.*client)(?!.*(atributo|categoria|clase|credito|departamento|pais|provincia|transporte|cuenta)).*$/i),
    itemsVenta: pick(['Venta_Items_VIEW', 'Ventas_Items_VIEW', 'VentasItems_VIEW'], /(venta|comprobant|factur).*(item|detalle|renglon)|(item|detalle|renglon).*(venta|comprobant|factur)/i),
    cabeceraVenta: pick(['Ventas_VIEW', 'VentasCabecera_VIEW', 'Comprobantes_VIEW'], /^(?=.*(venta|comprobant|factur))^(?!.*(item|detalle|renglon|articulo|cliente|vendedor)).*$/i),
    stock: pick(['ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW', 'ArticulosExistenciasSucursales_VIEW', 'ArticulosExistencias_VIEW', 'Existencias_VIEW'], /existencia|stock/i),
    catalogoCount: vistas.length,
    errorCatalogo,
  };

  pool.__catalogoBI = resuelto;
  return resuelto;
}

function pickCol(cols, candidatos) {
  if (!cols || !cols.length) return candidatos[0];
  const lower = new Map(cols.map(c => [c.toLowerCase(), c]));
  for (const cand of candidatos) {
    if (lower.has(cand.toLowerCase())) return lower.get(cand.toLowerCase());
  }
  return candidatos[0];
}

function findColExactOrRegex(cols, exactList, regex) {
  if (!cols || !cols.length) return null;
  const lower = new Map(cols.map(c => [c.toLowerCase(), c]));
  for (const cand of exactList) {
    if (lower.has(cand.toLowerCase())) return lower.get(cand.toLowerCase());
  }
  if (regex) return cols.find(c => regex.test(c)) || null;
  return null;
}

async function obtenerArticulos(pool, cat, diag) {
  if (!cat.articulos) {
    diag.articulos = 'No se encontró vista de artículos';
    return [];
  }
  const cols = cat.articulos.columnas;
  const colId = pickCol(cols, ['ArticuloID', 'IDArticulo', 'Id']);
  const colSku = pickCol(cols, ['CodigoArticulo', 'Codigo', 'SKU', 'CodArticulo']);
  const colNom = pickCol(cols, ['NombreArticulo', 'Nombre', 'Descripcion', 'Articulo']);
  const colProvId = findColExactOrRegex(cols, ['ProveedorID', 'IDProveedor'], /proveedorid|idproveedor/i);

  let joinProv = '';
  let selProv = 'NULL AS proveedor';
  if (cat.proveedores && colProvId) {
    const pCols = cat.proveedores.columnas;
    const pId = pickCol(pCols, ['ProveedorID', 'IDProveedor', 'Id']);
    const pNom = pickCol(pCols, ['RazonSocialProveedor', 'RazonSocial', 'Nombre', 'Proveedor']);
    joinProv = `LEFT JOIN ${cat.proveedores.fqn} p ON p.${corchetes(pId)} = a.${corchetes(colProvId)}`;
    selProv = `p.${corchetes(pNom)} AS proveedor`;
  }

  const sqlTxt = `SELECT a.${corchetes(colId)} AS ArticuloID,
                         a.${corchetes(colSku)} AS CodigoArticulo,
                         a.${corchetes(colNom)} AS NombreArticulo,
                         ${colProvId ? `a.${corchetes(colProvId)}` : 'NULL'} AS ProveedorID,
                         ${selProv}
                  FROM ${cat.articulos.fqn} a
                  ${joinProv}`;

  try {
    const r = await pool.request().query(sqlTxt);
    diag.articulos = { vista: cat.articulos.vista, filas: r.recordset.length };
    return r.recordset;
  } catch (e) {
    diag.articulos = { vista: cat.articulos.vista, error: e.message };
    return [];
  }
}

async function obtenerStock(pool, cat, sucursal, estado, diag) {
  if (!cat.stock) {
    diag.stock = 'No se encontró vista de stock';
    return new Map();
  }
  const cols = cat.stock.columnas;
  const colArt = pickCol(cols, ['ArticuloID', 'IDArticulo']);
  const colCant = pickCol(cols, ['Existencias', 'Stock', 'Cantidad', 'Saldo', 'Existencia']);
  const colSuc = findColExactOrRegex(cols, ['SucursalFisicaID', 'SucursalID', 'IDSucursal'], /^(?!.*seccion).*sucursal/i);
  const colEst = findColExactOrRegex(cols, ['EstadoStockID', 'IDEstadoStock'], /estado/i);

  const runQuery = async (usarSuc, usarEst) => {
    const wheres = [`${corchetes(colCant)} <> 0`];
    const req = pool.request();
    if (usarSuc && colSuc) {
      wheres.push(`${corchetes(colSuc)} = @sucursal`);
      req.input('sucursal', sql.Int, sucursal);
    }
    if (usarEst && colEst) {
      wheres.push(`${corchetes(colEst)} = @estado`);
      req.input('estado', sql.Int, estado);
    }
    const sqlTxt = `SELECT ${corchetes(colArt)} AS ArticuloID, SUM(CAST(${corchetes(colCant)} AS float)) AS stock
                    FROM ${cat.stock.fqn}
                    WHERE ${wheres.join(' AND ')}
                    GROUP BY ${corchetes(colArt)}`;
    return req.query(sqlTxt);
  };

  try {
    let r = await runQuery(true, true);
    let modo = 'sucursal_y_estado';
    if (!r.recordset.length && colEst) {
      r = await runQuery(true, false);
      modo = 'solo_sucursal';
    }
    if (!r.recordset.length) {
      r = await runQuery(false, false);
      modo = 'sin_filtro_sucursal';
    }
    diag.stock = {
      vista: cat.stock.vista,
      modo,
      colSuc: colSuc || null,
      colEst: colEst || null,
      filas: r.recordset.length,
    };
    const m = new Map();
    for (const row of r.recordset) m.set(row.ArticuloID, Number(row.stock) || 0);
    return m;
  } catch (e) {
    diag.stock = { vista: cat.stock.vista, error: e.message };
    return new Map();
  }
}

async function obtenerVentas(pool, cat, sucursal, dias, diasUltima, diag) {
  const ventanaMap = new Map();
  const ultimaMap = new Map();
  const clientePicoMap = new Map();

  if (!cat.itemsVenta) {
    diag.ventas = 'No se encontró vista de ítems de venta';
    return { ventanaMap, ultimaMap, clientePicoMap };
  }

  const iCols = cat.itemsVenta.columnas;
  const iArt = pickCol(iCols, ['ArticuloID', 'IDArticulo']);
  const iCant = pickCol(iCols, ['Cantidad', 'Unidades', 'Cant']);
  const iVenta = pickCol(iCols, ['VentaID', 'ComprobanteID', 'FacturaID', 'IDVenta']);
  const iFecha = findColExactOrRegex(iCols, ['FechaDocumento', 'Fecha', 'FechaComprobante'], /fecha/i);

  if (cat.cabeceraVenta) {
    const cCols = cat.cabeceraVenta.columnas;
    const cVenta = pickCol(cCols, ['VentaID', 'ComprobanteID', 'FacturaID', 'IDVenta']);
    const cFecha = pickCol(cCols, ['FechaDocumento', 'Fecha', 'FechaComprobante']);
    const cSuc = findColExactOrRegex(cCols, ['SucursalFisicaID', 'SucursalID', 'IDSucursal'], /^(?!.*seccion).*sucursal/i);
    const cAnul = findColExactOrRegex(cCols, ['Anulado', 'EstaAnulado'], /anulado/i);
    const cCli = findColExactOrRegex(cCols, ['ClienteID', 'IDCliente'], /clienteid|idcliente/i);

    const clCols = cat.clientes ? cat.clientes.columnas : [];
    const clId = cat.clientes ? pickCol(clCols, ['ClienteID', 'IDCliente', 'Id']) : null;
    const clNom = cat.clientes ? pickCol(clCols, ['RazonSocialCliente', 'RazonSocial', 'NombreCliente', 'Nombre']) : null;
    const clCod = cat.clientes ? findColExactOrRegex(clCols, ['CodigoCliente', 'Codigo'], /codigo/i) : null;
    const puedeCruzarCliente = Boolean(cat.clientes && cCli && clId && (clNom || clCod));

    const runJoin = async (usarSuc, diasVentana) => {
      const wheresBase = [];
      const reqV = pool.request().input('dias', sql.Int, diasVentana);
      const reqU = pool.request().input('diasUltima', sql.Int, diasUltima);
      if (usarSuc && cSuc) {
        wheresBase.push(`c.${corchetes(cSuc)} = @sucursal`);
        reqV.input('sucursal', sql.Int, sucursal);
        reqU.input('sucursal', sql.Int, sucursal);
      }
      if (cAnul) wheresBase.push(`ISNULL(c.${corchetes(cAnul)}, 0) = 0`);

      const wVentana = [...wheresBase, `c.${corchetes(cFecha)} >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))`];
      const wUltima = [...wheresBase, `c.${corchetes(cFecha)} >= DATEADD(DAY, -@diasUltima, CAST(GETDATE() AS date))`];

      const exprNombreCliente = clNom && clCod
        ? `COALESCE(NULLIF(LTRIM(RTRIM(CAST(cl.${corchetes(clNom)} AS varchar(255)))), ''), CAST(cl.${corchetes(clCod)} AS varchar(100)), CAST(vf.ClienteID AS varchar(50)))`
        : clNom
          ? `COALESCE(NULLIF(LTRIM(RTRIM(CAST(cl.${corchetes(clNom)} AS varchar(255)))), ''), CAST(vf.ClienteID AS varchar(50)))`
          : `COALESCE(NULLIF(LTRIM(RTRIM(CAST(cl.${corchetes(clCod)} AS varchar(100)))), ''), CAST(vf.ClienteID AS varchar(50)))`;

      const queryClientesPico = puedeCruzarCliente
        ? reqV.query(`WITH VentasF AS (
                        SELECT c.${corchetes(cVenta)} AS VentaID,
                               c.${corchetes(cCli)} AS ClienteID,
                               CAST(c.${corchetes(cFecha)} AS date) AS DiaVenta
                        FROM ${cat.cabeceraVenta.fqn} c
                        WHERE ${wVentana.join(' AND ')}
                          AND c.${corchetes(cCli)} IS NOT NULL
                      ),
                      ClienteDia AS (
                        SELECT i.${corchetes(iArt)} AS ArticuloID,
                               vf.DiaVenta,
                               vf.ClienteID,
                               ${exprNombreCliente} AS clienteNombre,
                               SUM(CAST(i.${corchetes(iCant)} AS float)) AS unidadesClienteDia
                        FROM VentasF vf
                        JOIN ${cat.itemsVenta.fqn} i ON i.${corchetes(iVenta)} = vf.VentaID
                        LEFT JOIN ${cat.clientes.fqn} cl ON cl.${corchetes(clId)} = vf.ClienteID
                        GROUP BY i.${corchetes(iArt)}, vf.DiaVenta, vf.ClienteID,
                                 ${[clNom ? `cl.${corchetes(clNom)}` : null, clCod ? `cl.${corchetes(clCod)}` : null].filter(Boolean).join(', ')}
                      ),
                      Ranking AS (
                        SELECT ArticuloID,
                               ClienteID,
                               clienteNombre,
                               DiaVenta,
                               unidadesClienteDia,
                               ROW_NUMBER() OVER (
                                 PARTITION BY ArticuloID
                                 ORDER BY unidadesClienteDia DESC, DiaVenta DESC, ClienteID ASC
                               ) AS rn
                        FROM ClienteDia
                        WHERE unidadesClienteDia > 0
                      )
                      SELECT ArticuloID, ClienteID, clienteNombre, DiaVenta, unidadesClienteDia
                      FROM Ranking
                      WHERE rn = 1`)
        : Promise.resolve({ recordset: [] });

      const [rV, rU, rCli] = await Promise.all([
        reqV.query(`WITH VentasF AS (
                        SELECT c.${corchetes(cVenta)} AS VentaID,
                               CAST(c.${corchetes(cFecha)} AS date) AS DiaVenta
                        FROM ${cat.cabeceraVenta.fqn} c
                        WHERE ${wVentana.join(' AND ')}
                      ),
                      Diario AS (
                        SELECT i.${corchetes(iArt)} AS ArticuloID,
                               v.DiaVenta,
                               SUM(CAST(i.${corchetes(iCant)} AS float)) AS unidadesDia,
                               COUNT(*) AS renglonesDia,
                               COUNT(DISTINCT i.${corchetes(iVenta)}) AS pedidosDia
                        FROM VentasF v
                        JOIN ${cat.itemsVenta.fqn} i ON i.${corchetes(iVenta)} = v.VentaID
                        GROUP BY i.${corchetes(iArt)}, v.DiaVenta
                      )
                      SELECT ArticuloID,
                             SUM(unidadesDia) AS unidades,
                             SUM(renglonesDia) AS renglones,
                             SUM(pedidosDia) AS pedidos,
                             MAX(CASE WHEN unidadesDia > 0 THEN unidadesDia ELSE 0 END) AS picoDia,
                             SUM(CASE WHEN unidadesDia > 0 THEN 1 ELSE 0 END) AS diasVenta
                      FROM Diario
                      GROUP BY ArticuloID`),
        reqU.query(`WITH VentasF AS (
                        SELECT c.${corchetes(cVenta)} AS VentaID, c.${corchetes(cFecha)} AS FechaDoc
                        FROM ${cat.cabeceraVenta.fqn} c
                        WHERE ${wUltima.join(' AND ')}
                      )
                      SELECT i.${corchetes(iArt)} AS ArticuloID,
                             MAX(v.FechaDoc) AS ultimaVenta
                      FROM VentasF v
                      JOIN ${cat.itemsVenta.fqn} i ON i.${corchetes(iVenta)} = v.VentaID
                      GROUP BY i.${corchetes(iArt)}`),
        queryClientesPico,
      ]);
      return { rV, rU, rCli };
    };

    try {
      let { rV, rU, rCli } = await runJoin(true, dias);
      let modo = 'join_cabecera_sucursal';
      if (!rV.recordset.length && cSuc) {
        const alt = await runJoin(false, dias);
        if (alt.rV.recordset.length || alt.rU.recordset.length) {
          rV = alt.rV;
          rU = alt.rU;
          rCli = alt.rCli;
          modo = 'join_cabecera_todas_sucursales';
        }
      }
      diag.ventas = {
        modo,
        cabecera: cat.cabeceraVenta.vista,
        items: cat.itemsVenta.vista,
        clientes: puedeCruzarCliente ? cat.clientes.vista : null,
        colSuc: cSuc || null,
        colFecha: cFecha,
        colAnul: cAnul || null,
        colCli: cCli || null,
        filasVentana: rV.recordset.length,
        filasUltima: rU.recordset.length,
        filasClientePico: rCli.recordset.length,
      };
      for (const row of rV.recordset) ventanaMap.set(row.ArticuloID, row);
      for (const row of rU.recordset) ultimaMap.set(row.ArticuloID, row.ultimaVenta);
      for (const row of rCli.recordset) clientePicoMap.set(row.ArticuloID, row);
      return { ventanaMap, ultimaMap, clientePicoMap };
    } catch (e) {
      diag.ventas = { modo: 'join_cabecera', cabecera: cat.cabeceraVenta.vista, error: e.message };
    }
  }

  if (iFecha) {
    try {
      const rV = await pool.request()
        .input('dias', sql.Int, dias)
        .query(`WITH Diario AS (
                  SELECT ${corchetes(iArt)} AS ArticuloID,
                         CAST(${corchetes(iFecha)} AS date) AS DiaVenta,
                         SUM(CAST(${corchetes(iCant)} AS float)) AS unidadesDia,
                         COUNT(*) AS renglonesDia,
                         COUNT(DISTINCT ${corchetes(iVenta)}) AS pedidosDia
                  FROM ${cat.itemsVenta.fqn}
                  WHERE ${corchetes(iFecha)} >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
                  GROUP BY ${corchetes(iArt)}, CAST(${corchetes(iFecha)} AS date)
                )
                SELECT ArticuloID,
                       SUM(unidadesDia) AS unidades,
                       SUM(renglonesDia) AS renglones,
                       SUM(pedidosDia) AS pedidos,
                       MAX(CASE WHEN unidadesDia > 0 THEN unidadesDia ELSE 0 END) AS picoDia,
                       SUM(CASE WHEN unidadesDia > 0 THEN 1 ELSE 0 END) AS diasVenta
                FROM Diario
                GROUP BY ArticuloID`);
      diag.ventas = { modo: 'itemsVenta_directo', vista: cat.itemsVenta.vista, filasVentana: rV.recordset.length };
      for (const row of rV.recordset) ventanaMap.set(row.ArticuloID, row);
      return { ventanaMap, ultimaMap, clientePicoMap };
    } catch (e) {
      diag.ventas = { modo: 'itemsVenta_directo', error: e.message };
    }
  }

  diag.ventas = diag.ventas || 'No se pudo armar consulta de ventas';
  return { ventanaMap, ultimaMap, clientePicoMap };
}

function calcularPerfilDemanda(unidadesPeriodo, promedioDiario, picoDia, diasVenta, diasVentana) {
  if (!unidadesPeriodo || unidadesPeriodo <= 0 || !diasVenta || diasVenta <= 0) {
    return 'Sin ventas';
  }
  const freqRatio = diasVenta / Math.max(1, diasVentana);
  const spikeRatio = promedioDiario > 0 ? (picoDia / promedioDiario) : 0;

  if (spikeRatio >= 8 || (picoDia >= unidadesPeriodo * 0.45 && diasVenta <= 5)) {
    return 'Picos fuertes';
  }
  if (freqRatio < 0.22 || spikeRatio >= 4) {
    return 'Por lotes';
  }
  return 'Estable';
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
  const cat = await inspeccionarCatalogo(pool);
  const diag = {
    catalogoCount: cat.catalogoCount,
    errorCatalogo: cat.errorCatalogo,
    vistasDetectadas: {
      articulos: cat.articulos ? cat.articulos.vista : null,
      proveedores: cat.proveedores ? cat.proveedores.vista : null,
      clientes: cat.clientes ? cat.clientes.vista : null,
      itemsVenta: cat.itemsVenta ? cat.itemsVenta.vista : null,
      cabeceraVenta: cat.cabeceraVenta ? cat.cabeceraVenta.vista : null,
      stock: cat.stock ? cat.stock.vista : null,
    },
  };

  const [rsArt, stockMap, { ventanaMap, ultimaMap, clientePicoMap }] = await Promise.all([
    obtenerArticulos(pool, cat, diag),
    obtenerStock(pool, cat, SUCURSAL, ESTADO_STOCK, diag),
    obtenerVentas(pool, cat, SUCURSAL, dias, ULTIMA_VENTA_DIAS, diag),
  ]);

  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);

  const articulos = [];
  for (const a of rsArt) {
    const v = ventanaMap.get(a.ArticuloID);
    const stockActual = stockMap.get(a.ArticuloID) || 0;
    if (!stockActual && !v) continue;

    const unidadesPeriodo = v ? Math.round(Number(v.unidades) || 0) : 0;
    const cantVentasPeriodo = v ? Number(v.renglones) || 0 : 0;
    const cantPedidosPeriodo = v ? Number(v.pedidos) || 0 : 0;
    const picoDia = v ? Math.round(Number(v.picoDia) || 0) : 0;
    const diasVenta = v ? Number(v.diasVenta) || 0 : 0;
    const promedioDiario = Math.round((unidadesPeriodo / dias) * 100) / 100;
    const perfilDemanda = calcularPerfilDemanda(unidadesPeriodo, promedioDiario, picoDia, diasVenta, dias);

    const cp = clientePicoMap.get(a.ArticuloID) || null;
    const clientePicoId = cp ? cp.ClienteID : null;
    const clientePico = cp ? (cp.clienteNombre || null) : null;
    const clientePicoUnidades = cp ? Math.round(Number(cp.unidadesClienteDia) || 0) : 0;
    const clientePicoFecha = cp && cp.DiaVenta ? new Date(cp.DiaVenta).toISOString().slice(0, 10) : null;

    const ult = ultimaMap.get(a.ArticuloID) || null;
    const ultimaVenta = ult ? new Date(ult).toISOString() : null;
    const diasSinVenta = ult ? Math.max(0, Math.floor((hoy - new Date(ult)) / 86400000)) : null;

    let clasificacion;
    if (diasSinVenta === null || diasSinVenta >= inactivoDias) clasificacion = 'SIN_MOVIMIENTO';
    else if (promedioDiario >= 2 || unidadesPeriodo >= 100) clasificacion = 'ALTA_ROTACION';
    else clasificacion = 'BAJA_ROTACION';

    let stockMinimoSugerido = 0;
    if (clasificacion !== 'SIN_MOVIMIENTO') {
      const baseMin = Math.ceil(promedioDiario * coberturaMinimaDias);
      const minConPico = perfilDemanda === 'Picos fuertes' ? Math.max(baseMin, picoDia) : baseMin;
      stockMinimoSugerido = Math.max(cantVentasPeriodo > 0 ? 1 : 0, minConPico);
    }

    const coberturaDiasActual = promedioDiario > 0 ? Math.floor(stockActual / promedioDiario) : null;
    const stockMenorPico = picoDia > 0 && stockActual < picoDia;

    let cantidadSugeridaCompra = 0;
    if (clasificacion !== 'SIN_MOVIMIENTO' && promedioDiario > 0) {
      const objetivoBase = Math.ceil(promedioDiario * coberturaCompraDias);
      const objetivoConPico = perfilDemanda === 'Picos fuertes'
        ? Math.max(objetivoBase, picoDia + Math.ceil(promedioDiario * 15))
        : objetivoBase;
      cantidadSugeridaCompra = Math.max(0, objetivoConPico - stockActual);
    }

    const enRiesgo = (clasificacion === 'ALTA_ROTACION' && (stockActual <= 0 || (coberturaDiasActual !== null && coberturaDiasActual < 3))) || stockMenorPico;

    articulos.push({
      articuloId: a.ArticuloID,
      sku: a.CodigoArticulo,
      nombre: a.NombreArticulo,
      proveedorId: a.ProveedorID || null,
      proveedor: a.proveedor || null,
      clientePicoId,
      cliente_pico_id: clientePicoId,
      clientePico,
      cliente_pico: clientePico,
      clientePicoUnidades,
      cliente_pico_unidades: clientePicoUnidades,
      clientePicoFecha,
      cliente_pico_fecha: clientePicoFecha,
      unidadesPeriodo, cantVentasPeriodo, cantPedidosPeriodo,
      promedioDiario, ultimaVenta, diasSinVenta,
      picoDia,
      pico_dia: picoDia,
      diasVenta,
      dias_venta: diasVenta,
      diasVentana: dias,
      perfilDemanda,
      perfil_demanda: perfilDemanda,
      stockMenorPico,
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
    debug: diag,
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
      ? `El análisis excedió ${Math.round(PLAZO_INTERNO_MS / 1000)} s y se cortó.`
      : 'Error consultando centum_bi: ' + String((err && (err.precedingErrors && err.precedingErrors[0] && err.precedingErrors[0].message)) || (err && err.message) || err || 'Error desconocido').slice(0, 300);
    return enviar(res, 500, { ok: false, error: motivo });
  } finally {
    if (timer) clearTimeout(timer);
  }
};

module.exports.maxDuration = MAX_DURATION_S;
