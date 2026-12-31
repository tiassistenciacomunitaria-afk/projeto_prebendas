import { ensureTables, getBody, getClient, sendError } from "../../api/_db.js";
import {
  DEFAULT_EMAIL_CONTATO,
  enviarEmailAppsScript,
  formatDateBR,
  formatMoneyBR,
  generateCobrancaPdfBuffer,
  normalizeCompetencia,
} from "../../api/_previdencia.js";

async function sendOne(db, row) {
  const email = String(row.email_cobranca || "").trim();
  if (!email) throw new Error("Missão sem e-mail de cobrança cadastrado.");
  const missaoNome = row.m_nome || row.nome_missao || row.local_casa || `Missão #${row.missao_id}`;
  const emailContato = row.email_contato || DEFAULT_EMAIL_CONTATO;

  const pdfBuffer = await generateCobrancaPdfBuffer({
    cobranca: row,
    missao: { id: row.missao_id, nome: row.m_nome, nome_missao: row.nome_missao, local_casa: row.local_casa },
    grupoNome: row.grupo_nome,
    emailContato,
  });

  const subject = `[${row.codigo_referencia}] Cobrança Previdência Social ${row.competencia} — ${missaoNome}`;
  const venc = formatDateBR(row.data_vencimento);
  const total = formatMoneyBR(row.valor_total);
  const unit = formatMoneyBR(row.valor_unitario);
  const body = [
    "Shalom!",
    "",
    `Segue em anexo o demonstrativo de cobrança da Previdência Social referente à competência ${row.competencia} para a missão ${missaoNome}.`,
    "",
    `Referência: ${row.qtd_missionarios} missionário(s) consagrado(s) x ${unit} = ${total}`,
    `Vencimento: ${venc}`,
    row.link_fatura ? `Link da fatura: ${row.link_fatura}` : "",
    "",
    `Após efetuar o pagamento, por favor responda este e-mail com o comprovante anexado mantendo o código ${row.codigo_referencia} no assunto.`,
    "",
    `Dúvidas: ${emailContato}`,
    "Comunidade Católica Shalom — Previdência Brasil",
  ].filter(Boolean).join("\n");

  const resp = await enviarEmailAppsScript({
    to: email,
    subject,
    body,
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

    if (body.id) {
      const result = await db.execute({
        sql: `SELECT c.*, m.nome AS m_nome, m.nome_missao, m.local_casa, m.email_cobranca,
                     g.nome AS grupo_nome, cfg.email_contato
              FROM previdencia_cobrancas c
              JOIN missoes m ON m.id = c.missao_id
              LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
              LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
              WHERE c.id = ? LIMIT 1`,
        args: [Number(body.id)],
      });
      if (!result.rows.length) return res.status(404).json({ error: "Cobrança não encontrada." });
      const sent = await sendOne(db, result.rows[0]);
      return res.status(200).json(sent);
    }

    const comp = normalizeCompetencia(body.competencia);
    if (!comp) return res.status(400).json({ error: "Informe 'id' ou uma competência válida (MM/AAAA)." });

    const rows = await db.execute({
      sql: `SELECT c.*, m.nome AS m_nome, m.nome_missao, m.local_casa, m.email_cobranca,
                   g.nome AS grupo_nome, cfg.email_contato
            FROM previdencia_cobrancas c
            JOIN missoes m ON m.id = c.missao_id
            LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
            LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
            WHERE c.competencia = ? AND c.status_pagamento = 'PENDENTE'
            ORDER BY c.id ASC`,
      args: [comp],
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
