const sql = require('mssql');

module.exports = async function handler(req, res) {
  let pool;
  try {
    const config = {
      user: process.env.SQL_USER || process.env.DB_USER,
      password: process.env.SQL_PASSWORD || process.env.DB_PASSWORD,
      server: process.env.SQL_SERVER || process.env.DB_SERVER,
      port: Number(process.env.SQL_PORT || process.env.DB_PORT || 1433),
      database: 'centum_bi',
      options: {
        encrypt: process.env.SQL_ENCRYPT === 'true',
        trustServerCertificate: true
      }
    };

    pool = await sql.connect(config);

    const vistas = await pool.request().query(`
      SELECT TABLE_SCHEMA, TABLE_NAME
      FROM INFORMATION_SCHEMA.VIEWS
      ORDER BY TABLE_NAME
    `);

    const vistaParam = (req.query.vista || '').trim();
    let columnas = [];
    let muestra = [];

    if (vistaParam) {
      const colsRes = await pool
        .request()
        .input('vista', sql.VarChar, vistaParam)
        .query(`
          SELECT COLUMN_NAME, DATA_TYPE
          FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_NAME = @vista
          ORDER BY ORDINAL_POSITION
        `);
      columnas = colsRes.recordset;

      if (columnas.length > 0) {
        const safeName = vistaParam.replace(/[^a-zA-Z0-9_]/g, '');
        const topRes = await pool.request().query(`SELECT TOP 3 * FROM dbo.${safeName}`);
        muestra = topRes.recordset;
      }
    }

    return res.status(200).json({
      ok: true,
      totalVistas: vistas.recordset.length,
      vistas: vistas.recordset.map((v) => `${v.TABLE_SCHEMA}.${v.TABLE_NAME}`),
      vistaInspeccionada: vistaParam || null,
      columnas,
      muestra
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  } finally {
    if (pool) {
      try {
        await pool.close();
      } catch (_) {}
    }
  }
};
