import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { readFile } from "node:fs/promises";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTables, getClient, sendError } from "./_db.js";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function r2Configured() {
  return ["R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]
    .every((name) => String(process.env[name] || "").trim().length > 0);
}

let cachedR2Client = null;
function getR2Client() {
  if (!cachedR2Client) {
    cachedR2Client = new S3Client({
      region: "auto",
      endpoint: String(process.env.R2_ENDPOINT || "").trim(),
      credentials: {
        accessKeyId: String(process.env.R2_ACCESS_KEY_ID || "").trim(),
        secretAccessKey: String(process.env.R2_SECRET_ACCESS_KEY || "").trim(),
      },
    });
  }
  return cachedR2Client;
}

async function readStreamToBuffer(body) {
  if (typeof body?.transformToByteArray === "function") {
    return Buffer.from(await body.transformToByteArray());
  }
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    await ensureTables();
    const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());
    const id = Number(query.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ error: "Informe um id válido." });
    }
    const db = getClient();
    const result = await db.execute({ sql: "SELECT caminho_pdf FROM prebendas_mensais WHERE id = ?", args: [id] });
    if (!result.rows.length) return res.status(404).json({ error: "Recibo não encontrado." });
    const rawPath = String(result.rows[0].caminho_pdf || "").trim();
    if (!rawPath) return res.status(404).json({ error: "PDF ainda não gerado para este item." });

    const objectKey = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!objectKey.startsWith("recibos/") || !objectKey.toLowerCase().endsWith(".pdf") || objectKey.includes("..")) {
      return res.status(400).json({ error: "Caminho de PDF inválido." });
    }
    const filename = objectKey.split("/").pop() || "recibo.pdf";

    let pdfBuffer = null;
    if (r2Configured()) {
      try {
        const obj = await getR2Client().send(new GetObjectCommand({
          Bucket: String(process.env.R2_BUCKET || "").trim(),
          Key: objectKey,
        }));
        pdfBuffer = await readStreamToBuffer(obj.Body);
      } catch (err) {
        if (!process.env.VERCEL) pdfBuffer = null;
        else return res.status(404).json({ error: "PDF não encontrado no Cloudflare R2." });
      }
    }

    if (!pdfBuffer && !process.env.VERCEL) {
      const safeLocal = resolve(join(projectRoot, normalize(objectKey)));
      const receiptsRoot = resolve(join(projectRoot, "recibos"));
      if (safeLocal.startsWith(receiptsRoot)) {
        pdfBuffer = await readFile(safeLocal).catch(() => null);
      }
    }

    if (!pdfBuffer) return res.status(404).json({ error: "Arquivo PDF indisponível." });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${filename.replace(/"/g, "")}"`);
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    return sendError(res, error);
  }
}
