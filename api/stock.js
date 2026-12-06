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
      SELECT
        a.ArticuloID,
        a.CodigoArticulo,
        a.NombreArticulo,
        e.SucursalFisicaID,
        e.SeccionSucursalID,
        e.EstadoStockID,
        e.Existencias,
        e.ExistenciasSegundoControlStock
      FROM centum_bi.Articulos_VIEW a
      LEFT JOIN centum_bi.ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW e
        ON e.ArticuloID = a.ArticuloID
      WHERE a.CodigoArticulo = 'ART-L-11035'
    `);
    await pool.close();
    return res.status(200).json({ ok: true, resultado: result.recordset });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
