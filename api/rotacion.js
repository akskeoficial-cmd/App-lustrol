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

module.exports = async (req, res) => {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');

    const q = (req && req.query) || {};
    const dias = Math.min(365, Math.max(1, parseInt(q.dias || '90', 10) || 90));
    const sku = String(q.sku || '').trim();

    const pool = await getPool();
    const request = pool.request()
      .input('dias', sql.Int, dias)
      .input('sucursal', sql.Int, SUCURSAL);

    let whereSku = '';
    if (sku) {
      request.input('sku', sql.VarChar, sku);
      whereSku = ' AND a.CodigoArticulo = @sku';
    }

    const consulta = `
      SELECT TOP 30
        a.CodigoArticulo AS sku,
        a.NombreArticulo AS nombre,
        CAST(v.FechaDocumento AS date) AS DiaVenta,
        v.ClienteID,
        ISNULL(cl.RazonSocialCliente, cl.CodigoCliente) AS cliente,
        SUM(CAST(i.Cantidad AS float)) AS unidades
      FROM [centum_bi].[Ventas_VIEW] v
      JOIN [centum_bi].[Venta_Items_VIEW] i ON i.VentaID = v.VentaID
      JOIN [centum_bi].[Articulos_VIEW] a ON a.ArticuloID = i.ArticuloID
      LEFT JOIN [centum_bi].[Clientes_VIEW] cl ON cl.ClienteID = v.ClienteID
      WHERE v.FechaDocumento >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
        AND ISNULL(v.Anulado, 0) = 0
        AND v.SucursalFisicaID = @sucursal
        ${whereSku}
      GROUP BY
        a.CodigoArticulo,
        a.NombreArticulo,
        CAST(v.FechaDocumento AS date),
        v.ClienteID,
        cl.RazonSocialCliente,
        cl.CodigoCliente
      ORDER BY unidades DESC, DiaVenta DESC
    `;

    const r = await request.query(consulta);
    return res.status(200).json({
      ok: true,
      dias,
      sku: sku || 'TODOS',
      filas: r.recordset,
    });
  } catch (err) {
    getPool.promise = null;
    return res.status(200).json({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
