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

    const colsVentaItems = await pool.request().query(`
      SELECT COLUMN_NAME, DATA_TYPE
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'centum_bi' AND TABLE_NAME = 'Venta_Items_VIEW'
      ORDER BY ORDINAL_POSITION
    `);

    const colsVentas = await pool.request().query(`
      SELECT COLUMN_NAME, DATA_TYPE
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'centum_bi' AND TABLE_NAME = 'Ventas_VIEW'
      ORDER BY ORDINAL_POSITION
    `);

    const muestraItems = await pool.request().query(`
      SELECT TOP 2 * FROM centum_bi.Venta_Items_VIEW
    `);

    await pool.close();

    return res.status(200).json({
      ok: true,
      ventaItemsColumnas: colsVentaItems.recordset,
      ventasColumnas: colsVentas.recordset,
      muestraVentaItems: muestraItems.recordset
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
