const sql = require('mssql');

module.exports = async function handler(req, res) {
  const config = {
    server: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 1433),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    options: {
      encrypt: false,
      trustServerCertificate: true
    },
    connectionTimeout: 15000
  };

  try {
    const pool = await sql.connect(config);
    const result = await pool.request().query(`
      SELECT
        e.ArticuloID AS articuloId,
        a.CodigoArticulo AS codigo,
        a.NombreArticulo AS nombre,
        a.ProveedorID AS proveedorId,
        p.RazonSocialProveedor AS proveedor,
        e.SucursalFisicaID AS sucursalId,
        e.SeccionSucursalID AS seccionId,
        e.Existencias AS existencias
      FROM centum_bi.ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW e
      INNER JOIN centum_bi.Articulos_VIEW a
        ON a.ArticuloID = e.ArticuloID
      LEFT JOIN centum_bi.Proveedores_VIEW p
        ON p.ProveedorID = a.ProveedorID
      WHERE e.SucursalFisicaID = 6084
        AND e.SeccionSucursalID = 6633
        AND e.EstadoStockID = 1
      ORDER BY a.CodigoArticulo
    `);
    await pool.close();
    return res.status(200).json({
      ok: true,
      total: result.recordset.length,
      items: result.recordset
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
