import { ensureTables, getClient, sendError } from "../../api/_db.js";
import { DEFAULT_EMAIL_CONTATO, generateCobrancaPdfBuffer } from "../../api/_previdencia.js";

export default async function handler(req, res) {
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    await ensureTables();
    const db = getClient();
    const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());
    const id = Number(query.id || req.body?.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Informe um id de cobrança válido." });

    const result = await db.execute({
      sql: `SELECT c.*, m.nome AS m_nome, m.nome_missao, m.local_casa, g.nome AS grupo_nome,
                   cfg.email_contato
            FROM previdencia_cobrancas c
            JOIN missoes m ON m.id = c.missao_id
            LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
            LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
            WHERE c.id = ? LIMIT 1`,
      args: [id],
    });
    if (!result.rows.length) return res.status(404).json({ error: "Cobrança não encontrada." });
    const row = result.rows[0];
    const pdfBuffer = await generateCobrancaPdfBuffer({
      cobranca: row,
      missao: { id: row.missao_id, nome: row.m_nome, nome_missao: row.nome_missao, local_casa: row.local_casa },
      grupoNome: row.grupo_nome,
      emailContato: row.email_contato || DEFAULT_EMAIL_CONTATO,
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${row.codigo_referencia}.pdf"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    return sendError(res, error);
  }
}
