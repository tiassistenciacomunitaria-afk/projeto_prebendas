import { ensureTables, getBody, getClient, getId, sendError } from "../../api/_db.js";

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();

    if (req.method === "GET") {
      const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());
      const grupoId = query.grupo_id ? Number(query.grupo_id) : null;
      const where = grupoId && Number.isSafeInteger(grupoId) ? "WHERE m.grupo_id = ?" : "";
      const args = grupoId && Number.isSafeInteger(grupoId) ? [grupoId] : [];
      const result = await db.execute({
        sql: `SELECT m.id, m.grupo_id, COALESCE(g.nome, 'Sem grupo') AS grupo_nome,
                     m.nome, m.email_cobranca,
                     COALESCE(m.qtd_missionarios_padrao, 0) AS qtd_missionarios_padrao,
                     COALESCE(m.ativo, 1) AS ativo
              FROM previdencia_missoes m
              LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
              ${where}
              ORDER BY COALESCE(g.nome, 'ZZZ') COLLATE NOCASE ASC,
                       m.nome COLLATE NOCASE ASC,
                       m.id ASC`,
        args,
      });
      return res.status(200).json({ data: result.rows });
    }

    const body = getBody(req) || {};
    if (req.method === "POST") {
      const nome = String(body.nome || "").trim();
      if (!nome) return res.status(400).json({ error: "Informe o nome da missão/setor." });
      let grupoId = body.grupo_id ? Number(body.grupo_id) : null;
      if (!grupoId) {
        const g = await db.execute("SELECT id FROM missoes_grupos WHERE lower(nome) = 'diaconia' LIMIT 1");
        grupoId = g.rows.length ? Number(g.rows[0].id) : null;
      }
      const emailCobranca = body.email_cobranca ? String(body.email_cobranca).trim() : null;
      const qtd = Math.max(0, Number.parseInt(body.qtd_missionarios_padrao ?? 0, 10) || 0);
      const ativo = body.ativo === false || Number(body.ativo) === 0 ? 0 : 1;

      const existing = await db.execute({
        sql: "SELECT id FROM previdencia_missoes WHERE lower(nome) = lower(?) LIMIT 1",
        args: [nome],
      });
      if (existing.rows.length) {
        const id = Number(existing.rows[0].id);
        await db.execute({
          sql: "UPDATE previdencia_missoes SET grupo_id = ?, nome = ?, email_cobranca = ?, qtd_missionarios_padrao = ?, ativo = ? WHERE id = ?",
          args: [grupoId, nome, emailCobranca, qtd, ativo, id],
        });
        return res.status(200).json({ id, updated: true });
      }

      const result = await db.execute({
        sql: `INSERT INTO previdencia_missoes (grupo_id, nome, email_cobranca, qtd_missionarios_padrao, ativo)
              VALUES (?, ?, ?, ?, ?)`,
        args: [grupoId, nome, emailCobranca, qtd, ativo],
      });
      return res.status(201).json({ id: Number(result.lastInsertRowid), nome });
    }

    if (req.method === "PUT") {
      const id = getId(req, body);
      if (!id) return res.status(400).json({ error: "Informe um id válido." });
      const updates = [];
      const args = [];
      if (body.grupo_id !== undefined) { updates.push("grupo_id = ?"); args.push(body.grupo_id ? Number(body.grupo_id) : null); }
      if (body.nome !== undefined) {
        const nome = String(body.nome || "").trim();
        if (!nome) return res.status(400).json({ error: "Nome da missão inválido." });
        updates.push("nome = ?"); args.push(nome);
      }
      if (body.email_cobranca !== undefined) { updates.push("email_cobranca = ?"); args.push(body.email_cobranca ? String(body.email_cobranca).trim() : null); }
      if (body.qtd_missionarios_padrao !== undefined) { updates.push("qtd_missionarios_padrao = ?"); args.push(Math.max(0, Number.parseInt(body.qtd_missionarios_padrao, 10) || 0)); }
      if (body.ativo !== undefined) { updates.push("ativo = ?"); args.push(body.ativo === false || Number(body.ativo) === 0 ? 0 : 1); }
      if (!updates.length) return res.status(400).json({ error: "Nenhum campo para atualizar." });
      args.push(id);
      const result = await db.execute({ sql: `UPDATE previdencia_missoes SET ${updates.join(", ")} WHERE id = ?`, args });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error: "Missão não encontrada." });
      return res.status(200).json({ id, updated: true });
    }

    if (req.method === "DELETE") {
      const id = getId(req, body);
      if (!id) return res.status(400).json({ error: "Informe um id válido." });
      const hasCob = await db.execute({ sql: "SELECT COUNT(*) AS n FROM previdencia_cobrancas WHERE missao_id = ?", args: [id] });
      if (Number(hasCob.rows[0]?.n || 0) > 0) {
        await db.execute({ sql: "UPDATE previdencia_missoes SET ativo = 0 WHERE id = ?", args: [id] });
        return res.status(200).json({ id, deactivated: true });
      }
      await db.execute({ sql: "DELETE FROM previdencia_missoes WHERE id = ?", args: [id] });
      return res.status(200).json({ id, deleted: true });
    }

    res.setHeader("Allow", "GET, POST, PUT, DELETE");
    return res.status(405).json({ error: "Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
