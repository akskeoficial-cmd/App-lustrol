module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método no permitido. Usá POST.' });
  }

  const apiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.ALERT_FROM_EMAIL;
  const senderName = process.env.ALERT_FROM_NAME || 'WMS Lustrol';

  if (!apiKey || !senderEmail) {
    return res.status(500).json({
      ok: false,
      error: 'Faltan variables de entorno BREVO_API_KEY o ALERT_FROM_EMAIL en Vercel.'
    });
  }

  try {
    const { destinatarios, asunto, alertas, generadoPor } = req.body || {};

    const listaTo = (Array.isArray(destinatarios) ? destinatarios : [])
      .map((d) =>
        typeof d === 'string'
          ? { email: d.trim() }
          : { email: String(d.email || '').trim(), name: d.nombre || d.name || undefined }
      )
      .filter((d) => d.email && d.email.includes('@'));

    if (listaTo.length === 0) {
      return res.status(400).json({ ok: false, error: 'Tenés que seleccionar al menos un destinatario válido.' });
    }

    if (!Array.isArray(alertas) || alertas.length === 0) {
      return res.status(400).json({ ok: false, error: 'No hay alertas para enviar.' });
    }

    const escapeHtml = (str) =>
      String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const badgeColor = (tipo) => {
      const t = String(tipo || '').toLowerCase();
      if (t.includes('venc')) return '#b91c1c';
      if (t.includes('negat')) return '#991b1b';
      if (t.includes('decim')) return '#1d4ed8';
      return '#b45309';
    };

    const filasHtml = alertas
      .map(
        (a) => `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:12px;">
            <span style="display:inline-block;padding:2px 8px;border-radius:999px;background:${badgeColor(a.tipo)};color:#fff;font-weight:600;">
              ${escapeHtml(a.tipo || 'Alerta')}
            </span>
          </td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-family:monospace;font-size:12px;font-weight:700;">
            ${escapeHtml(a.sku || '-')}
          </td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:13px;">
            ${escapeHtml(a.descripcion || '-')}
          </td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#374151;">
            ${escapeHtml(a.proveedor || 'Sin proveedor')}
          </td>
          <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:12px;text-align:right;">
            ${escapeHtml(a.detalle || '-')}
          </td>
        </tr>`
      )
      .join('');

    const fechaStr = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });

    const htmlContent = `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:780px;margin:0 auto;">
        <div style="background:#111827;color:#fff;padding:16px 20px;border-radius:8px 8px 0 0;">
          <h2 style="margin:0;font-size:18px;">Reporte de Alertas · WMS Lustrol</h2>
          <p style="margin:4px 0 0;font-size:12px;color:#d1d5db;">Generado el ${escapeHtml(fechaStr)}${generadoPor ? ` · ${escapeHtml(generadoPor)}` : ''}</p>
        </div>
        <div style="border:1px solid #e5e7eb;border-top:none;padding:16px 20px;border-radius:0 0 8px 8px;">
          <p style="margin-top:0;font-size:14px;">Se detectaron <strong>${alertas.length}</strong> alerta(s) activa(s) para revisión:</p>
          <table style="width:100%;border-collapse:collapse;margin-top:12px;">
            <thead>
              <tr style="background:#f3f4f6;text-align:left;font-size:12px;color:#374151;">
                <th style="padding:8px 10px;border-bottom:2px solid #d1d5db;">Tipo</th>
                <th style="padding:8px 10px;border-bottom:2px solid #d1d5db;">SKU</th>
                <th style="padding:8px 10px;border-bottom:2px solid #d1d5db;">Artículo</th>
                <th style="padding:8px 10px;border-bottom:2px solid #d1d5db;">Proveedor</th>
                <th style="padding:8px 10px;border-bottom:2px solid #d1d5db;text-align:right;">Detalle / Stock</th>
              </tr>
            </thead>
            <tbody>
              ${filasHtml}
            </tbody>
          </table>
        </div>
      </div>
    `;

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'api-key': apiKey
      },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: listaTo,
        subject: asunto || `[WMS Lustrol] Alertas de Stock y Vencimientos (${alertas.length})`,
        htmlContent
      })
    });

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        ok: false,
        error: data.message || 'Error al enviar correo desde Brevo',
        detalle: data
      });
    }

    return res.status(200).json({
      ok: true,
      messageId: data.messageId || null,
      enviados: listaTo.length
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
