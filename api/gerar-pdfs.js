import { getBody, sendError } from "./_db.js";
import { buildCompetencyZipBuffer, generateReceiptPdfs } from "./_pdf.js";

export default async function handler(req, res) {
  if (req.method === "GET") {
    try {
      const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());
      if (query.action === "zip") {
        const compId = Number(query.competencia_id);
        if (!Number.isSafeInteger(compId) || compId < 1) return res.status(400).json({ error: "competencia_id inválido." });
        const zip = await buildCompetencyZipBuffer(compId);
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="${zip.filename.replace(/"/g, "")}"`);
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).send(zip.buffer);
      }
      return res.status(400).json({ error: "Ação inválida." });
    } catch (error) {
      return sendError(res, error);
    }
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    const body = getBody(req) || {};
    const competencyId = body.competencia_id === undefined || body.competencia_id === null || body.competencia_id === "" ? null : Number(body.competencia_id);
    if (competencyId !== null && (!Number.isSafeInteger(competencyId) || competencyId < 1)) return res.status(400).json({ error: "competencia_id inválido." });
    const prebendaId = body.prebenda_id === undefined || body.prebenda_id === null || body.prebenda_id === "" ? null : Number(body.prebenda_id);
    if (prebendaId !== null && (!Number.isSafeInteger(prebendaId) || prebendaId < 1)) return res.status(400).json({ error: "prebenda_id inválido." });
    const result = await generateReceiptPdfs(competencyId, prebendaId);
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
}
