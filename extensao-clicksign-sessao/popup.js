const DEFAULT_PANEL_URL = "https://projeto-prebendas.vercel.app";

const panelUrlInput = document.getElementById("panelUrl");
const sendBtn = document.getElementById("sendBtn");
const statusBox = document.getElementById("status");

function setStatus(msg, ok = true) {
  statusBox.textContent = msg;
  statusBox.className = ok ? "ok" : "err";
}

function mapSameSite(value) {
  const v = String(value || "").toLowerCase();
  if (v === "no_restriction") return "None";
  if (v === "strict") return "Strict";
  return "Lax";
}

function toPlaywrightCookie(c) {
  const domain = String(c.domain || "");
  const out = {
    name: c.name,
    value: c.value,
    domain,
    path: c.path || "/",
    expires: c.expirationDate ? Number(c.expirationDate) : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: mapSameSite(c.sameSite),
  };
  return out;
}

chrome.storage.local.get(["panelUrl"], (res) => {
  panelUrlInput.value = res.panelUrl || DEFAULT_PANEL_URL;
});

sendBtn.addEventListener("click", async () => {
  const rawUrl = (panelUrlInput.value || "").trim().replace(/\/+$/, "");
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    setStatus("Informe uma URL válida do painel (ex.: https://projeto-prebendas.vercel.app).", false);
    return;
  }

  chrome.storage.local.set({ panelUrl: rawUrl });
  sendBtn.disabled = true;
  sendBtn.textContent = "Enviando...";
  statusBox.style.display = "none";

  try {
    const cookies = await chrome.cookies.getAll({ domain: "clicksign.com" });
    if (!cookies || !cookies.length) {
      throw new Error("Nenhum cookie da Clicksign encontrado. Faça login em app.clicksign.com neste Chrome primeiro.");
    }

    const storageState = {
      cookies: cookies.map(toPlaywrightCookie),
      origins: [],
    };

    const resp = await fetch(`${rawUrl}/api/controle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "upload_sessao_clicksign",
        storage_state: storageState,
      }),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Erro ao enviar (HTTP ${resp.status}).`);
    }

    setStatus(`Pronto! ${data.cookies_salvos || cookies.length} cookie(s) enviados para o Cloudflare R2. Os robôs já vão usar esta sessão.`, true);
  } catch (err) {
    setStatus(err?.message || "Falha ao enviar a sessão.", false);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = "Enviar sessão para o painel";
  }
});
