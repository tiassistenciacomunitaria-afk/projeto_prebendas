import PDFDocument from "pdfkit";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTables, getClient } from "./_db.js";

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

async function uploadPdfToR2(key, buffer) {
  await getR2Client().send(new PutObjectCommand({
    Bucket: String(process.env.R2_BUCKET || "").trim(),
    Key: String(key).replace(/\\/g, "/").replace(/^\/+/, ""),
    Body: buffer,
    ContentType: "application/pdf",
  }));
}

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const months = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];

function monthLabel(value) {
  const raw = String(value ?? "").trim();
  const numeric = Number(raw);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) return months[numeric - 1];
  const matching = months.find((month) => month.toLocaleLowerCase("pt-BR") === raw.toLocaleLowerCase("pt-BR"));
  if (matching) return matching;
  return raw ? raw.charAt(0).toLocaleUpperCase("pt-BR") + raw.slice(1) : "Competencia";
}

function safeFilename(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function formatCpf(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 11 ? digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4") : String(value ?? "");
}

function formatPis(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 11 ? digits.replace(/(\d{3})(\d{5})(\d{2})(\d{1})/, "$1.$2.$3-$4") : String(value ?? "").trim();
}

function formatMoney(value) {
  return Number(value || 0).toLocaleString("pt-BR", { style:"currency", currency:"BRL" });
}

function formatDate(value) {
  if (!value) return "________________";
  const text = String(value).slice(0, 10);
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : text;
}

function writeReceipt(row, outputPath, month, year) {
  return new Promise((resolve, reject) => {
    const document = new PDFDocument({
      size: "A4",
      margins: { top: 44, bottom: 44, left: 42, right: 42 },
      info: { Title: "Recibo de Prebenda Pastoral", Author: "Comunidade Católica Shalom" },
    });
    const chunks = [];
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    document.on("data", (chunk) => chunks.push(chunk));
    document.once("error", fail);
    document.once("end", () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });

    const left = 42;
    const W = 511.28; // A4 width (595.28) - 2*42
    const mid = left + W / 2;
    const strokeBox = (x, y, w, h, lw = 1.6) => document.rect(x, y, w, h).lineWidth(lw).strokeColor("#000000").stroke();
    const hLine = (y, lw = 1.0) => document.moveTo(left, y).lineTo(left + W, y).lineWidth(lw).strokeColor("#000000").stroke();
    const vLine = (x, y1, y2, lw = 1.0) => document.moveTo(x, y1).lineTo(x, y2).lineWidth(lw).strokeColor("#000000").stroke();

    const missao = row.nome_missao || row.local_casa || "";
    const sustento = Number(row.valor_sustento || 0);
    const despMed = Number(row.despesas_medicas || 0);
    const inss = Number(row.inss || 0);
    const outros = Number(row.valor_ferias_outros || 0);
    const irrf = Number(row.irrf || 0);
    const totalProventos = sustento + despMed + inss + outros;
    const totalDescontos = despMed + inss + irrf;
    const liquido = sustento + outros - irrf;

    let y = 52;

    // 1. Cabeçalho: RECIBO DE PREBENDA / Referência
    strokeBox(left, y, W, 50, 1.8);
    document.font("Helvetica-Bold").fontSize(17).fillColor("#000000")
      .text("RECIBO DE PREBENDA", left, y + 7, { width: W, align: "center", lineBreak: false });
    hLine(y + 30, 1.2);
    document.font("Helvetica-Bold").fontSize(10.5).fillColor("#000000")
      .text(`Referência: `, left, y + 35, { width: W / 2 - 2, align: "right", lineBreak: false });
    document.font("Helvetica").fontSize(10.5).fillColor("#000000")
      .text(`${month}/${year}`, left + W / 2 + 2, y + 35, { width: W / 2 - 2, align: "left", lineBreak: false });
    y += 74;

    // 2. FONTE PAGADORA
    strokeBox(left, y, W, 52, 1.8);
    document.font("Helvetica-Bold").fontSize(15).fillColor("#000000")
      .text("FONTE PAGADORA", left, y + 7, { width: W, align: "center", lineBreak: false });
    hLine(y + 30, 1.2);
    vLine(mid, y + 30, y + 52, 1.0);
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text("Nome: ", left + 8, y + 36, { continued: true }).font("Helvetica").text("Comunidade Católica Shalom");
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text("CNPJ: ", mid + 8, y + 36, { continued: true }).font("Helvetica").text("07.044.456/0001-00");
    y += 76;

    // 3. BENEFICIÁRIO
    strokeBox(left, y, W, 72, 1.8);
    document.font("Helvetica-Bold").fontSize(15).fillColor("#000000")
      .text("BENEFICIÁRIO", left, y + 7, { width: W, align: "center", lineBreak: false });
    hLine(y + 30, 1.2);
    vLine(mid, y + 30, y + 72, 1.0);
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text("NOME: ", left + 8, y + 37, { continued: true, width: W / 2 - 16 }).font("Helvetica").text(String(row.nome || ""));
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text("CPF: ", left + 8, y + 53, { continued: true }).font("Helvetica").text(formatCpf(row.cpf));
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text("LOCAL: ", mid + 8, y + 37, { continued: true, width: W / 2 - 16 }).font("Helvetica").text(missao);
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text("Insc. PIS/PASEP/NIT: ", mid + 8, y + 53, { continued: true }).font("Helvetica").text(formatPis(row.pis_nit));
    y += 108;

    // 4. DISCRIMINAÇÃO DE VALORES
    const discH = 166;
    strokeBox(left, y, W, discH, 1.8);
    document.font("Helvetica-Bold").fontSize(15).fillColor("#000000")
      .text("DISCRIMINAÇÃO DE VALORES", left, y + 7, { width: W, align: "center", lineBreak: false });
    hLine(y + 30, 1.2);
    document.font("Helvetica-Bold").fontSize(11).fillColor("#000000")
      .text("Provento", left, y + 36, { width: W / 2, align: "center", lineBreak: false })
      .text("Descontos", mid, y + 36, { width: W / 2, align: "center", lineBreak: false });
    hLine(y + 54, 1.2);
    vLine(mid, y + 30, y + 144, 1.0);

    // Coluna Provento
    document.font("Helvetica").fontSize(10).fillColor("#000000")
      .text(`Sustento Pastoral: ${formatMoney(sustento)}`, left + 8, y + 64, { width: W / 2 - 16, lineBreak: false })
      .text(`Despesas Médicas: ${formatMoney(despMed)}`, left + 8, y + 79, { width: W / 2 - 16, lineBreak: false })
      .text(`INSS Cont. Individual 11%: ${formatMoney(inss)}`, left + 8, y + 94, { width: W / 2 - 16, lineBreak: false })
      .text(`Outros: ${formatMoney(outros)}`, left + 8, y + 109, { width: W / 2 - 16, lineBreak: false });

    // Coluna Descontos
    document.font("Helvetica").fontSize(10).fillColor("#000000")
      .text(`Despesas Médicas a repassar: ${formatMoney(despMed)}`, mid + 8, y + 76, { width: W / 2 - 16, lineBreak: false })
      .text(`INSS a Repassar: ${formatMoney(inss)}`, mid + 8, y + 91, { width: W / 2 - 16, lineBreak: false });
    if (irrf > 0) {
      document.font("Helvetica").fontSize(10).fillColor("#000000")
        .text(`IRRF: ${formatMoney(irrf)}`, mid + 8, y + 106, { width: W / 2 - 16, lineBreak: false });
    }

    // Linha de totais
    hLine(y + 124, 1.0);
    document.font("Helvetica-Bold").fontSize(10).fillColor("#000000")
      .text(`TOTAL: ${formatMoney(totalProventos)}`, left + 8, y + 130, { width: W / 2 - 16, lineBreak: false })
      .text(`TOTAL: ${formatMoney(totalDescontos)}`, mid + 8, y + 130, { width: W / 2 - 16, lineBreak: false });

    // Valor líquido a receber
    hLine(y + 144, 1.2);
    document.font("Helvetica-Bold").fontSize(10.5).fillColor("#000000")
      .text(`Valor líquido a receber: ${formatMoney(liquido)}`, left, y + 150, { width: W - 10, align: "right", lineBreak: false });
    y += discH + 28;

    // 5. QUITAÇÃO
    strokeBox(left, y, W, 128, 1.8);
    document.font("Helvetica-Bold").fontSize(15).fillColor("#000000")
      .text("QUITAÇÃO", left, y + 7, { width: W, align: "center", lineBreak: false });
    hLine(y + 30, 1.2);
    vLine(mid, y + 30, y + 52, 1.0);
    document.font("Helvetica").fontSize(10).fillColor("#000000")
      .text(`LOCAL: ${missao}`, left + 8, y + 36, { width: W / 2 - 16, lineBreak: false })
      .text(`Data: ${formatDate(row.data_recibo)}`, mid + 8, y + 36, { width: W / 2 - 16, lineBreak: false });
    hLine(y + 52, 1.2);

    // Linha de assinatura
    document.moveTo(left + 12, y + 90).lineTo(left + W - 12, y + 90).lineWidth(0.9).strokeColor("#000000").stroke();
    document.font("Helvetica").fontSize(10).fillColor("#000000")
      .text("Assinatura", left, y + 95, { width: W, align: "center", lineBreak: false })
      .text(String(row.email_principal || ""), left, y + 109, { width: W, align: "center", lineBreak: false });

    document.end();
  });
}

