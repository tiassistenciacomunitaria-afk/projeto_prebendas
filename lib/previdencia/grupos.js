import { ensureTables, getBody, getClient, getId, sendError } from "../../api/_db.js";

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();

    if (req.method === "GET") {
      const result = await db.execute("SELECT id, nome, criado_em FROM missoes_grupos ORDER BY nome COLLATE NOCASE ASC, id ASC");
      return res.status(200).json({ data: result.rows });
    }

    const body = getBody(req) || {};
    if (req.method === "POST") {
      const nome = String(body.nome || "").trim();
      if (!nome) return res.status(400).json({ error: "Informe o nome do grupo." });
      await db.execute({ sql: "INSERT OR IGNORE INTO missoes_grupos (nome) VALUES (?)", args: [nome] });
      const row = await db.execute({ sql: "SELECT id, nome FROM missoes_grupos WHERE lower(nome) = lower(?) LIMIT 1", args: [nome] });
      return res.status(201).json(row.rows[0] || { nome });
    }

    if (req.method === "PUT") {
      const id = getId(req, body);
      const nome = String(body.nome || "").trim();
      if (!id || !nome) return res.status(400).json({ error: "Informe id e nome válidos." });
      const result = await db.execute({ sql: "UPDATE missoes_grupos SET nome = ? WHERE id = ?", args: [nome, id] });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error: "Grupo não encontrado." });
      return res.status(200).json({ id, nome, updated: true });
    }

    res.setHeader("Allow", "GET, POST, PUT");
    return res.status(405).json({ error: "Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
