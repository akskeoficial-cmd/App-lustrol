WITH VentasFiltradas AS (
        SELECT v.VentaID,
               v.ClienteID,
               CAST(v.FechaDocumento AS date) AS DiaVenta
        FROM [centum_bi].[Ventas_VIEW] v
        WHERE v.FechaDocumento >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))
          AND ISNULL(v.Anulado, 0) = 0
          AND v.SucursalFisicaID = @sucursal
      ),
      PorClienteDia AS (
        SELECT a.ArticuloID,
               a.CodigoArticulo AS sku,
               a.NombreArticulo AS nombre,
               vf.DiaVenta,
               vf.ClienteID,
               ISNULL(cl.RazonSocialCliente, cl.CodigoCliente) AS cliente,
               SUM(CAST(i.Cantidad AS float)) AS unidades
        FROM VentasFiltradas vf
        JOIN [centum_bi].[Venta_Items_VIEW] i ON i.VentaID = vf.VentaID
        JOIN [centum_bi].[Articulos_VIEW] a ON a.ArticuloID = i.ArticuloID
        LEFT JOIN [centum_bi].[Clientes_VIEW] cl ON cl.ClienteID = vf.ClienteID
        WHERE 1=1 ${filtroSku}
        GROUP BY a.ArticuloID, a.CodigoArticulo, a.NombreArticulo, vf.DiaVenta, vf.ClienteID, cl.RazonSocialCliente, cl.CodigoCliente
      )
      SELECT TOP 30 sku, nombre, DiaVenta, ClienteID, cliente, unidades
      FROM PorClienteDia
      ORDER BY unidades DESC, DiaVenta DESC