export async function generateReceiptPdfs(requestedCompetencyId = null, requestedPrebendaId = null) {
  await ensureTables();
  const db = getClient();
  let competencyId = requestedCompetencyId ? Number(requestedCompetencyId) : null;
  const prebendaId = requestedPrebendaId ? Number(requestedPrebendaId) : null;
  if (!competencyId && prebendaId) {
    const pRow = await db.execute({ sql: "SELECT competencia_id FROM prebendas_mensais WHERE id = ? LIMIT 1", args: [prebendaId] });
    competencyId = pRow.rows.length ? Number(pRow.rows[0].competencia_id) : null;
  }
  if (!competencyId) {
    const latest = await db.execute("SELECT id FROM competencias ORDER BY ano DESC, id DESC LIMIT 1");
    competencyId = latest.rows.length ? Number(latest.rows[0].id) : null;
  }
  if (!competencyId) return { competencia_id:null, generated:0, errors:[] };

  const competencyResult = await db.execute({ sql:"SELECT id, mes, ano, data_recibo FROM competencias WHERE id = ?", args:[competencyId] });
  const competency = competencyResult.rows[0];
  if (!competency) throw new Error("Competência não encontrada.");
  const items = await db.execute({
    sql:`SELECT p.id, p.competencia_id, p.valor_sustento, p.valor_ferias_outros, p.inss, p.despesas_medicas, p.irrf, p.caminho_pdf, c.data_recibo,
      m.nome, m.cpf, m.pis_nit, m.email_principal, mi.nome_missao, mi.local_casa
      FROM prebendas_mensais p JOIN missionarios m ON m.id = p.missionario_id
      LEFT JOIN missoes mi ON mi.id = m.missao_id JOIN competencias c ON c.id = p.competencia_id
      WHERE ${prebendaId ? "p.id = ?" : "p.competencia_id = ?"} ORDER BY p.ordem_linha ASC, p.id ASC`,
    args:[prebendaId || competencyId],
  });
  if (!items.rows.length) return { competencia_id:competencyId, generated:0, errors:[] };

  const month = monthLabel(competency.mes);
  const year = Number(competency.ano);
  const folder = `${safeFilename(month)}-${year}`;
  const useR2 = r2Configured();
  const isVercel = Boolean(process.env.VERCEL);
  const outputDirectory = join(projectRoot, "recibos", folder);
  if (!isVercel) await mkdir(outputDirectory, { recursive:true });
  let generated = 0;
  const errors = [];
  const dbUpdates = [];
  const BATCH_SIZE = 10;
  for (let i = 0; i < items.rows.length; i += BATCH_SIZE) {
    const chunk = items.rows.slice(i, i + BATCH_SIZE);
    await Promise.all(chunk.map(async (row) => {
      const filename = `${safeFilename(row.nome)}_${safeFilename(month)}-${year}.pdf`;
      const outputPath = join(outputDirectory, filename);
      const relativePath = `recibos/${folder}/${filename}`;
      try {
        const pdfBuffer = await writeReceipt({ ...row, data_recibo:row.data_recibo || competency.data_recibo }, outputPath, month, year);
        if (useR2) await uploadPdfToR2(relativePath, pdfBuffer);
        if (!isVercel) await writeFile(outputPath, pdfBuffer);
        dbUpdates.push({ sql:"UPDATE prebendas_mensais SET caminho_pdf = ? WHERE id = ?", args:[relativePath, Number(row.id)] });
        generated += 1;
      } catch {
        errors.push({ id:Number(row.id), error:"Não foi possível gerar ou registrar o PDF." });
      }
    }));
  }
  for (let i = 0; i < dbUpdates.length; i += 100) {
    await db.batch(dbUpdates.slice(i, i + 100), "write");
  }
  return { competencia_id:competencyId, prebenda_id:prebendaId, generated, errors };
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const size = data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + size;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}

