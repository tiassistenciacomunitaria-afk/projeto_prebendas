import "dotenv/config";
import alertasHandler from "../api/previdencia/alertas.js";

const dryRun = process.argv.includes("--dry-run");

const req = { method: "POST", body: { dry_run: dryRun }, query: {}, headers: {} };
const res = {
  statusCode: 200,
  setHeader() {},
  status(code) { this.statusCode = code; return this; },
  json(data) {
    console.log(`[alertas-previdencia] HTTP ${this.statusCode}`, JSON.stringify(data));
    if (this.statusCode >= 400) process.exit(1);
  },
};

alertasHandler(req, res).catch((err) => {
  console.error("[alertas-previdencia] Erro:", err?.message || err);
  process.exit(1);
});
