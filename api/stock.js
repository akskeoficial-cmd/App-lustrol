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
    const vistas = await pool.request().query(`
      SELECT TABLE_NAME
      FROM INFORMATION_SCHEMA.VIEWS
      WHERE TABLE_SCHEMA = 'centum_bi'
        AND TABLE_NAME LIKE '%Proveedor%'
    `);

    const columnas = await pool.request().query(`
      SELECT TABLE_NAME, COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'centum_bi'
        AND TABLE_NAME LIKE '%Proveedor%'
      ORDER BY TABLE_NAME, ORDINAL_POSITION
    `);

    await pool.close();
    return res.status(200).json({
      ok: true,
      vistas: vistas.recordset,
      columnas: columnas.recordset
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