async function readStreamToBuffer(body) {
  if (typeof body?.transformToByteArray === "function") return Buffer.from(await body.transformToByteArray());
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function buildCompetencyZipBuffer(requestedCompetencyId) {
  await ensureTables();
  const db = getClient();
  const competencyId = Number(requestedCompetencyId);
  if (!Number.isSafeInteger(competencyId) || competencyId < 1) throw new Error("competencia_id inválido.");
  const compRes = await db.execute({ sql: "SELECT id, mes, ano FROM competencias WHERE id = ?", args: [competencyId] });
  if (!compRes.rows.length) throw new Error("Competência não encontrada.");
  const comp = compRes.rows[0];
  const month = monthLabel(comp.mes);
  const year = Number(comp.ano);
  const items = await db.execute({
    sql: "SELECT id, caminho_pdf FROM prebendas_mensais WHERE competencia_id = ? AND caminho_pdf IS NOT NULL AND caminho_pdf != '' ORDER BY ordem_linha ASC, id ASC",
    args: [competencyId],
  });
  if (!items.rows.length) throw new Error("Nenhum PDF gerado para esta competência.");
  const useR2 = r2Configured();
  const entries = [];
  const usedNames = new Set();
  for (let i = 0; i < items.rows.length; i += 10) {
    const chunk = items.rows.slice(i, i + 10);
    await Promise.all(chunk.map(async (row) => {
      const key = String(row.caminho_pdf || "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!key.startsWith("recibos/") || key.includes("..")) return;
      let buf = null;
      if (useR2) {
        try {
          const obj = await getR2Client().send(new GetObjectCommand({ Bucket: String(process.env.R2_BUCKET || "").trim(), Key: key }));
          buf = await readStreamToBuffer(obj.Body);
        } catch { buf = null; }
      }
      if (!buf && !process.env.VERCEL) {
        buf = await readFile(join(projectRoot, key)).catch(() => null);
      }
      if (!buf) return;
      let name = key.split("/").pop() || `recibo-${row.id}.pdf`;
      if (usedNames.has(name)) name = `${row.id}_${name}`;
      usedNames.add(name);
      entries.push({ name, data: buf });
    }));
  }
  if (!entries.length) throw new Error("Não foi possível carregar os PDFs para o ZIP.");
  return { filename: `recibos-${safeFilename(month)}-${year}.zip`, buffer: buildZipBuffer(entries), total: entries.length };
}
