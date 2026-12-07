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

  let pool;
  try {
    pool = await sql.connect(config);

    const r1 = await pool.request().query(`SELECT TOP 1 * FROM centum_bi.Venta_Items_VIEW`);
    const r2 = await pool.request().query(`SELECT TOP 1 * FROM centum_bi.Ventas_VIEW`);

    await pool.close();

    return res.status(200).json({
      ok: true,
      ventaItemsCols: r1.recordset[0] ? Object.keys(r1.recordset[0]) : [],
      ventaItemsSample: r1.recordset[0] || null,
      ventasCols: r2.recordset[0] ? Object.keys(r2.recordset[0]) : [],
      ventasSample: r2.recordset[0] || null
    });
  } catch (err) {
    if (pool) {
      try { await pool.close(); } catch (_) {}
    }
    return res.status(500).json({
      ok: false,
      error: err.message
    });
  }
};
