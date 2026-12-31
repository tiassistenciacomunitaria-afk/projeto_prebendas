import PDFDocument from "pdfkit";

export const DEFAULT_VALOR_UNITARIO = 195.0;
export const DEFAULT_DIA_VENCIMENTO = 20;
export const DEFAULT_EMAIL_CONTATO = "administrativocomunitaria@comshalom.org";
export const VALID_STATUS = ["PENDENTE", "ENVIADO", "COMPROVANTE_RECEBIDO", "PAGO", "VENCIDO"];

export function normalizeCompetencia(value) {
  const raw = String(value || "").trim();
  const mmYyyy = raw.match(/^(\d{1,2})\/(\d{4})$/);
  if (mmYyyy) {
    const mm = Number(mmYyyy[1]);
    if (mm >= 1 && mm <= 12) return `${String(mm).padStart(2, "0")}/${mmYyyy[2]}`;
  }
  const yyyyMm = raw.match(/^(\d{4})-(\d{1,2})$/);
  if (yyyyMm) {
    const mm = Number(yyyyMm[2]);
    if (mm >= 1 && mm <= 12) return `${String(mm).padStart(2, "0")}/${yyyyMm[1]}`;
  }
  return null;
}

export function buildCodigoReferencia(competencia, missaoId) {
  const norm = normalizeCompetencia(competencia);
  if (!norm) throw new Error("Competência inválida.");
  const [mm, yyyy] = norm.split("/");
  return `PREV-${yyyy}-${mm}-M${Number(missaoId)}`;
}

export function buildDataVencimento(competencia, dia) {
  const norm = normalizeCompetencia(competencia);
  if (!norm) throw new Error("Competência inválida.");
  const [mm, yyyy] = norm.split("/");
  const month = Number(mm);
  const year = Number(yyyy);
  const lastDay = new Date(year, month, 0).getDate();
  const safeDay = Math.min(Math.max(Number(dia) || DEFAULT_DIA_VENCIMENTO, 1), lastDay);
  return `${yyyy}-${mm}-${String(safeDay).padStart(2, "0")}`;
}

