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

    const rCols = await pool.request().query(`
      SELECT s.name AS esquema,
             v.name AS vista,
             c.name AS columna,
             t.name AS tipo
      FROM sys.views v
      JOIN sys.schemas s ON s.schema_id = v.schema_id
      JOIN sys.columns c ON c.object_id = v.object_id
      JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE v.name LIKE '%Venta%'
         OR v.name LIKE '%Comprob%'
         OR v.name LIKE '%Factur%'
         OR v.name LIKE '%Client%'
      ORDER BY v.name, c.column_id
    `);

    const vistasMap = new Map();
    for (const row of rCols.recordset) {
      const key = `${row.esquema}.${row.vista}`;
      if (!vistasMap.has(key)) {
        vistasMap.set(key, { esquema: row.esquema, vista: row.vista, columnas: [] });
      }
      vistasMap.get(key).columnas.push({ columna: row.columna, tipo: row.tipo });
    }

    const vistas = Array.from(vistasMap.values());
    const muestras = {};

    for (const item of vistas.slice(0, 6)) {
      const fqn = `${corchetes(item.esquema)}.${corchetes(item.vista)}`;
      try {
        const rSample = await pool.request().query(`SELECT TOP 3 * FROM ${fqn}`);
        muestras[item.vista] = rSample.recordset;
      } catch (errSample) {
        muestras[item.vista] = { error: errSample.message };
      }
    }

    return res.status(200).json({
      ok: true,
      totalVistasEncontradas: vistas.length,
      vistas,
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
