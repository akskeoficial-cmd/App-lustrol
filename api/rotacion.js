const sql = require('mssql');

module.exports = async function handler(req, res) {
  const diasVentana = Math.max(1, Number(req.query?.dias || 90));
  const diasInactivo = Math.max(1, Number(req.query?.inactivoDias || 90));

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

    const result = await pool.request()
      .input('diasVentana', sql.Int, diasVentana)
      .input('diasInactivo', sql.Int, diasInactivo)
      .query(`
        WITH VentasValidas AS (
          SELECT
            vi.ArticuloID,
            v.FechaDocumento,
            vi.Cantidad
          FROM centum_bi.Venta_Items_VIEW vi
          INNER JOIN centum_bi.Ventas_VIEW v
            ON v.VentaID = vi.VentaID
          WHERE ISNULL(v.Anulado, 0) = 0
            AND v.SucursalFisicaID = 6084
            AND v.SeccionSucursalFisicaID = 6633
            AND vi.Cantidad > 0
        ),
        ResumenVentas AS (
          SELECT
            ArticuloID,
            SUM(CASE WHEN FechaDocumento >= DATEADD(day, -@diasVentana, GETDATE()) THEN Cantidad ELSE 0 END) AS unidadesPeriodo,
            COUNT(CASE WHEN FechaDocumento >= DATEADD(day, -@diasVentana, GETDATE()) THEN 1 END) AS cantVentasPeriodo,
            MAX(FechaDocumento) AS ultimaVenta
          FROM VentasValidas
          GROUP BY ArticuloID
        ),
        StockActual AS (
          SELECT
            ArticuloID,
            SUM(Existencias) AS stockActual
          FROM centum_bi.ArticulosExistenciasSucursalesSeccionesPorEstadoStock_VIEW
          WHERE SucursalFisicaID = 6084
            AND SeccionSucursalFisicaID = 6633
            AND EstadoStockID = 1
          GROUP BY ArticuloID
        )
        SELECT
          a.ArticuloID AS articuloId,
          a.CodigoArticulo AS codigo,
          a.NombreArticulo AS nombre,
          ISNULL(p.RazonSocialProveedor, 'Sin proveedor') AS proveedor,
          ISNULL(s.stockActual, 0) AS stockActual,
          ISNULL(rv.unidadesPeriodo, 0) AS unidadesPeriodo,
          ISNULL(rv.cantVentasPeriodo, 0) AS cantVentasPeriodo,
          rv.ultimaVenta AS ultimaVenta,
          CASE
            WHEN rv.ultimaVenta IS NULL THEN NULL
            ELSE DATEDIFF(day, rv.ultimaVenta, GETDATE())
          END AS diasSinVenta
        FROM centum_bi.Articulos_VIEW a
        LEFT JOIN centum_bi.Proveedores_VIEW p
          ON p.ProveedorID = a.ProveedorID
        LEFT JOIN StockActual s
          ON s.ArticuloID = a.ArticuloID
        LEFT JOIN ResumenVentas rv
          ON rv.ArticuloID = a.ArticuloID
        WHERE ISNULL(s.stockActual, 0) <> 0 OR ISNULL(rv.unidadesPeriodo, 0) > 0 OR rv.ultimaVenta IS NOT NULL
      `);

    await pool.close();

    const rows = result.recordset.map((r) => {
      const diasSin = r.diasSinVenta;
      const sinRotacionMeses = diasSin === null ? true : diasSin >= diasInactivo;
      const promedioDiario = Number((Number(r.unidadesPeriodo || 0) / diasVentana).toFixed(2));

      let clasificacion = 'MEDIA_ROTACION';
      let sugerenciaCambio = 'Mantener ubicación actual y monitorear';

      if (sinRotacionMeses && Number(r.stockActual || 0) > 0) {
        clasificacion = 'SIN_MOVIMIENTO_MESES';
        sugerenciaCambio = `Sin ventas hace ${diasSin ?? '+' + diasInactivo} días con stock (${r.stockActual}): sacar de pasillo principal / revisar liquidación o devolución`;
      } else if (promedioDiario >= 2 || Number(r.unidadesPeriodo || 0) >= 100) {
        clasificacion = 'ALTA_ROTACION';
        sugerenciaCambio = 'Alta salida: priorizar en pasillo de acceso rápido / reposición ágil (ej. Pasillo B1)';
      } else if (Number(r.unidadesPeriodo || 0) === 0 && Number(r.stockActual || 0) === 0) {
        clasificacion = 'SIN_STOCK_SIN_VENTA';
        sugerenciaCambio = 'Sin stock ni ventas recientes: revisar si está discontinuado';
      }

      return {
        ...r,
        promedioDiario,
        clasificacion,
        sugerenciaCambio
      };
    });

    const masVendidos = [...rows]
      .sort((a, b) => b.unidadesPeriodo - a.unidadesPeriodo)
      .slice(0, 30);

    const sinMovimientoMeses = rows
      .filter((r) => r.clasificacion === 'SIN_MOVIMIENTO_MESES')
      .sort((a, b) => (b.diasSinVenta ?? 999999) - (a.diasSinVenta ?? 999999));

    const sugerencias = rows.filter((r) => r.clasificacion !== 'MEDIA_ROTACION');

    return res.status(200).json({
      ok: true,
      parametros: { diasVentana, diasInactivo },
      resumen: {
        totalAnalizados: rows.length,
        altaRotacion: rows.filter((r) => r.clasificacion === 'ALTA_ROTACION').length,
        sinMovimientoMeses: sinMovimientoMeses.length,
        totalSugerencias: sugerencias.length
      },
      masVendidos,
      sinMovimientoMeses,
      sugerencias
    });
  } catch (err) {
    if (pool) {
      try { await pool.close(); } catch (_) {}
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
};