export function formatMoneyBR(value) {
  return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function formatDateBR(value) {
  if (!value) return "—";
  const m = String(value).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(value);
}

export function generateCobrancaPdfBuffer({ cobranca, missao, grupoNome, emailContato }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 48, bottom: 48, left: 50, right: 50 },
      info: {
        Title: `Cobrança Previdência ${cobranca.codigo_referencia}`,
        Author: "Comunidade Católica Shalom - Previdência Brasil",
      },
    });
    const chunks = [];
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    doc.on("data", (c) => chunks.push(c));
    doc.once("error", fail);
    doc.once("end", () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });

    const W = 495;
    let y = 48;

    // Header institutional band
    doc.roundedRect(50, y, W, 68, 6).fill("#0f294a");
    doc.font("Helvetica-Bold").fontSize(15).fillColor("#ffffff")
      .text("COMUNIDADE CATÓLICA SHALOM", 68, y + 16, { width: 320, lineBreak: false });
    doc.font("Helvetica").fontSize(10).fillColor("#cbd5e1")
      .text("Previdência Brasil · Cobrança Mensal", 68, y + 38, { width: 320, lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#93c5fd")
      .text(cobranca.codigo_referencia, 360, y + 26, { width: 170, align: "right", lineBreak: false });
    y += 90;

    // Info row (Mission, Emission, Due date)
    const emissao = formatDateBR(new Date().toISOString().slice(0, 10));
    const venc = formatDateBR(cobranca.data_vencimento);
    const missaoLabel = missao.nome || missao.nome_missao || missao.local_casa || `Missão #${missao.id}`;

    doc.roundedRect(50, y, W, 74, 6).fillAndStroke("#f8fafc", "#e2e8f0");
    doc.font("Helvetica-Bold").fontSize(8).fillColor("#64748b").text("MISSÃO / SETOR", 66, y + 12, { lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(12).fillColor("#0f172a").text(missaoLabel, 66, y + 25, { width: 260, lineBreak: false });
    doc.font("Helvetica").fontSize(9).fillColor("#475569").text(`Grupo: ${grupoNome || "Diaconia"}`, 66, y + 46, { lineBreak: false });

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#64748b").text("EMISSÃO", 340, y + 12, { width: 85, lineBreak: false });
    doc.font("Helvetica").fontSize(10).fillColor("#0f172a").text(emissao, 340, y + 25, { width: 85, lineBreak: false });

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#64748b").text("VENCIMENTO", 435, y + 12, { width: 95, lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1d4ed8").text(venc, 435, y + 25, { width: 95, lineBreak: false });

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#64748b").text("COMPETÊNCIA", 340, y + 44, { width: 95, lineBreak: false });
    doc.font("Helvetica").fontSize(9).fillColor("#0f172a").text(String(cobranca.competencia), 340, y + 55, { width: 95, lineBreak: false });
    y += 96;

    // Description table (Conta Azul style)
    doc.rect(50, y, W, 28).fill("#e2e8f0");
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#1e293b")
      .text("DESCRIÇÃO", 62, y + 9, { width: 245, lineBreak: false })
      .text("QTD.", 310, y + 9, { width: 45, align: "center", lineBreak: false })
      .text("UNITÁRIO", 360, y + 9, { width: 80, align: "right", lineBreak: false })
      .text("SUBTOTAL", 448, y + 9, { width: 85, align: "right", lineBreak: false });
    y += 28;

    const descricao = `VALOR DA PREVIDÊNCIA SOCIAL REF. A ${Number(cobranca.qtd_missionarios || 0)} MISSIONÁRIOS CONSAGRADOS.`;
    doc.rect(50, y, W, 56).strokeColor("#e2e8f0").stroke();
    doc.font("Helvetica").fontSize(9.5).fillColor("#0f172a")
      .text(descricao, 62, y + 14, { width: 245 })
      .text(String(cobranca.qtd_missionarios || 0), 310, y + 18, { width: 45, align: "center", lineBreak: false })
      .text(formatMoneyBR(cobranca.valor_unitario), 360, y + 18, { width: 80, align: "right", lineBreak: false })
      .text(formatMoneyBR(cobranca.valor_total), 448, y + 18, { width: 85, align: "right", lineBreak: false });
    y += 72;

    // Total box
    doc.roundedRect(295, y, 250, 48, 6).fillAndStroke("#eff6ff", "#bfdbfe");
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#1e3a8a")
      .text("VALOR TOTAL", 312, y + 17, { width: 100, lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#0f294a")
      .text(formatMoneyBR(cobranca.valor_total), 410, y + 14, { width: 120, align: "right", lineBreak: false });
    y += 70;

    if (cobranca.link_fatura) {
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#1e293b").text("Link da fatura / pagamento:", 50, y, { lineBreak: false });
      y += 14;
      doc.font("Helvetica").fontSize(9).fillColor("#1d4ed8").text(String(cobranca.link_fatura), 50, y, { width: W, link: String(cobranca.link_fatura) });
      y += 26;
    }

    doc.moveTo(50, y).lineTo(545, y).lineWidth(0.7).strokeColor("#cbd5e1").stroke();
    y += 16;
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#334155")
      .text("Dúvidas ou envio de comprovante:", 50, y, { lineBreak: false });
    y += 14;
    doc.font("Helvetica").fontSize(9).fillColor("#475569")
      .text(`Responda este e-mail mantendo o código ${cobranca.codigo_referencia} no assunto ou contate: ${emailContato || DEFAULT_EMAIL_CONTATO}`, 50, y, { width: W });
    y += 30;
    doc.font("Helvetica").fontSize(8).fillColor("#94a3b8")
      .text("Documento gerado automaticamente pelo Sistema de Gestão de Prebendas · Comunidade Católica Shalom.", 50, y, { width: W, align: "center" });

    doc.end();
  });
}

export async function enviarEmailAppsScript({ to, subject, body, htmlBody, pdfBuffer, pdfFilename }) {
  const url = (process.env.APPS_SCRIPT_EMAIL_URL || "").trim();
  const token = (process.env.PREVIDENCIA_WEBHOOK_TOKEN || "").trim();
  if (!url) throw new Error("APPS_SCRIPT_EMAIL_URL não configurada no ambiente.");
  if (!token) throw new Error("PREVIDENCIA_WEBHOOK_TOKEN não configurado no ambiente.");

  const payload = {
    token,
    to: String(to || "").trim(),
    subject: String(subject || ""),
    body: String(body || ""),
    htmlBody: htmlBody ? String(htmlBody) : undefined,
    pdfBase64: pdfBuffer ? pdfBuffer.toString("base64") : undefined,
    pdfFilename: pdfFilename || undefined,
  };

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "follow",
  });

  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  if (!response.ok || json.ok === false) {
    throw new Error(json.error || `Falha ao enviar via Google Apps Script (HTTP ${response.status}).`);
  }
  return json;
}
