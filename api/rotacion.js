const sql = require('mssql');

const DB_VISTAS = 'centum_bi';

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
    const pool = await getPool();

    const rVistas = await pool.request().query(`
      SELECT DISTINCT s.name AS esquema, v.name AS vista
      FROM sys.views v
      JOIN sys.schemas s ON s.schema_id = v.schema_id
      JOIN sys.columns c ON c.object_id = v.object_id
      WHERE (
        v.name LIKE '%Venta%'
        OR v.name LIKE '%Comprob%'
        OR v.name LIKE '%Factur%'
        OR v.name LIKE '%Remito%'
        OR v.name LIKE '%Pedido%'
      )
      AND v.name NOT LIKE '%Atributo%'
      AND v.name NOT LIKE '%Objetivo%'
      AND v.name NOT LIKE '%Moneda%'
      AND v.name NOT LIKE '%Autorizacion%'
      AND v.name NOT LIKE '%Parametro%'
      ORDER BY v.name
    `);

    const muestras = {};
    for (const row of rVistas.recordset) {
      const fqn = `${corchetes(row.esquema)}.${corchetes(row.vista)}`;
      try {
        const r = await pool.request().query(`SELECT TOP 2 * FROM ${fqn}`);
        muestras[row.vista] = r.recordset;
      } catch (e) {
        muestras[row.vista] = { error: e.message };
      }
    }

    return res.status(200).json({
      ok: true,
      vistas: rVistas.recordset.map(x => x.vista),
      muestras,
    });
  } catch (err) {
    getPool.promise = null;
    return res.status(500).json({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
