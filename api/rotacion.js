const sql = require('mssql');

const DB_VISTAS = 'centum_bi';
const SUCURSAL = 6084;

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
  const p = new sql.ConnectionPool(cfg).connect();
  p.catch(() => { getPool.promise = null; });
  getPool.promise = p;
  return p;
}

const corchetes = t => '[' + String(t).replace(/]/g, ']]') + ']';

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');

  try {
    const q = req.query || {};
    const dias = Math.min(365, Math.max(1, parseInt(q.dias || '90', 10) || 90));
    const sku = String(q.sku || '').trim();

    const pool = await getPool();

    const filtroSku = sku
      ? `AND a.CodigoArticulo = @sku`
      : '';

    const reqSql = pool.request().input('dias', sql.Int, dias).input('sucursal', sql.Int, SUCURSAL);
    if (sku) reqSql.input('sku', sql.VarChar, sku);

    const r = await reqSql.query(`
      WITH VentasFiltradas AS (
        SELECT v.VentaID,
               v.ClienteID,
               CAST(v.FechaDocumento AS date) AS DiaVenta
        FROM [centum_bi].[dbo].[Ventas_VIEW] v
        WHERE v.FechaDocumento >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
          AND ISNULL(v.Anulado, 0) = 0
          AND v.SucursalFisicaID = @sucursal
      ),
      PorClienteDia AS (
        SELECT a.ArticuloID,
               a.CodigoArticulo AS sku,
               a.NombreArticulo AS nombre,
               vf.DiaVenta,
               vf.ClienteID,
               ISNULL(cl.RazonSocialCliente, cl.CodigoCliente) AS cliente,
               SUM(CAST(i.Cantidad AS float)) AS unidades
        FROM VentasFiltradas vf
        JOIN [centum_bi].[dbo].[Venta_Items_VIEW] i ON i.VentaID = vf.VentaID
        JOIN [centum_bi].[dbo].[Articulos_VIEW] a ON a.ArticuloID = i.ArticuloID
        LEFT JOIN [centum_bi].[dbo].[Clientes_VIEW] cl ON cl.ClienteID = vf.ClienteID
        WHERE 1=1 ${filtroSku}
        GROUP BY a.ArticuloID, a.CodigoArticulo, a.NombreArticulo, vf.DiaVenta, vf.ClienteID, cl.RazonSocialCliente, cl.CodigoCliente
      )
      SELECT TOP 30 sku, nombre, DiaVenta, ClienteID, cliente, unidades
      FROM PorClienteDia
      ORDER BY unidades DESC, DiaVenta DESC
    `);

    return res.status(200).json({
      ok: true,
      dias,
      sku: sku || 'TODOS',
      topVentasPorClienteYDia: r.recordset,
    });
  } catch (err) {
    getPool.promise = null;
    return res.status(500).json({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
