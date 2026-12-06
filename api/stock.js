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
    connectionTimeout: 10000
  };

  try {
    const pool = await sql.connect(config);
    const sucursales = await pool.request().query(`
      SELECT TOP 50 *
      FROM centum_bi.ArticulosSucursales_VIEW
    `);
    const secciones = await pool.request().query(`
      SELECT DISTINCT SucursalFisicaID, SeccionSucursalID, EstadoStockID
      FROM centum_bi.ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW
      ORDER BY SucursalFisicaID, SeccionSucursalID
    `);
    await pool.close();
    return res.status(200).json({
      ok: true,
      sucursales: sucursales.recordset,
      combinacionesStock: secciones.recordset
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
