import { ensureTables, getBody, getClient, sendError } from "../../api/_db.js";
import {
  DEFAULT_EMAIL_CONTATO,
  enviarEmailAppsScript,
  formatMoneyBR,
  generateCobrancaPdfBuffer,
  mesNomePT,
  normalizeCompetencia,
} from "../../api/_previdencia.js";

async function sendOne(db, row) {
  const email = String(row.email_cobranca || "").trim();
  if (!email) throw new Error("Missão sem e-mail de cobrança cadastrado.");
  const missaoNome = String(row.m_nome || `Missão #${row.missao_id}`).trim();
  const emailContato = row.email_contato || DEFAULT_EMAIL_CONTATO;
  const mesNome = mesNomePT(row.competencia);
  const mesUpper = mesNome.toUpperCase();
  const total = formatMoneyBR(row.valor_total);

  const pdfBuffer = await generateCobrancaPdfBuffer({
    cobranca: row,
    missao: { id: row.missao_id, nome: missaoNome, email_cobranca: email },
    grupoNome: row.grupo_nome,
    emailContato,
  });

  const subject = `LEMBRETE DE PAGAMENTO DA PREVIDÊNCIA SOCIAL - ${mesUpper}. [${row.codigo_referencia}]`;
  const lines = [
    `Olá ${missaoNome},`,
    `O Pagamento da Previdência Social do mês de ${mesNome} no valor de ${total} está disponível.`,
    "",
  ];
  if (row.link_fatura) {
    lines.push("Para visualizar, acesse o seguinte endereço:");
    lines.push(String(row.link_fatura).trim());
    lines.push("");
  }
  lines.push(`Em caso de dúvidas sobre cobranças e demais informações, entre em contato através do e-mail ${emailContato}`);
  lines.push("");
  lines.push("COMUNIDADE CATOLICA SHALOM - CNPJ 07.044.456/0001-00");
  lines.push("MARIA TOMAZIA 72, ALDEOTA, Fortaleza /CE");
  lines.push("Fone: 8532613718");
  lines.push(`E-mail: ${emailContato}`);
  const body = lines.join("\n");

  const escHtml = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const linkHtml = row.link_fatura
    ? `<p style="margin:12px 0;">Para visualizar, acesse o seguinte endereço:<br><a href="${escHtml(String(row.link_fatura).trim())}" style="color:#1d4ed8;">${escHtml(String(row.link_fatura).trim())}</a></p>`
    : "";
  const htmlBody = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111827;line-height:1.5;">
<p style="margin:0 0 8px;">Olá ${escHtml(missaoNome)},<br>O Pagamento da Previdência Social do mês de ${escHtml(mesNome)} no valor de <strong>${escHtml(total)}</strong> está disponível.</p>
${linkHtml}
<p style="margin:12px 0;">Em caso de dúvidas sobre cobranças e demais informações, entre em contato através do e-mail <a href="mailto:${escHtml(emailContato)}" style="color:#1d4ed8;">${escHtml(emailContato)}</a></p>
<p style="margin:16px 0 0;color:#374151;">COMUNIDADE CATOLICA SHALOM - CNPJ 07.044.456/0001-00<br>MARIA TOMAZIA 72, ALDEOTA, Fortaleza /CE<br>Fone: 8532613718<br>E-mail: <a href="mailto:${escHtml(emailContato)}" style="color:#1d4ed8;">${escHtml(emailContato)}</a></p>
</div>`;

  const resp = await enviarEmailAppsScript({
    to: email,
    subject,
    body,
    htmlBody,
    pdfBuffer,
    pdfFilename: `${row.codigo_referencia}.pdf`,
  });

  await db.execute({
    sql: `UPDATE previdencia_cobrancas
          SET status_pagamento = CASE WHEN status_pagamento = 'PAGO' THEN 'PAGO' ELSE 'ENVIADO' END,
              origem_status = CASE WHEN status_pagamento = 'PAGO' THEN origem_status ELSE 'SISTEMA' END,
              data_envio_email = ?,
              gmail_thread_id = COALESCE(?, gmail_thread_id),
              atualizado_em = CURRENT_TIMESTAMP
          WHERE id = ?`,
    args: [new Date().toISOString(), resp.threadId || null, Number(row.id)],
  });
  return { id: Number(row.id), codigo_referencia: row.codigo_referencia, sent: true };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    await ensureTables();
    const db = getClient();
    const body = getBody(req) || {};

    // Envio individual
    if (body.id) {
      const result = await db.execute({
        sql: `SELECT c.*, m.nome AS m_nome, m.email_cobranca,
                     g.nome AS grupo_nome, cfg.email_contato
              FROM previdencia_cobrancas c
              JOIN previdencia_missoes m ON m.id = c.missao_id
              LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
              LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
              WHERE c.id = ? LIMIT 1`,
        args: [Number(body.id)],
      });
      if (!result.rows.length) return res.status(404).json({ error: "Cobrança não encontrada." });
      const sent = await sendOne(db, result.rows[0]);
      return res.status(200).json(sent);
    }

    // Envio de seleção específica (ids: [...])
    if (Array.isArray(body.ids) && body.ids.length) {
      const cleanIds = body.ids.map((x) => Number(x)).filter((x) => Number.isSafeInteger(x) && x > 0);
      if (!cleanIds.length) return res.status(400).json({ error: "Nenhum ID válido informado." });
      const placeholders = cleanIds.map(() => "?").join(",");
      const rows = await db.execute({
        sql: `SELECT c.*, m.nome AS m_nome, m.email_cobranca,
                     g.nome AS grupo_nome, cfg.email_contato
              FROM previdencia_cobrancas c
              JOIN previdencia_missoes m ON m.id = c.missao_id
              LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
              LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
              WHERE c.id IN (${placeholders})
              ORDER BY c.id ASC`,
        args: cleanIds,
      });
      let enviados = 0;
      const erros = [];
      for (const row of rows.rows) {
        try {
          await sendOne(db, row);
          enviados += 1;
        } catch (err) {
          erros.push({ id: Number(row.id), codigo_referencia: row.codigo_referencia, error: err?.message || "Erro ao enviar." });
        }
      }
      return res.status(200).json({ total_selecionados: rows.rows.length, enviados, erros });
    }

    // Envio de todas as pendentes da competência (opcionalmente filtradas por grupo_id)
    const comp = normalizeCompetencia(body.competencia);
    if (!comp) return res.status(400).json({ error: "Informe 'id', 'ids' ou uma competência válida (MM/AAAA)." });
    const grupoId = body.grupo_id ? Number(body.grupo_id) : null;
    const whereParts = ["c.competencia = ?", "c.status_pagamento = 'PENDENTE'"];
    const args = [comp];
    if (grupoId && Number.isSafeInteger(grupoId)) {
      whereParts.push("m.grupo_id = ?");
      args.push(grupoId);
    }

    const rows = await db.execute({
      sql: `SELECT c.*, m.nome AS m_nome, m.email_cobranca,
                   g.nome AS grupo_nome, cfg.email_contato
            FROM previdencia_cobrancas c
            JOIN previdencia_missoes m ON m.id = c.missao_id
            LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
            LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
            WHERE ${whereParts.join(" AND ")}
            ORDER BY c.id ASC`,
      args,
    });

    let enviados = 0;
    const erros = [];
    for (const row of rows.rows) {
      try {
        await sendOne(db, row);
        enviados += 1;
      } catch (err) {
        erros.push({ id: Number(row.id), codigo_referencia: row.codigo_referencia, error: err?.message || "Erro ao enviar." });
      }
    }
    return res.status(200).json({ competencia: comp, total_pendentes: rows.rows.length, enviados, erros });
  } catch (error) {
    return sendError(res, error);
  }
}
