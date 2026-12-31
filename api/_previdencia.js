import PDFDocument from "pdfkit";

export const DEFAULT_VALOR_UNITARIO = 195.0;
export const DEFAULT_DIA_VENCIMENTO = 20;
export const DEFAULT_EMAIL_CONTATO = "administrativocomunitaria@comshalom.org";
export const VALID_STATUS = ["PENDENTE", "ENVIADO", "COMPROVANTE_RECEBIDO", "PAGO", "VENCIDO"];

const MESES_PT = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
];

export function mesNomePT(competencia) {
  const norm = normalizeCompetencia(competencia);
  if (!norm) return String(competencia || "");
  const [mm] = norm.split("/");
  return MESES_PT[Number(mm) - 1] || norm;
}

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

function formatMoneyPlain(value) {
  return Number(value || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatDateBR(value) {
  if (!value) return "—";
  const m = String(value).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(value);
}

// Layout no padrão Conta Azul (referência Venda 1508 enviada pelo usuário)
export function generateCobrancaPdfBuffer({ cobranca, missao, grupoNome, emailContato }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 28, bottom: 28, left: 20, right: 20 },
      info: {
        Title: `Cobrança Previdência ${cobranca.codigo_referencia}`,
        Author: "COMUNIDADE CATOLICA SHALOM",
      },
    });
    const chunks = [];
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    doc.on("data", (c) => chunks.push(c));
    doc.once("error", fail);
    doc.once("end", () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });

    const pageW = 595.28;
    const left = 18;
    const right = pageW - 18;
    const W = right - left;
    const contact = emailContato || DEFAULT_EMAIL_CONTATO;
    const emissao = formatDateBR(new Date().toISOString().slice(0, 10));
    const venc = formatDateBR(cobranca.data_vencimento);
    const missaoLabel = String(missao.nome || `Missão #${missao.id}`).toUpperCase();
    const missaoEmail = String(missao.email_cobranca || "").trim();
    const qtd = Number(cobranca.qtd_missionarios || 0);
    const valorTotalPlain = formatMoneyPlain(cobranca.valor_total);

    // Top row: emission date (left) and reference code (right)
    let y = 30;
    doc.font("Helvetica").fontSize(9).fillColor("#6b7280")
      .text(emissao, left, y, { width: 150, lineBreak: false });
    doc.font("Helvetica").fontSize(11).fillColor("#374151")
      .text(`${cobranca.codigo_referencia}`, right - 220, y - 2, { width: 220, align: "right", lineBreak: false });
    y += 18;

    // Top thick black divider
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1.5).strokeColor("#111827").stroke();
    y += 14;

    // Logo placeholder square (matches Conta Azul box)
    doc.rect(left, y, 68, 68).lineWidth(0.8).strokeColor("#4b5563").stroke();
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#374151")
      .text("SHALOM", left + 4, y + 29, { width: 60, align: "center", lineBreak: false });

    // Institutional info center
    const ix = left + 80;
    doc.font("Helvetica-Bold").fontSize(10.5).fillColor("#111827")
      .text("COMUNIDADE CATOLICA SHALOM", ix, y, { width: 310, lineBreak: false });
    doc.font("Helvetica").fontSize(9).fillColor("#111827")
      .text("MARIA TOMAZIA, 72 - ALDEOTA - Fortaleza - CE - CEP: 60150-170", ix, y + 14, { width: 290 });
    doc.font("Helvetica").fontSize(9).fillColor("#6b7280")
      .text("Previdência Brasil", ix, y + 40, { width: 290, lineBreak: false });
    doc.font("Helvetica").fontSize(8.5).fillColor("#6b7280")
      .text("CNPJ: 07.044.456/0001-00", ix, y + 54, { width: 290, lineBreak: false });

    // Contact right
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#111827")
      .text("(85) 3261-3718", right - 185, y + 2, { width: 185, align: "right", lineBreak: false });
    doc.font("Helvetica").fontSize(8.5).fillColor("#111827")
      .text(contact, right - 220, y + 28, { width: 220, align: "right", lineBreak: false });

    y += 88;

    // Mission box
    doc.rect(left, y, W, 56).lineWidth(0.7).strokeColor("#9ca3af").stroke();
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#111827")
      .text(missaoLabel, left + 10, y + 10, { width: 340, lineBreak: false });
    if (missaoEmail) {
      doc.font("Helvetica").fontSize(8.5).fillColor("#111827")
        .text(missaoEmail, right - 240, y + 22, { width: 230, align: "right", lineBreak: false });
    }
    doc.font("Helvetica").fontSize(9).fillColor("#374151")
      .text(grupoNome ? `Grupo: ${grupoNome}` : "Previdência Brasil", left + 10, y + 36, { width: 300, lineBreak: false });

    y += 74;

    // Items table header (Conta Azul exact columns)
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1.2).strokeColor("#111827").stroke();
    y += 6;
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111827")
      .text("Qt.", left + 6, y, { width: 42, align: "center", lineBreak: false })
      .text("Produto/Serviço", left + 56, y, { width: 150, lineBreak: false })
      .text("Detalhe do item", left + 210, y, { width: 180, lineBreak: false })
      .text("Valor unitário", right - 155, y, { width: 75, align: "right", lineBreak: false })
      .text("Subtotal", right - 72, y, { width: 66, align: "right", lineBreak: false });
    y += 16;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.7).strokeColor("#111827").stroke();
    y += 8;

    // Item row
    doc.font("Helvetica").fontSize(9).fillColor("#111827")
      .text("1", left + 6, y, { width: 42, align: "center", lineBreak: false })
      .text("Previdência", left + 56, y, { width: 150, lineBreak: false })
      .text("", left + 210, y, { width: 180, lineBreak: false })
      .text(valorTotalPlain, right - 155, y, { width: 75, align: "right", lineBreak: false })
      .text(valorTotalPlain, right - 72, y, { width: 66, align: "right", lineBreak: false });
    y += 18;

    // Total line
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor("#d1d5db").stroke();
    y += 6;
    doc.font("Helvetica").fontSize(9).fillColor("#6b7280")
      .text("Total", right - 155, y, { width: 75, align: "right", lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#111827")
      .text(valorTotalPlain, right - 72, y, { width: 66, align: "right", lineBreak: false });
    y += 16;

    // Valor líquido line
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1.2).strokeColor("#111827").stroke();
    y += 8;
    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#111827")
      .text("Valor líquido", right - 180, y, { width: 100, align: "right", lineBreak: false })
      .text(valorTotalPlain, right - 72, y, { width: 66, align: "right", lineBreak: false });
    y += 22;

    // Condição de pagamento
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111827")
      .text("Condição de pagamento:", left, y, { lineBreak: false });
    y += 20;
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111827")
      .text("Nº", left + 8, y, { width: 24, lineBreak: false })
      .text("Vencimento", left + 40, y, { width: 90, lineBreak: false })
      .text("Valor (R$)", left + 132, y, { width: 70, lineBreak: false })
      .text("Observações", left + 206, y, { width: 240, lineBreak: false });
    y += 18;
    doc.font("Helvetica").fontSize(9).fillColor("#6b7280")
      .text("1", left + 8, y, { width: 24, lineBreak: false })
      .text(venc, left + 40, y, { width: 90, lineBreak: false })
      .text(valorTotalPlain, left + 132, y, { width: 70, lineBreak: false })
      .text(String(cobranca.codigo_referencia), left + 206, y, { width: 240, lineBreak: false });
    y += 22;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.6).strokeColor("#d1d5db").stroke();
    y += 16;

    // Forma de pagamento
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111827")
      .text("Forma de pagamento:", left, y, { lineBreak: false });
    y += 14;
    doc.font("Helvetica").fontSize(9).fillColor("#111827")
      .text(`VALOR DA PREVIDENCIA SOCIAL REF. A ${qtd} MISSIONÁRIOS CONSAGRADOS.`, left, y, { width: W });
    y += 34;

    if (cobranca.link_fatura) {
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#111827")
        .text("Link da fatura:", left, y, { lineBreak: false });
      y += 12;
      doc.font("Helvetica").fontSize(8.5).fillColor("#1d4ed8")
        .text(String(cobranca.link_fatura), left, y, { width: W, link: String(cobranca.link_fatura) });
      y += 24;
    }

    // Footer thick black divider
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1.5).strokeColor("#111827").stroke();

    // Bottom pagination
    doc.moveTo(left, 800).lineTo(right, 800).lineWidth(0.6).strokeColor("#111827").stroke();
    doc.font("Helvetica").fontSize(8).fillColor("#374151")
      .text("Página 1 de 1", right - 80, 806, { width: 80, align: "right", lineBreak: false });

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
