#!/usr/bin/env python3
"""Exporta a sessao autenticada do Clicksign e envia direto para o Cloudflare R2 (e salva copia local)."""

from __future__ import annotations

import json
import os
from pathlib import Path

from dotenv import load_dotenv
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUTPUT_PATH = ROOT / "storage_state_clicksign.json"
DEFAULT_SESSION_KEY = "sessao/clicksign_storage_state.json"


def r2_configured() -> bool:
    return all(
        (os.getenv(name) or "").strip()
        for name in ("R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")
    )


def upload_to_r2(payload: dict) -> bool:
    if not r2_configured():
        print("\n[AVISO] Variáveis R2_* não encontradas no .env — envio automático para o R2 pulado.")
        return False
    import boto3
    from botocore.config import Config

    client = boto3.client(
        "s3",
        endpoint_url=(os.getenv("R2_ENDPOINT") or "").strip(),
        aws_access_key_id=(os.getenv("R2_ACCESS_KEY_ID") or "").strip(),
        aws_secret_access_key=(os.getenv("R2_SECRET_ACCESS_KEY") or "").strip(),
        region_name="auto",
        config=Config(signature_version="s3v4"),
    )
    bucket = (os.getenv("R2_BUCKET") or "").strip()
    key = (os.getenv("CLICKSIGN_R2_SESSION_KEY") or DEFAULT_SESSION_KEY).strip()
    client.put_object(
        Bucket=bucket,
        Key=key,
        Body=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        ContentType="application/json",
    )
    print(f"\n[OK] Sessão enviada automaticamente para o Cloudflare R2 ({key}).")
    return True


def main() -> None:
    load_dotenv(ROOT / ".env")
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=False)
        context = browser.new_context(viewport={"width": 1366, "height": 900})
        page = context.new_page()
        page.goto("https://app.clicksign.com/signin", wait_until="domcontentloaded")
        print("\nFaça login manualmente na Clicksign (resolva 2FA/CAPTCHA se aparecer).")
        input("Quando já estiver dentro do painel, pressione ENTER aqui para salvar e enviar a sessão... ")
        raw_state = context.storage_state()
        browser.close()

    filtered = {
        "cookies": [c for c in raw_state.get("cookies", []) if "clicksign" in str(c.get("domain", "")).lower()],
        "origins": [],
    }
    if not filtered["cookies"]:
        print("\n[ERRO] Nenhum cookie da Clicksign encontrado. Verifique se o login foi concluído antes de apertar ENTER.")
        raise SystemExit(1)

    OUTPUT_PATH.write_text(json.dumps(filtered, separators=(",", ":")), encoding="utf-8")
    print(f"\n[OK] Sessão local salva em: {OUTPUT_PATH} ({len(filtered['cookies'])} cookie(s) Clicksign).")

    sent = upload_to_r2(filtered)
    if sent:
        print("Pronto! O GitHub Actions já vai usar esta nova sessão na próxima execução (não precisa mexer no GitHub).")
        print("Você já pode fechar este terminal e até desligar o PC.")
    else:
        print("Você pode subir o arquivo storage_state_clicksign.json pelo botão 'Atualizar sessão' no painel da Vercel.")


if __name__ == "__main__":
    main()
