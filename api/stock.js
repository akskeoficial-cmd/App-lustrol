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
    const result = await pool.request().query(`
      SELECT TOP 30 TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
      FROM INFORMATION_SCHEMA.TABLES
      ORDER BY TABLE_NAME
    `);
    await pool.close();
    return res.status(200).json({ ok: true, tablas: result.recordset });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
