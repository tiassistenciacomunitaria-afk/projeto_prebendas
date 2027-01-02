#!/usr/bin/env python3
"""Local Clicksign UI worker. Logs contain counters and generic state only."""

from __future__ import annotations

import argparse
import base64
import csv
import io
import json
import os
import re
import sqlite3
import socket
import subprocess
import tempfile
import time
import traceback
import unicodedata
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from dotenv import load_dotenv
from playwright.sync_api import Locator, Page, Playwright, TimeoutError as PlaywrightTimeoutError, sync_playwright


ROOT = Path(__file__).resolve().parent
BASE_DIR = Path(__file__).resolve().parent
DB_PATH = ROOT / "local.db"
WORKER_LOCK_PATH = ROOT / ".worker.lock"
WORKER_LOG_PATH = ROOT / "worker.log"
DEFAULT_CDP_URL = "http://localhost:9222"
DEFAULT_CLICKSIGN_URL = "https://app.clicksign.com/signin"
DEFAULT_CLICKSIGN_ACCOUNT_ID = "63052"
MAX_ATTEMPTS = 3
POLL_SECONDS = 3

# Ordered semantic locators with CSS/XPath fallbacks for Clicksign UI revisions.
SELECTORS: dict[str, list[tuple[str, Any]]] = {
    "login_email": [
        ("label", re.compile(r"e-?mail|usu.rio", re.I)),
        ("placeholder", re.compile(r"e-?mail|usu.rio", re.I)),
        ("role", ("textbox", re.compile(r"e-?mail|usu.rio", re.I))),
        ("css", 'input[type="email"], input[name*="email" i], input[autocomplete="username"]'),
        ("xpath", '//input[contains(@placeholder,"mail") or contains(@name,"email")]'),
    ],
    "login_password": [
        ("css", 'input[type="password"], input[autocomplete="current-password"]'),
        ("xpath", '//input[@type="password"]'),
        ("label", re.compile(r"senha|password", re.I)),
        ("role", ("textbox", re.compile(r"senha|password", re.I))),
    ],
    "login_submit": [
        ("role", ("button", re.compile(r"^(entrar|acessar|login|sign in)$", re.I))),
        ("text", re.compile(r"^(entrar|acessar|login|sign in)$", re.I)),
        ("css", 'button[type="submit"], input[type="submit"]'),
        ("xpath", '//button[contains(.,"Entrar") or contains(.,"Acessar")]'),
    ],
    "login_continue": [
        ("role", ("button", re.compile(r"^(continuar|avançar|avancar|próximo|proximo|next)$", re.I))),
        ("text", re.compile(r"^(continuar|avançar|avancar|próximo|proximo|next)$", re.I)),
        ("css", 'button[data-testid*="continue" i], button[aria-label*="continuar" i]'),
    ],
    "login_access_password": [
        ("role", ("button", re.compile(r"^acessar com senha$", re.I))),
        ("text", re.compile(r"^acessar com senha$", re.I)),
        ("css", 'button[aria-label="Acessar com senha" i], button[data-testid*="password" i]'),
    ],
    "new_envelope": [
        ("role", ("button", re.compile(r"^\+?\s*adicionar documentos$", re.I))),
        ("text", re.compile(r"^\+?\s*adicionar documentos$", re.I)),
        ("css", 'button:has-text("Adicionar documentos")'),
        ("text", re.compile(r"adicionar documentos", re.I)),
        ("role", ("button", re.compile(r"novo envelope|novo documento|adicionar envelope", re.I))),
        ("text", re.compile(r"novo envelope|novo documento|adicionar envelope", re.I)),
        ("css", 'button[data-testid*="new" i], a[href*="envelope/new"]'),
        ("role", ("button", re.compile(r"^adicionar$", re.I))),
        ("xpath", '//button[contains(.,"Novo") and (contains(.,"envelope") or contains(.,"documento"))]'),
    ],
    "upload_file": [
        ("css", 'input[type="file"]'),
        ("xpath", '//input[@type="file"]'),
        ("text", re.compile(r"arraste e solte os documentos aqui", re.I)),
        ("label", re.compile(r"arquivo|documento|upload|anexar", re.I)),
        ("role", ("button", re.compile(r"adicionar arquivo|selecionar arquivo|upload", re.I))),
    ],
    "upload_trigger": [
        ("role", ("button", re.compile(r"clique aqui ou arraste os arquivos|arraste e solte os documentos aqui", re.I))),
        ("text", re.compile(r"clique aqui ou arraste os arquivos|arraste e solte os documentos aqui", re.I)),
        ("css", '[data-testid*="upload-area" i], [aria-label*="clique aqui ou arraste" i]'),
    ],
    "advance": [
        ("role", ("button", re.compile(r"^(avan.ar|continuar|pr.ximo|next)$", re.I))),
        ("text", re.compile(r"^(avan.ar|continuar|pr.ximo|next)$", re.I)),
        ("css", 'button[data-testid*="next" i], button[aria-label*="continuar" i]'),
        ("xpath", '//button[contains(.,"Avançar") or contains(.,"Continuar")]'),
    ],
    "add_signer": [
        ("role", ("button", re.compile(r"^signat.rio novo$", re.I))),
        ("text", re.compile(r"^signat.rio novo$", re.I)),
        ("role", ("button", re.compile(r"adicionar signat.rio|adicionar participante|novo signat.rio", re.I))),
        ("text", re.compile(r"adicionar signat.rio|adicionar participante|novo signat.rio", re.I)),
        ("css", 'button[data-testid*="signer" i], button[aria-label*="signat" i]'),
        ("xpath", '//button[contains(.,"signatário") or contains(.,"signatario")]'),
    ],
    "signers_heading": [
        ("role", ("heading", re.compile(r"^signatários\s*\*$|^signatarios\s*\*$", re.I))),
        ("text", re.compile(r"^signatários\s*\*$|^signatarios\s*\*$", re.I)),
    ],
    "signer_name": [
        ("label", re.compile(r"nome completo|nome do signat.rio", re.I)),
        ("placeholder", re.compile(r"nome completo|nome do signat.rio", re.I)),
        ("role", ("textbox", re.compile(r"nome completo|nome do signat.rio", re.I))),
        ("css", 'input[name*="name" i], input[name*="nome" i]'),
        ("xpath", '//input[contains(@placeholder,"nome") or contains(@name,"nome")]'),
    ],
    "signer_email": [
        ("label", re.compile(r"e-?mail do signat.rio|e-?mail", re.I)),
        ("placeholder", re.compile(r"e-?mail", re.I)),
        ("role", ("textbox", re.compile(r"e-?mail", re.I))),
        ("css", 'input[type="email"], input[name*="email" i]'),
        ("xpath", '//input[contains(@name,"email") or contains(@placeholder,"mail")]'),
    ],
    "signer_cpf": [
        ("label", re.compile(r"^cpf$", re.I)),
        ("placeholder", re.compile(r"cpf", re.I)),
        ("role", ("textbox", re.compile(r"cpf", re.I))),
        ("css", 'input[name*="cpf" i], input[autocomplete="off"][inputmode="numeric"]'),
    ],
    "signer_agenda": [
        ("role", ("button", re.compile(r"^signatário da agenda$", re.I))),
        ("role", ("button", re.compile(r"^signat.rio da agenda$", re.I))),
        ("text", re.compile(r"^signat.rio da agenda$", re.I)),
    ],
    "agenda_signer_search": [
        ("css", 'input[placeholder="Busque por um contato"], [data-testid="contactSearchInputField"] input'),
        ("placeholder", re.compile(r"^busque por um contato$", re.I)),
        ("placeholder", re.compile(r"buscar.*(signat.rio|contato)|e-?mail", re.I)),
        ("role", ("textbox", re.compile(r"buscar.*(signat.rio|contato)|e-?mail", re.I))),
        ("css", 'input[type="search"], input[name*="search" i]'),
    ],
    "agenda_contact_rows": [
        ("css", "table tbody tr, [role='row']"),
        ("xpath", '//table//tr | //*[@role="row"]'),
    ],
    "agenda_cancel": [
        ("role", ("button", re.compile(r"^cancelar$", re.I))),
        ("text", re.compile(r"^cancelar$", re.I)),
    ],
    "email_token_auth": [
        ("role", ("radio", re.compile(r"e-?mail|token", re.I))),
        ("role", ("option", re.compile(r"e-?mail|token", re.I))),
        ("label", re.compile(r"autentica..o.*e-?mail|token.*e-?mail|c.digo.*e-?mail", re.I)),
        ("text", re.compile(r"autentica..o por e-?mail|token por e-?mail", re.I)),
        ("css", 'input[type="radio"][value*="email" i], select[name*="auth" i]'),
        ("xpath", '//label[contains(.,"e-mail") or contains(.,"token")]'),
    ],
    "confirm_signer": [
        ("role", ("button", re.compile(r"^(salvar signat.rio|salvar|confirmar)$", re.I))),
        ("role", ("button", re.compile(r"confirmar signat.rio|adicionar signat.rio|salvar participante", re.I))),
        ("text", re.compile(r"confirmar signat.rio|adicionar signat.rio|salvar participante", re.I)),
        ("css", 'button[data-testid*="confirm" i]'),
        ("xpath", '//button[contains(.,"Confirmar") or contains(.,"Adicionar")]'),
    ],
    "signer_role_dropdown": [
        ("label", re.compile(r"^assinar como$", re.I)),
        ("placeholder", re.compile(r"selecione como o signat.rio dever. assinar", re.I)),
        ("role", ("combobox", re.compile(r"assinar como|signat.rio dever. assinar", re.I))),
        ("css", '[data-testid*="signing-role" i], [data-testid*="signer-role" i]'),
    ],
    "signer_role_option_assinar": [
        ("role", ("checkbox", re.compile(r"^assinar$", re.I))),
        ("role", ("option", re.compile(r"^assinar$", re.I))),
        ("text", re.compile(r"^assinar$", re.I)),
    ],
    "signer_role_add_button": [
        ("role", ("button", re.compile(r"^adicionar$", re.I))),
        ("text", re.compile(r"^adicionar$", re.I)),
        ("css", 'button[data-testid*="add-signer-role" i]'),
    ],
    "subject": [
        ("css", '[data-testid="subjectInputField"] input, input[placeholder="Digite o assunto do e-mail aqui"]'),
        ("placeholder", re.compile(r"digite o assunto do e-mail aqui", re.I)),
        ("label", re.compile(r"assunto", re.I)),
        ("placeholder", re.compile(r"assunto", re.I)),
        ("role", ("textbox", re.compile(r"assunto", re.I))),
        ("css", 'input[name*="subject" i], input[name*="assunto" i]'),
    ],
    "message": [
        ("css", '[data-testid*="message" i] textarea, textarea[placeholder="Digite sua mensagem aqui."], [data-testid*="message" i] [contenteditable="true"]'),
        ("placeholder", re.compile(r"digite sua mensagem aqui\.?", re.I)),
        ("label", re.compile(r"mensagem|corpo do e-?mail", re.I)),
        ("placeholder", re.compile(r"mensagem|escreva.*e-?mail", re.I)),
        ("role", ("textbox", re.compile(r"mensagem|corpo", re.I))),
        ("css", 'textarea[name*="message" i], textarea[name*="mensagem" i], [contenteditable="true"]'),
    ],
    "observer_section": [
        ("role", ("button", re.compile(r"^observadores\s*\(opcional\)$", re.I))),
        ("text", re.compile(r"^observadores\s*\(opcional\)$", re.I)),
        ("css", '[data-testid*="observer" i], button[aria-label*="observador" i]'),
    ],
    "observer_email": [
        ("css", 'input[type="email"][name*="observer" i], input[name*="observador" i]'),
        ("placeholder", re.compile(r"^digite o e-?mail$", re.I)),
        ("label", re.compile(r"e-?mail.*observador|quem vai acompanhar a assinatura", re.I)),
        ("role", ("textbox", re.compile(r"e-?mail.*observador|digite o e-?mail", re.I))),
    ],
    "observer_add": [
        ("role", ("button", re.compile(r"^(adicionar|incluir) observador$", re.I))),
        ("text", re.compile(r"^(adicionar|incluir) observador$", re.I)),
        ("css", 'button[data-testid*="observer-add" i]'),
    ],
    "observer_confirm": [
        ("role", ("button", re.compile(r"^(confirmar|salvar) observadores?$", re.I))),
        ("text", re.compile(r"^(confirmar|salvar) observadores?$", re.I)),
        ("css", 'button[data-testid*="observer-confirm" i]'),
    ],
    "observer_notification": [
        ("label", re.compile(r"quando será notificado", re.I)),
        ("role", ("combobox", re.compile(r"quando será notificado", re.I))),
        ("placeholder", re.compile(r"^selecione\.\.\.$", re.I)),
        ("css", 'select[name*="notify" i], select[name*="notification" i]'),
    ],
    "observer_finalized_checkbox": [
        ("label", re.compile(r"receber o documento finalizado", re.I)),
        ("role", ("checkbox", re.compile(r"receber o documento finalizado", re.I))),
        ("css", 'input[type="checkbox"][name*="final" i]'),
    ],
    "observer_add_plus": [
        ("role", ("button", re.compile(r"^\+\s*adicionar$", re.I))),
        ("role", ("button", re.compile(r"^adicionar$", re.I))),
        ("text", re.compile(r"^\+\s*adicionar$", re.I)),
        ("text", re.compile(r"^adicionar$", re.I)),
        ("css", 'button[data-testid*="observer-add" i]'),
    ],
    "folder_current": [
        ("label", re.compile(r"pasta atual", re.I)),
        ("placeholder", re.compile(r"pasta atual", re.I)),
        ("role", ("combobox", re.compile(r"pasta atual", re.I))),
        ("role", ("button", re.compile(r"pasta atual", re.I))),
        ("css", 'select[name*="folder" i], [data-testid*="folder-select" i]'),
    ],
    "reminder_checkbox": [
        ("label", re.compile(r"enviar lembretes automaticamente", re.I)),
        ("role", ("checkbox", re.compile(r"enviar lembretes automaticamente", re.I))),
        ("css", 'input[type="checkbox"][name*="reminder" i]'),
    ],
    "reminder_frequency": [
        ("label", re.compile(r"a cada 3 dias", re.I)),
        ("role", ("combobox", re.compile(r"lembrete|frequ.ncia", re.I))),
        ("css", 'select[name*="reminder" i], select[name*="lembrete" i]'),
    ],
    "dispatch": [
        ("css", 'button[data-testid="finishEnvelopeButton"]'),
        ("role", ("button", re.compile(r"^(avançar|avancar|enviar documento|enviar documentos|enviar para assinatura|enviar)$", re.I))),
        ("text", re.compile(r"^(avançar|avancar|enviar documento|enviar documentos|enviar para assinatura|enviar)$", re.I)),
        ("css", 'button[data-testid*="send" i], button[data-testid*="advance" i]'),
        ("xpath", '//button[normalize-space(.)="Avançar" or normalize-space(.)="Enviar documento" or normalize-space(.)="Enviar documentos" or normalize-space(.)="Enviar"]'),
    ],
    "send_confirmation": [
        ("text", re.compile(r"documento(s)? enviado(s)?|envelope enviado|enviado para assinatura|envio realizado", re.I)),
        ("role", ("alert", re.compile(r"enviado|envio realizado", re.I))),
        ("css", '[role="alert"], [data-testid*="success" i]'),
    ],
    "envelope_rows": [
        ("css", "table tbody tr, [role='row'], li, [data-testid*='document-row'], [data-testid*='envelope-row']"),
        ("xpath", '//table//tr | //*[@role="row"]'),
    ],
    "signed_status": [
        ("text", re.compile(r"^(assinado|finalizado|conclu.do|signed|completed)$", re.I)),
        ("css", '[class*="status" i], [data-testid*="status" i], [class*="badge" i]'),
    ],
    "cancelled_status": [
        ("text", re.compile(r"^(cancelado|cancelada|cancelled)$", re.I)),
        ("css", '[class*="status" i], [data-testid*="status" i], [class*="badge" i]'),
    ],
    "rejected_status": [
        ("text", re.compile(r"^(recusado|recusada|rejeitado|rejeitada|declined)$", re.I)),
        ("css", '[class*="status" i], [data-testid*="status" i], [class*="badge" i]'),
    ],
    "sidebar_finalizados": [
        ("role", ("link", re.compile(r"^finalizados$", re.I))),
        ("role", ("button", re.compile(r"^finalizados$", re.I))),
        ("text", re.compile(r"^finalizados$", re.I)),
    ],
    "sidebar_cancelados": [
        ("role", ("link", re.compile(r"^cancelados$", re.I))),
        ("role", ("button", re.compile(r"^cancelados$", re.I))),
        ("text", re.compile(r"^cancelados$", re.I)),
    ],
    "sidebar_em_processo": [
        ("role", ("link", re.compile(r"^em processo$", re.I))),
        ("role", ("button", re.compile(r"^em processo$", re.I))),
        ("text", re.compile(r"^em processo$", re.I)),
    ],
    "rejected_only_checkbox": [
        ("label", re.compile(r"ver apenas assinaturas recusadas", re.I)),
        ("role", ("checkbox", re.compile(r"ver apenas assinaturas recusadas", re.I))),
        ("css", 'input[type="checkbox"][name*="rejected" i]'),
    ],
    "compact_list": [
        ("role", ("button", re.compile(r"^lista compacta$", re.I))),
        ("role", ("radio", re.compile(r"^lista compacta$", re.I))),
        ("label", re.compile(r"^lista compacta$", re.I)),
        ("text", re.compile(r"^lista compacta$", re.I)),
    ],
    "view_report": [
        ("role", ("link", re.compile(r"^ver relatório$", re.I))),
        ("role", ("button", re.compile(r"^ver relatório$", re.I))),
        ("text", re.compile(r"^ver relatório$", re.I)),
    ],
    "reports_menu": [
        ("role", ("link", re.compile(r"^relatórios$", re.I))),
        ("role", ("button", re.compile(r"^relatórios$", re.I))),
        ("text", re.compile(r"^relatórios$", re.I)),
    ],
    "report_documents": [
        ("role", ("link", re.compile(r"relatório de documentos", re.I))),
        ("role", ("button", re.compile(r"relatório de documentos", re.I))),
        ("text", re.compile(r"relatório de documentos", re.I)),
    ],
    "report_access_documents": [
        ("role", ("button", re.compile(r"^acessar relatório$", re.I))),
        ("link", re.compile(r"^acessar relatório$", re.I)),
        ("text", re.compile(r"^acessar relatório$", re.I)),
    ],
    "report_start_date": [
        ("label", re.compile(r"data inicial de criação", re.I)),
        ("placeholder", re.compile(r"data inicial de criação", re.I)),
        ("role", ("textbox", re.compile(r"data inicial de criação", re.I))),
        ("css", 'input[name*="start" i], input[name*="initial" i]'),
    ],
    "report_end_date": [
        ("label", re.compile(r"data final de criação", re.I)),
        ("placeholder", re.compile(r"data final de criação", re.I)),
        ("role", ("textbox", re.compile(r"data final de criação", re.I))),
        ("css", 'input[name*="end" i], input[name*="final" i]'),
    ],
    "report_generate": [
        ("role", ("button", re.compile(r"^gerar relatório$", re.I))),
        ("text", re.compile(r"^gerar relatório$", re.I)),
        ("css", 'button[data-testid*="generate-report" i]'),
    ],
    "report_table": [
        ("css", "table tbody tr, [role='row']"),
        ("xpath", '//table//tr | //*[@role="row"]'),
    ],
    "report_download_csv": [
        ("role", ("button", re.compile(r"^baixar csv$", re.I))),
        ("link", re.compile(r"^baixar csv$", re.I)),
        ("text", re.compile(r"^baixar csv$", re.I)),
    ],
    "report_download_xlsx": [
        ("role", ("button", re.compile(r"^baixar xlsx$", re.I))),
        ("link", re.compile(r"^baixar xlsx$", re.I)),
        ("text", re.compile(r"^baixar xlsx$", re.I)),
    ],
    "final_send_confirm": [
        ("role", ("button", re.compile(r"^(confirmar envio|confirmar|enviar documento|enviar agora|enviar envelope|enviar|sim,?\s*enviar)$", re.I))),
        ("text", re.compile(r"^(confirmar envio|confirmar|enviar documento|enviar agora|enviar envelope|sim,?\s*enviar)$", re.I)),
    ],
    "pending_status": [
        ("text", re.compile(r"^(em andamento|aguardando assinatura|pendente|in progress)$", re.I)),
        ("css", '[class*="status" i], [data-testid*="status" i], [class*="badge" i]'),
    ],
    "envelope_id": [
        ("css", '[data-envelope-id], [data-testid*="envelope-id" i], a[href*="/envelopes/"], a[href*="/documents/"]'),
        ("xpath", '//*[@data-envelope-id] | //a[contains(@href,"envelope")]'),
    ],
}

SAFE_UI_LABEL = re.compile(
    r"^(entrar|acessar|login|sign in|sair|logout|novo envelope|novo documento|adicionar envelope|"
    r"\+?\s*adicionar documentos|signat.rio novo|adicionar signat.rio|adicionar participante|"
    r"selecionar arquivo|adicionar arquivo|upload|arraste e solte os documentos aqui|"
    r"avan.ar|continuar|pr.ximo|next|nome|nome completo|nome do signat.rio|signat.rio|participante|"
    r"e-?mail|e-?mail do signat.rio|senha|password|c.digo de verifica..o|assunto|"
    r"assunto personalizado do e-mail|digite o assunto do e-mail aqui|"
    r"mensagem|mensagem do e-mail|digite sua mensagem aqui\.?|enviar|enviar documento|enviar documentos|"
    r"enviar envelope|enviar para assinatura|disparar|a cada 3 dias|enviar lembretes automaticamente|"
    r"assinado|finalizado|em andamento|cancelado|recusado|ver apenas assinaturas recusadas|"
    r"status|salvar|cancelar|confirmar|pasta|pasta atual|documentos|lista compacta|menu)(\s*[:*])?$",
    re.I,
)
PERSONAL_PATTERN = re.compile(r"@|\b\d{3}[. -]?\d{3}[. -]?\d{3}[- .]?\d{2}\b|\b\d{10,13}\b")


def append_worker_log(line: str) -> None:
    try:
        with WORKER_LOG_PATH.open("a", encoding="utf-8") as output:
            output.write(line + "\n")
    except OSError:
        pass


def log(message: str, count: int | None = None) -> None:
    suffix = f": {count}" if count is not None else ""
    line = f"[{datetime.now().astimezone().isoformat(timespec='seconds')}] [worker] {message}{suffix}"
    print(line, flush=True)
    append_worker_log(line)


def rastrear(etapa: str) -> None:
    line = f"[{datetime.now().astimezone().strftime('%H:%M:%S')}] {etapa}"
    print(line, flush=True)
    append_worker_log(line)


def set_worker_message(connection: Any, message: str) -> None:
    connection.execute("UPDATE controle_robo SET mensagem_status=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=1", (message,))
    connection.commit()


def set_worker_history(connection: Any, kind: str, summary: str) -> None:
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
    if kind == "sync":
        connection.execute(
            "UPDATE controle_robo SET ultima_sync_em=?, ultima_sync_resumo=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=1",
            (now_iso, summary),
        )
    elif kind == "send":
        connection.execute(
            "UPDATE controle_robo SET ultimo_envio_em=?, ultimo_envio_resumo=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=1",
            (now_iso, summary),
        )
    connection.commit()


def safe_error_summary(error: BaseException) -> str:
    if isinstance(error, PlaywrightTimeoutError):
        return "tempo limite da interface"
    if isinstance(error, (sqlite3.Error,)):
        return "erro no banco de dados"
    if isinstance(error, (URLError, TimeoutError, ConnectionError)):
        return "falha de conexão"
    message = str(error).casefold()
    known_errors = (
        ("botão adicionar documentos não encontrado", "botão Adicionar documentos não encontrado no dashboard"),
        ("tela de signatários não carregou", "seção de signatários não apareceu"),
        ("tela de mensagem do envelope não carregou", "campos de mensagem não apareceram"),
        ("campo editável não encontrado para subject", "campo de assunto sem input editável"),
        ("campo editável não encontrado para message", "campo de mensagem sem textarea editável"),
        ("campo editável não encontrado para observer_email", "campo de e-mail observador sem input editável"),
        ("campo editável não encontrado para agenda_signer_search", "campo de busca da agenda sem input editável"),
        ("campo editável não encontrado para report_start_date", "campo Data inicial de criação sem input editável"),
        ("campo editável não encontrado para report_end_date", "campo Data final de criação sem input editável"),
        ("área de upload não encontrada", "área de upload não encontrada"),
        ("seletor de arquivo do clicksign não abriu", "file chooser não abriu"),
        ("upload concluído não apareceu", "Clicksign não confirmou o término do upload"),
        ("botão enviar permaneceu desabilitado", "botão de envio desabilitado"),
        ("e-mail do signatário ausente", "e-mail do signatário ausente"),
        ("signatário não encontrado na agenda (cadastro automático desativado)", "signatário não encontrado na agenda; cadastro automático desativado"),
        ("contato encontrado na agenda, mas não foi possível selecioná-lo", "checkbox do contato da agenda permaneceu desmarcado"),
        ("dropdown assinar como não encontrado", "dropdown Assinar como não encontrado"),
        ("opção de papel assinar não encontrada", "opção de papel Assinar não encontrada"),
        ("botão adicionar do papel de assinatura não encontrado", "botão Adicionar do papel Assinar não encontrado"),
        ("botão adicionar do papel de assinatura permaneceu desabilitado", "botão Adicionar do papel Assinar desabilitado"),
        ("controle não entrou em rodando", "controle não confirmou estado RODANDO"),
    )
    for needle, summary in known_errors:
        if needle in message:
            return summary
    http_status = re.search(r"http\s+(\d{3})", message)
    if http_status:
        return f"Turso HTTP {http_status.group(1)}"
    return f"falha técnica ({type(error).__name__})"


def safe_exception_diagnostic(error: BaseException) -> str:
    worker_file = Path(__file__).resolve()
    worker_frame = next(
        (frame for frame in reversed(traceback.extract_tb(error.__traceback__)) if Path(frame.filename).resolve() == worker_file),
        None,
    )
    line = worker_frame.lineno if worker_frame else 0
    return f"{type(error).__name__} worker.py:{line} {safe_error_summary(error)}"


def sanitize_traceback_text(text: str, item: Any | None = None) -> str:
    secrets = [os.getenv("CLICKSIGN_EMAIL", ""), os.getenv("CLICKSIGN_PASSWORD", ""), os.getenv("TURSO_TOKEN", ""), os.getenv("TURSO_AUTH_TOKEN", "")]
    if item is not None:
        secrets.extend(str(row_value(item, field, "") or "") for field in ("nome", "cpf", "email_principal", "email_secundario", "caminho_pdf"))
    for secret in secrets:
        if secret:
            text = re.sub(re.escape(secret), "[redigido]", text, flags=re.I)
    text = re.sub(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", "[e-mail redigido]", text)
    text = PERSONAL_PATTERN.sub("[dado redigido]", text)
    text = re.sub(r"(?i)(https?://[^\s?]+)\?[^\s]+", r"\1?[consulta redigida]", text)
    text = text.replace(str(ROOT), "<projeto>")
    return text


def parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "sim", "on"}


class TursoRow:
    def __init__(self, columns: list[str], values: list[Any]):
        self._columns = columns
        self._values = values
        self._index = {name: index for index, name in enumerate(columns)}

    def __getitem__(self, key: int | str) -> Any:
        return self._values[key] if isinstance(key, int) else self._values[self._index[key]]

    def __len__(self) -> int:
        return len(self._values)


class TursoCursor:
    def __init__(self, rows: list[TursoRow], rowcount: int = -1, lastrowid: int | None = None):
        self._rows = rows
        self._position = 0
        self.rowcount = rowcount
        self.lastrowid = lastrowid

    def fetchone(self) -> TursoRow | None:
        if self._position >= len(self._rows):
            return None
        row = self._rows[self._position]
        self._position += 1
        return row

    def fetchall(self) -> list[TursoRow]:
        rows = self._rows[self._position:]
        self._position = len(self._rows)
        return rows


def encode_turso_value(value: Any) -> dict[str, Any]:
    if value is None:
        return {"type":"null"}
    if isinstance(value, bool):
        return {"type":"integer", "value":"1" if value else "0"}
    if isinstance(value, int):
        return {"type":"integer", "value":str(value)}
    if isinstance(value, float):
        return {"type":"float", "value":value}
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"type":"blob", "base64":base64.b64encode(bytes(value)).decode("ascii")}
    return {"type":"text", "value":str(value)}


def decode_turso_value(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    value_type = value.get("type")
    raw = value.get("value")
    if value_type == "null":
        return None
    if value_type == "integer":
        return int(raw)
    if value_type == "float":
        return float(raw)
    if value_type == "blob":
        return base64.b64decode(value.get("base64", ""))
    return raw


class TursoConnection:
    """Small urllib-only adapter for the Turso Hrana HTTP pipeline."""

    def __init__(self, url: str, token: str):
        if url.startswith("libsql://"):
            url = "https://" + url[len("libsql://"):]
        parsed = urlparse(url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise RuntimeError("TURSO_URL precisa usar libsql:// ou https://")
        path = parsed.path.rstrip("/")
        if not path.endswith("/v2/pipeline"):
            path += "/v2/pipeline"
        self.pipeline_url = parsed._replace(path=path, query="", fragment="").geturl()
        self.token = token
        self.closed = False
        self._http_status_logged = False

    def execute(self, sql: str, parameters: Any = ()) -> TursoCursor:
        if self.closed:
            raise RuntimeError("Conexão Turso fechada.")
        if parameters is None:
            parameters = ()
        if isinstance(parameters, dict):
            raise RuntimeError("Parâmetros nomeados não são suportados pelo worker Turso.")
        statement = {"sql":sql, "args":[encode_turso_value(value) for value in parameters], "want_rows":True}
        body = json.dumps({"requests":[{"type":"execute", "stmt":statement}, {"type":"close"}]}).encode("utf-8")
        request = Request(self.pipeline_url, data=body, headers={"Authorization":f"Bearer {self.token}", "Content-Type":"application/json"}, method="POST")
        try:
            with urlopen(request, timeout=30) as response:
                if not self._http_status_logged:
                    log("Turso HTTP Pipeline status", int(response.status))
                    self._http_status_logged = True
                payload = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            log("Turso HTTP Pipeline status", int(error.code))
            raise RuntimeError(f"Turso HTTP Pipeline retornou HTTP {error.code}.") from None
        except (URLError, TimeoutError, json.JSONDecodeError):
            raise RuntimeError("Falha de conexão ou resposta inválida no Turso HTTP Pipeline.") from None

        results = payload.get("results") or []
        if not results:
            raise RuntimeError("Turso HTTP Pipeline não retornou resultado.")
        outcome = results[0]
        if outcome.get("type") == "error":
            raise RuntimeError("Turso HTTP Pipeline rejeitou a instrução SQL.")
        response_data = outcome.get("response") or {}
        if response_data.get("type") == "error":
            raise RuntimeError("Turso HTTP Pipeline rejeitou a instrução SQL.")
        result = response_data.get("result") or {}
        columns = [str(column.get("name") or "") for column in result.get("cols") or []]
        rows = [TursoRow(columns, [decode_turso_value(cell) for cell in row]) for row in result.get("rows") or []]
        rowcount = int(result.get("affected_row_count", -1) or 0)
        raw_lastrowid = result.get("last_insert_rowid")
        lastrowid = int(raw_lastrowid) if raw_lastrowid is not None else None
        return TursoCursor(rows, rowcount, lastrowid)

    def commit(self) -> None:
        return None

    def rollback(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


def connect_db() -> sqlite3.Connection | TursoConnection:
    configured_url = (os.getenv("TURSO_URL") or os.getenv("TURSO_DATABASE_URL") or "").strip()
    if configured_url.startswith(("libsql://", "https://", "http://")):
        token = os.getenv("TURSO_TOKEN") or os.getenv("TURSO_AUTH_TOKEN")
        if not token:
            raise RuntimeError("TURSO_TOKEN ou TURSO_AUTH_TOKEN é necessário para conectar ao Turso.")
        return TursoConnection(configured_url, token)
    if configured_url and not configured_url.startswith("file:"):
        raise RuntimeError("Esquema de TURSO_URL não suportado.")
    connection = sqlite3.connect(DB_PATH, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def row_value(row: Any, key: str, default: Any = None) -> Any:
    try:
        value = row[key]
        return default if value is None else value
    except (KeyError, IndexError, TypeError):
        return default


def ensure_worker_columns(connection: sqlite3.Connection) -> None:
    if isinstance(connection, TursoConnection):
        # Node ensureTables() applies the shared Turso schema/migrations before starting this worker.
        return
    columns = {
        "prebendas_mensais": {"clicksign_envelope_id": "TEXT"},
        "controle_robo": {
            "modo_visivel": "INTEGER DEFAULT 1",
            "acao_pendente": "TEXT",
            "status": "TEXT DEFAULT 'PAUSADO'",
            "competencia_id": "INTEGER",
            "parar_ate_linha": "INTEGER",
            "continuar_no_erro": "INTEGER DEFAULT 1",
            "mensagem_status": "TEXT",
            "cadastrar_novo_signatario": "INTEGER DEFAULT 1",
        },
    }
    for table, definitions in columns.items():
        existing = {row[1] for row in connection.execute(f"PRAGMA table_info({table})").fetchall()}
        for column, definition in definitions.items():
            if column not in existing:
                connection.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
    connection.commit()


def query_control(connection: sqlite3.Connection) -> sqlite3.Row | None:
    return connection.execute("SELECT * FROM controle_robo WHERE id=1").fetchone()


def get_competency(connection: sqlite3.Connection, competency_id: int | None) -> sqlite3.Row | None:
    if competency_id:
        return connection.execute("SELECT * FROM competencias WHERE id=?", (competency_id,)).fetchone()
    return connection.execute("SELECT * FROM competencias ORDER BY ano DESC,id DESC LIMIT 1").fetchone()


def locator_candidates(scope: Page | Locator, key: str, allow_hidden: bool = False) -> Locator | None:
    for kind, value in SELECTORS[key]:
        try:
            if kind == "label":
                candidate = scope.get_by_label(value, exact=False)
            elif kind == "placeholder":
                candidate = scope.get_by_placeholder(value, exact=False)
            elif kind == "link":
                candidate = scope.get_by_role("link", name=value, exact=False)
            elif kind == "role":
                role, name = value
                candidate = scope.get_by_role(role, name=name, exact=False)
            elif kind == "text":
                candidate = scope.get_by_text(value, exact=False)
            else:
                candidate = scope.locator(value if kind == "css" else f"xpath={value}")
            if candidate.count() > 0:
                first = candidate.first
                if allow_hidden or first.is_visible():
                    return first
        except Exception:
            continue
    return None


def click_first(scope: Page | Locator, key: str, optional: bool = False) -> bool:
    target = locator_candidates(scope, key)
    if target is None:
        if optional:
            return False
        raise RuntimeError("seletor ausente")
    target.click(timeout=12_000)
    return True


def fill_first(scope: Page | Locator, key: str, value: str, optional: bool = False) -> bool:
    target = locator_candidates(scope, key)
    if target is None:
        if optional:
            return False
        raise RuntimeError("campo ausente")
    try:
        if target.is_editable():
            target.fill(value, timeout=12_000)
            return True
    except Exception:
        pass

    try:
        nested_fields = target.locator("input, textarea, [contenteditable='true'], [role='textbox']")
        for index in range(min(nested_fields.count(), 5)):
            nested = nested_fields.nth(index)
            try:
                if nested.is_visible() and nested.is_editable():
                    nested.fill(value, timeout=12_000)
                    return True
            except Exception:
                continue
    except Exception:
        pass

    if key == "agenda_signer_search" and isinstance(scope, Page):
        try:
            bounds = target.bounding_box()
            if bounds:
                click_point = {"x":min(60, max(8, bounds["width"] / 3)), "y":max(4, bounds["height"] / 2)}
                target.click(position=click_point, force=True, timeout=5_000)
            else:
                target.click(force=True, timeout=5_000)
            scope.keyboard.press("Control+A")
            scope.keyboard.type(value, delay=15)
            scope.keyboard.press("Enter")
            scope.wait_for_timeout(250)
            # Clicksign XFormField wrappers may keep their value in a non-editable host.
            return True
        except Exception:
            pass

    if optional:
        return False
    raise RuntimeError(f"campo editável não encontrado para {key}")


def select_report_row_limit(page: Page) -> None:
    label = re.compile(r"^número de linhas$", re.I)
    dropdown = page.get_by_role("combobox", name=label)
    dropdown = dropdown.first if dropdown.count() else None
    if dropdown is None:
        label_text = page.get_by_text(label, exact=True).first
        for depth in range(1, 5):
            container = label_text.locator(f"xpath=ancestor::*[{depth}]")
            controls = container.locator("select:visible, [role='combobox']:visible, [aria-haspopup='listbox']:visible, button:visible")
            if controls.count():
                dropdown = controls.last
                break
    selected_text = ""
    if dropdown is not None and dropdown.evaluate("element => element.tagName.toLowerCase()") == "select":
        option_value = None
        for candidate in dropdown.locator("option").all():
            if re.fullmatch(r"5[.,]?000 linhas", candidate.inner_text().strip(), re.I):
                option_value = candidate.get_attribute("value")
                break
        if option_value is None:
            raise RuntimeError("opção de 5000 linhas indisponível")
        dropdown.select_option(value=option_value, timeout=8_000)
        selected_text = dropdown.locator("option:checked").inner_text().strip()
    else:
        if dropdown is not None:
            dropdown.click(timeout=8_000)
        else:
            page.get_by_text(label, exact=True).click(timeout=8_000)
        page.wait_for_timeout(150)
        option_name = re.compile(r"^5[.,]?000 linhas$", re.I)
        option = page.get_by_role("option", name=option_name).first
        if not option.count():
            option = page.get_by_text(option_name, exact=True).last
        if not option.count():
            raise RuntimeError("opção de 5000 linhas não apareceu no menu")
        option.click(timeout=8_000)
        page.wait_for_timeout(200)
        if dropdown is not None:
            selected_text = " ".join(filter(None, [dropdown.inner_text(), dropdown.get_attribute("aria-valuetext"), dropdown.get_attribute("value")]))
        else:
            selected = page.get_by_role("combobox", name=label)
            if selected.count():
                selected_text = " ".join(filter(None, [selected.first.inner_text(), selected.first.get_attribute("aria-valuetext"), selected.first.get_attribute("value")]))
    if not re.search(r"(?<!\d)5[.,]?000\s+linhas?(?!\w)", selected_text, re.I):
        raise RuntimeError("o seletor de linhas não confirmou 5000 linhas")


def wait_for_candidate(scope: Page | Locator, key: str, timeout_ms: int = 15_000) -> Locator | None:
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        target = locator_candidates(scope, key)
        if target is not None:
            return target
        try:
            scope.wait_for_timeout(250)
        except Exception:
            time.sleep(0.25)
    return None


def is_clicksign_app(page: Page) -> bool:
    parsed = urlparse(page.url)
    return parsed.hostname == "app.clicksign.com" and (parsed.path == "/app" or parsed.path.startswith("/app/"))


def is_clicksign_dashboard(page: Page) -> bool:
    parsed = urlparse(page.url)
    return parsed.hostname == "app.clicksign.com" and (parsed.path == "/app/dashboard" or parsed.path.startswith("/app/dashboard/"))


def is_clicksign_dashboard_url(value: str) -> bool:
    parsed = urlparse(value or "")
    return parsed.hostname == "app.clicksign.com" and (parsed.path == "/app/dashboard" or parsed.path.startswith("/app/dashboard/"))


def is_clicksign_accounts_page(page: Page) -> bool:
    parsed = urlparse(page.url)
    return parsed.hostname == "app.clicksign.com" and parsed.path.rstrip("/") == "/accounts"


def clicksign_account_id_from_url(value: str) -> str | None:
    path = urlparse(value or "").path
    match = re.search(r"/accounts/([A-Za-z0-9_-]+)/", path, re.I)
    return match.group(1) if match else None


def select_clicksign_account(page: Page, account_id: str) -> None:
    account_link = page.locator(f'a[href*="/accounts/{account_id}"]:visible').first
    if account_link.count():
        account_link.click(timeout=12_000)
    else:
        account_name = (os.getenv("CLICKSIGN_ACCOUNT_NAME") or "").strip() or "Comunidade Católica Shalom"
        account_text = page.get_by_text(re.compile(re.escape(account_name), re.I)).first
        if account_text.count():
            card_link = account_text.locator("xpath=ancestor::a[1]")
            card_button = account_text.locator("xpath=ancestor::button[1]")
            if card_link.count():
                card_link.click(timeout=12_000)
            elif card_button.count():
                card_button.click(timeout=12_000)
            else:
                account_text.click(timeout=12_000)
        else:
            page.goto(f"https://app.clicksign.com/app/dashboard/accounts/{account_id}/dashboard", wait_until="domcontentloaded", timeout=45_000)
    try:
        page.wait_for_load_state("domcontentloaded", timeout=15_000)
    except PlaywrightTimeoutError:
        pass
    page.wait_for_timeout(500)
    if is_clicksign_accounts_page(page):
        raise RuntimeError("a seleção da conta Clicksign não abriu o espaço de trabalho")


def fechar_modais_promocionais(page: Page) -> bool:
    deadline = time.monotonic() + 1.5
    clicked = False
    close_selectors = [
        "button.appcues-button-close",
        '[role="dialog"] [data-testid*="close" i], [aria-modal="true"] [data-testid*="close" i]',
        '[role="dialog"] button[aria-label*="fechar" i], [role="dialog"] button[aria-label*="close" i]',
        '[aria-modal="true"] button[aria-label*="fechar" i], [aria-modal="true"] button[aria-label*="close" i]',
        '[role="dialog"] button[title*="fechar" i], [role="dialog"] button[title*="close" i]',
        '[aria-modal="true"] button[title*="fechar" i], [aria-modal="true"] button[title*="close" i]',
    ]
    for selector in close_selectors:
        if time.monotonic() >= deadline:
            break
        try:
            candidates = page.locator(selector)
            for index in range(min(candidates.count(), 5)):
                candidate = candidates.nth(index)
                if not candidate.is_visible():
                    continue
                candidate.click(timeout=max(50, min(300, int((deadline - time.monotonic()) * 1000))))
                clicked = True
                page.wait_for_timeout(80)
                break
            if clicked:
                break
        except Exception:
            continue

    if not clicked and time.monotonic() < deadline:
        dialogs = page.locator('[role="dialog"], [aria-modal="true"], .appcues-modal, [data-testid*="modal" i]')
        try:
            for dialog_index in range(min(dialogs.count(), 4)):
                if time.monotonic() >= deadline:
                    break
                dialog = dialogs.nth(dialog_index)
                if not dialog.is_visible():
                    continue
                buttons = dialog.locator("button")
                for button_index in range(min(buttons.count(), 20)):
                    remaining_ms = int((deadline - time.monotonic()) * 1000)
                    if remaining_ms <= 0:
                        break
                    button = buttons.nth(button_index)
                    if not button.is_visible():
                        continue
                    label = " ".join((button.get_attribute("aria-label") or "", button.get_attribute("title") or "").split())
                    text = " ".join((button.inner_text(timeout=max(1, min(100, remaining_ms))) or "").split())
                    if re.search(r"fechar|close", label, re.I) or text.casefold() in {"×", "x"}:
                        remaining_ms = int((deadline - time.monotonic()) * 1000)
                        if remaining_ms <= 0:
                            break
                        button.click(timeout=max(1, min(300, remaining_ms)))
                        clicked = True
                        break
                if clicked:
                    break
        except Exception:
            pass

    try:
        overlay = page.locator('[role="dialog"]:visible, [aria-modal="true"]:visible, .appcues-modal:visible, [data-testid*="modal" i]:visible')
        if overlay.count() and time.monotonic() < deadline:
            page.keyboard.press("Escape")
            clicked = True
    except Exception:
        pass
    return clicked


def is_signin_page(page: Page) -> bool:
    parsed = urlparse(page.url)
    return parsed.hostname == "app.clicksign.com" and parsed.path.rstrip("/").endswith(("signin", "sign-in"))


def wait_for_app_page(page: Page, timeout_ms: int = 20_000) -> bool:
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        if is_clicksign_app(page):
            return True
        try:
            page.wait_for_timeout(250)
        except Exception:
            time.sleep(0.25)
    return is_clicksign_app(page)


def detect_login_blockers(page: Page) -> str | None:
    try:
        html_lower = (page.content() or "").lower()
    except Exception:
        return None
    if any(token in html_lower for token in ("recaptcha", "hcaptcha", "turnstile", "cf-challenge", "captcha")):
        return "CAPTCHA/desafio anti-bot detectado na pagina de login"
    if any(token in html_lower for token in ("autenticação em duas etapas", "two-factor", "código de verificação", "codigo de verificacao")):
        return "2FA/verificacao em duas etapas detectada"
    return None


def login_if_needed(page: Page, email: str, password: str) -> None:
    if is_clicksign_app(page):
        fechar_modais_promocionais(page)
        return
    rastrear(f"[LOGIN] URL atual: {safe_url_for_log(page.url)}")
    blocker = detect_login_blockers(page)
    if blocker:
        rastrear(f"[LOGIN] AVISO: {blocker}")
    email_field = locator_candidates(page, "login_email")
    password_field = locator_candidates(page, "login_password")
    rastrear(f"[LOGIN] campo_email={'SIM' if email_field else 'NAO'} campo_senha={'SIM' if password_field else 'NAO'}")
    if email_field is None and password_field is None:
        return
    if email_field is not None:
        if not email:
            raise RuntimeError("credencial de e-mail necessária")
        email_field.fill(email, timeout=12_000)
        page.wait_for_timeout(500)
        if password_field is None:
            accessed_password = click_first(page, "login_access_password", optional=True)
            rastrear(f"[LOGIN] clicou_acessar_com_senha={'SIM' if accessed_password else 'NAO'}")
            if not accessed_password:
                clicked_continue = click_first(page, "login_continue", optional=True)
                rastrear(f"[LOGIN] clicou_continuar={'SIM' if clicked_continue else 'NAO'}")
            password_field = wait_for_candidate(page, "login_password", 20_000)
            rastrear(f"[LOGIN] campo_senha_apos_etapa1={'SIM' if password_field else 'NAO'}")
    if password_field is not None:
        if not password:
            raise RuntimeError("credencial de senha necessária")
        try:
            password_field.scroll_into_view_if_needed(timeout=5_000)
        except Exception:
            pass
        try:
            password_field.fill(password, timeout=12_000)
        except Exception as fill_err:
            rastrear(f"[LOGIN] fill senha falhou ({type(fill_err).__name__}), tentando click+type")
            password_field.click(timeout=8_000)
            page.keyboard.press("Control+a")
            page.keyboard.type(password)
        if not click_first(page, "login_submit", optional=True):
            rastrear("[LOGIN] botao login_submit nao encontrado, pressionando Enter")
            page.keyboard.press("Enter")
        rastrear("[LOGIN] enviou formulario de login")
    try:
        page.wait_for_load_state("networkidle", timeout=15_000)
    except PlaywrightTimeoutError:
        pass
    page.wait_for_timeout(1200)
    blocker_after = detect_login_blockers(page)
    if blocker_after:
        rastrear(f"[LOGIN] AVISO apos submit: {blocker_after}")
    if not wait_for_app_page(page, 20_000):
        rastrear(f"[LOGIN] nao redirecionou; URL final: {safe_url_for_log(page.url)}")
        raise RuntimeError("redirecionamento para o painel não foi concluído")
    fechar_modais_promocionais(page)


def safe_url_for_log(value: str) -> str:
    parsed = urlparse(value)
    if not parsed.scheme or not parsed.hostname:
        return "URL indisponível"
    static_segments = {"signin", "sign-in", "login", "app", "dashboard", "documents", "envelopes", "folders", "home", "settings", "signatures"}
    path = "/".join(segment if segment.casefold() in static_segments else "[redacted]" for segment in parsed.path.split("/") if segment)
    return f"{parsed.scheme}://{parsed.hostname}/{path}" if path else f"{parsed.scheme}://{parsed.hostname}/"


def safe_error_text(error: Exception, *secrets: str) -> str:
    message = str(error)
    for secret in secrets:
        if secret:
            message = re.sub(re.escape(secret), "[redacted]", message, flags=re.I)
    message = re.sub(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", "[email redigido]", message)
    message = PERSONAL_PATTERN.sub("[dado redigido]", message)
    message = re.sub(r"(?i)(https?://[^\s?]+)\?[^\s]+", r"\1?[consulta redigida]", message)
    message = re.sub(r"https?://[^\s\]\[()<>\"']+", lambda match: safe_url_for_log(match.group(0)), message, flags=re.I)
    return f"{type(error).__name__}: {message[:500]}"


def interactive_map_login(page: Page, login_url: str, email: str, password: str) -> None:
    if is_clicksign_app(page):
        print("[1/4] Sessão Clicksign ativa no Chrome; usando a aba existente.", flush=True)
        fechar_modais_promocionais(page)
        email_field = None
        password_field = None
    else:
        print("[1/4] Abrindo URL...", flush=True)
        try:
            if not is_signin_page(page):
                page.goto(login_url or "https://app.clicksign.com/signin", wait_until="domcontentloaded", timeout=45_000)
            try:
                page.wait_for_load_state("networkidle", timeout=15_000)
            except PlaywrightTimeoutError:
                pass
        except Exception as error:
            print(f"Erro técnico ao abrir URL: {safe_error_text(error, email, password)}", flush=True)
        email_field = locator_candidates(page, "login_email")
        password_field = locator_candidates(page, "login_password")
    print("[2/4] Preenchendo e-mail...", flush=True)
    try:
        if email_field is not None and email:
            email_field.fill(email, timeout=12_000)
            page.wait_for_timeout(500)
        elif email_field is None:
            print("[2/4] Campo de e-mail não visível; sessão existente ou próxima etapa.", flush=True)
        else:
            print("[2/4] CLICKSIGN_EMAIL não configurado; preenchimento automático ignorado.", flush=True)

        if email_field is not None and password_field is None:
            accessed_password = click_first(page, "login_access_password", optional=True)
            if not accessed_password:
                click_first(page, "login_continue", optional=True)
            password_field = wait_for_candidate(page, "login_password", 20_000)

        print("[3/4] Preenchendo senha...", flush=True)
        if password_field is not None and password:
            password_field.fill(password, timeout=12_000)
            click_first(page, "login_submit")
            try:
                page.wait_for_load_state("networkidle", timeout=15_000)
            except PlaywrightTimeoutError:
                pass
            wait_for_app_page(page, 20_000)
            if is_clicksign_app(page):
                fechar_modais_promocionais(page)
        elif password_field is not None:
            print("[3/4] CLICKSIGN_PASSWORD não configurado; conclua manualmente.", flush=True)
        else:
            print("[3/4] Campo de senha não visível; login/2FA pode exigir ação manual.", flush=True)
    except Exception as error:
        print(f"Erro técnico durante login: {safe_error_text(error, email, password)}", flush=True)

    print(f"[4/4] URL atual após login: {safe_url_for_log(page.url)}", flush=True)
    try:
        map_page(page)
    except Exception as error:
        print(f"Erro técnico ao listar controles: {safe_error_text(error, email, password)}", flush=True)
    try:
        input("Navegador aberto para conferência. Conclua o login/código 2FA se necessário e pressione ENTER aqui no terminal para salvar a sessão e fechar...")
        if is_clicksign_app(page):
            map_page(page)
    except EOFError:
        print("Entrada interativa indisponível; aguardando conclusão manual do login por até 30 segundos.", flush=True)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and not is_clicksign_app(page):
            time.sleep(2)
        if is_clicksign_app(page):
            print(f"Painel aberto: {safe_url_for_log(page.url)}", flush=True)
            try:
                map_page(page)
            except Exception as error:
                print(f"Erro técnico ao listar controles da sessão: {safe_error_text(error, email, password)}", flush=True)
        else:
            print("Login manual não concluído no tempo disponível.", flush=True)


def find_chrome_executable() -> Path | None:
    candidates = [
        Path(os.getenv("PROGRAMFILES") or r"C:\Program Files") / "Google" / "Chrome" / "Application" / "chrome.exe",
        Path(os.getenv("PROGRAMFILES(X86)") or r"C:\Program Files (x86)") / "Google" / "Chrome" / "Application" / "chrome.exe",
    ]
    local_app_data = os.getenv("LOCALAPPDATA")
    if local_app_data:
        candidates.append(Path(local_app_data) / "Google" / "Chrome" / "Application" / "chrome.exe")
    return next((candidate for candidate in candidates if candidate.is_file()), None)


def obter_contexto_e_pagina(playwright: Playwright):
    headless_env = (os.getenv("PLAYWRIGHT_HEADLESS") or "").strip().lower() in {"1", "true", "yes", "sim"}
    if headless_env or (os.getenv("GITHUB_ACTIONS") or "").strip().lower() == "true":
        browser = playwright.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context_kwargs: dict[str, Any] = {"accept_downloads": True, "viewport": {"width": 1366, "height": 900}}
        parsed_state = load_clicksign_session_from_r2()
        if not parsed_state:
            storage_state_raw = (os.getenv("CLICKSIGN_STORAGE_STATE") or "").strip()
            if storage_state_raw:
                try:
                    candidate_state = json.loads(storage_state_raw)
                    if isinstance(candidate_state, dict):
                        parsed_state = candidate_state
                        rastrear("[AUTH] CLICKSIGN_STORAGE_STATE carregado do Secret")
                except Exception as state_err:
                    rastrear(f"[AUTH] CLICKSIGN_STORAGE_STATE invalido ({type(state_err).__name__}); seguindo sem sessao salva")
        if parsed_state:
            context_kwargs["storage_state"] = parsed_state
        context = browser.new_context(**context_kwargs)
        page = context.new_page()
        return browser, context, page

    cdp_url = os.getenv("CHROME_CDP_URL", DEFAULT_CDP_URL).strip() or DEFAULT_CDP_URL
    parsed = urlparse(cdp_url)
    host = parsed.hostname or "localhost"
    port = parsed.port or 9222
    try:
        browser = playwright.chromium.connect_over_cdp(cdp_url, timeout=2_000)
    except Exception:
        executable = find_chrome_executable()
        if executable is None:
            print("Google Chrome não foi localizado. Abra iniciar_chrome_clicksign.bat e tente novamente.", flush=True)
            return None
        profile = ROOT / ".chrome-clicksign"
        command = [
            str(executable),
            f"--remote-debugging-port={port}",
            f"--user-data-dir={profile}",
            "https://app.clicksign.com/signin",
        ]
        try:
            creation_flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=creation_flags)
        except Exception as error:
            print(f"Não foi possível iniciar o Chrome ({type(error).__name__}). Abra iniciar_chrome_clicksign.bat manualmente.", flush=True)
            return None

        deadline = time.monotonic() + 10
        browser = None
        while time.monotonic() < deadline:
            try:
                with socket.create_connection((host, port), timeout=0.4):
                    pass
                browser = playwright.chromium.connect_over_cdp(cdp_url, timeout=1_500)
                break
            except Exception:
                time.sleep(0.35)
        if browser is None:
            print("Chrome não abriu a porta CDP em 10 segundos. Abra iniciar_chrome_clicksign.bat e tente novamente.", flush=True)
            return None

    if not browser.contexts:
        print("Chrome conectado, mas nenhum contexto de usuário foi disponibilizado pelo CDP.", flush=True)
        browser.close()
        return None

    context = browser.contexts[0]
    page = next((tab for tab in context.pages if is_clicksign_dashboard(tab)), None)
    if page is None:
        page = next((tab for tab in context.pages if is_clicksign_app(tab)), None)
    if page is None:
        page = next((tab for tab in context.pages if urlparse(tab.url).hostname == "app.clicksign.com"), None)
    if page is None:
        page = context.new_page()
    return browser, context, page


def ensure_login(page: Page, login_url: str, email: str, password: str) -> None:
    if is_clicksign_app(page):
        fechar_modais_promocionais(page)
        return
    if page.url in {"about:blank", ""}:
        page.goto(login_url or DEFAULT_CLICKSIGN_URL, wait_until="domcontentloaded", timeout=45_000)
    elif is_signin_page(page):
        try:
            page.wait_for_load_state("networkidle", timeout=15_000)
        except PlaywrightTimeoutError:
            pass
    login_if_needed(page, email, password)
    if is_clicksign_app(page):
        fechar_modais_promocionais(page)


def extract_envelope_reference(page: Page, original_folder: str) -> str | None:
    pattern = re.compile(r"/(?:envelopes?|documents?)/([a-zA-Z0-9_-]{5,})", re.I)
    candidates = [page.url]
    for link in page.locator("a[href]").all():
        try:
            href = link.get_attribute("href")
            if href and original_folder not in href:
                candidates.append(href)
        except Exception:
            continue
    for candidate in candidates:
        match = pattern.search(candidate)
        if match:
            return match.group(1)
    target = locator_candidates(page, "envelope_id")
    if target is not None:
        for attribute in ("data-envelope-id", "data-testid", "href"):
            try:
                value = target.get_attribute(attribute)
                if value:
                    match = pattern.search(value)
                    if match:
                        return match.group(1)
                    if attribute == "data-envelope-id" and re.fullmatch(r"[a-zA-Z0-9_-]{5,}", value):
                        return value
            except Exception:
                pass
    return page.url if page.url and page.url != original_folder else None


def set_email_authentication(page: Page) -> None:
    target = locator_candidates(page, "email_token_auth")
    if target is None:
        return
    try:
        if target.get_attribute("type") == "radio":
            target.check(timeout=5_000)
        elif target.get_attribute("role") == "option":
            target.click(timeout=5_000)
        elif target.evaluate("element => element.tagName.toLowerCase()") == "select":
            for option in target.locator("option").all():
                if re.search(r"e-?mail|token", option.inner_text(), re.I):
                    target.select_option(value=option.get_attribute("value"), timeout=5_000)
                    break
        else:
            target.click(timeout=5_000)
    except Exception:
        pass


def select_current_folder(page: Page, folder_reference: str) -> None:
    if not folder_reference:
        return
    parsed = urlparse(folder_reference)
    if parsed.scheme in {"http", "https"}:
        desired = unquote(parsed.path.rstrip("/").rsplit("/", 1)[-1])
        if desired.isdigit():
            rastrear(f"[PASTA] Pasta aberta diretamente pela URL (id={desired})")
            return
        segments = [desired] if desired else []
    else:
        segments = [part.strip() for part in folder_reference.split("/") if part.strip()]
    if not segments:
        return
    desired_leaf = segments[-1]
    dropdown = locator_candidates(page, "folder_current")
    if dropdown is None:
        return
    try:
        tag_name = dropdown.evaluate("element => element.tagName.toLowerCase()")
        if tag_name == "select":
            for option in dropdown.locator("option").all():
                label = option.inner_text().strip()
                option_value = option.get_attribute("value") or ""
                if desired_leaf.lower() in label.lower() or (parsed.scheme and folder_reference.rstrip("/") in option_value):
                    dropdown.select_option(value=option_value, timeout=5_000)
                    rastrear(f"[PASTA] Pasta selecionada: {desired_leaf}")
                    return
        else:
            dropdown.click(timeout=5_000)
            page.wait_for_timeout(400)
            for seg in segments:
                pattern = re.compile(re.escape(seg), re.I)
                target = page.get_by_role("option", name=pattern).first
                if not target.count() or not target.is_visible():
                    target = page.get_by_role("menuitem", name=pattern).first
                if not target.count() or not target.is_visible():
                    target = page.get_by_text(pattern).last
                if target.count() and target.is_visible():
                    target.click(timeout=5_000)
                    page.wait_for_timeout(350)
            rastrear(f"[PASTA] Tentativa de navegação em pasta concluída: {' / '.join(segments)}")
    except Exception:
        rastrear("[PASTA] Aviso: não foi possível confirmar seleção de pasta automaticamente")
        return


def ensure_reminders(page: Page) -> None:
    checkbox = locator_candidates(page, "reminder_checkbox")
    if checkbox is not None:
        try:
            if not checkbox.is_checked():
                checkbox.check(timeout=5_000)
        except Exception:
            pass
    # Tenta abrir seção Configurações se o campo não estiver visível ainda
    target_re = re.compile(r"a cada 14 dias", re.I)
    frequency = locator_candidates(page, "reminder_frequency")
    if frequency is None:
        try:
            cfg_btn = page.get_by_role("button", name=re.compile(r"^configurações$", re.I)).first
            if cfg_btn.count() and cfg_btn.is_visible():
                cfg_btn.click(timeout=5_000)
                page.wait_for_timeout(400)
            frequency = locator_candidates(page, "reminder_frequency")
        except Exception:
            frequency = None
    if frequency is not None:
        try:
            tag = frequency.evaluate("element => element.tagName.toLowerCase()")
            if tag == "select":
                for option in frequency.locator("option").all():
                    if target_re.search(option.inner_text()):
                        frequency.select_option(value=option.get_attribute("value"), timeout=5_000)
                        rastrear("[CONFIG] Lembrete automático configurado: A cada 14 dias")
                        return
            else:
                frequency.click(timeout=5_000)
                page.wait_for_timeout(300)
                opt = page.get_by_role("option", name=target_re).first
                if not opt.count() or not opt.is_visible():
                    opt = page.get_by_text(target_re).last
                if opt.count() and opt.is_visible():
                    opt.click(timeout=5_000)
                    rastrear("[CONFIG] Lembrete automático configurado: A cada 14 dias")
                    return
        except Exception:
            pass
    # Fallback direto pelo rótulo visível da Clicksign ("Enviar lembretes automaticamente")
    try:
        lbl = page.get_by_text(re.compile(r"enviar lembretes automaticamente", re.I)).first
        if lbl.count() and lbl.is_visible():
            container = lbl.locator("xpath=ancestor::div[1]")
            trigger = container.locator("button, [role='combobox'], input").first
            if trigger.count() and trigger.is_visible():
                trigger.click(timeout=5_000)
                page.wait_for_timeout(300)
                opt = page.get_by_text(target_re).last
                if opt.count() and opt.is_visible():
                    opt.click(timeout=5_000)
                    rastrear("[CONFIG] Lembrete automático configurado: A cada 14 dias")
    except Exception:
        pass


class DispatchMayHaveSucceeded(RuntimeError):
    def __init__(self, envelope_reference: str | None):
        super().__init__("confirmação de envio ambígua")
        self.envelope_reference = envelope_reference


def wait_for_dispatch_confirmation(page: Page, original_folder: str, fallback_reference: str) -> str:
    deadline = time.monotonic() + 25
    initial_url = page.url
    modal_clicked = False
    while time.monotonic() < deadline:
        # Se o modal de confirmação abrir depois do clique em finishEnvelopeButton, clica nele
        if not modal_clicked:
            modal_clicked = confirmar_modal_envio(page, wait_seconds=0.4)
        confirmation = locator_candidates(page, "send_confirmation")
        if confirmation is not None:
            try:
                confirmation_text = confirmation.inner_text(timeout=1_000)
            except Exception:
                confirmation_text = ""
            if re.search(r"documento(s)? enviado(s)?|envelope enviado|enviado para assinatura|envio realizado", confirmation_text, re.I):
                rastrear("[ETAPA 8] Confirmação visual de envio detectada")
                return extract_envelope_reference(page, original_folder) or fallback_reference
        # Tela de sucesso atual da Clicksign: botões "Acompanhar envelope" / "Enviar outro"
        try:
            success_btn = page.locator('button:has-text("Acompanhar envelope"), button:has-text("Enviar outro")')
            if success_btn.count() > 0 and success_btn.first.is_visible():
                rastrear("[ETAPA 8] Envio confirmado (tela Acompanhar envelope / Enviar outro)")
                return extract_envelope_reference(page, original_folder) or fallback_reference
        except Exception:
            pass
        # Se saiu da tela de criação (/envelopes/.../new ou rascunho) e mostrou status "Em processo"
        cur_url = page.url
        if cur_url != initial_url and re.search(r"/folders/|/dashboard|/sent", cur_url, re.I):
            rastrear(f"[ETAPA 8] Redirecionamento pós-envio detectado: {urlparse(cur_url).path}")
            return extract_envelope_reference(page, original_folder) or fallback_reference
        page.wait_for_timeout(500)
    try:
        parsed_url = urlparse(page.url)
        btn_texts = [
            re.sub(r"\s+", " ", (b.inner_text() or "").strip())[:40]
            for b in page.locator("button:visible").all()
        ]
        btn_texts = [t for t in btn_texts if t][-12:]
        n_dialogs = page.locator('[role="dialog"]:visible, [aria-modal="true"]:visible').count()
        alerts = [
            re.sub(r"\s+", " ", (a.inner_text() or "").strip())[:100]
            for a in page.locator('[role="alert"]:visible, .error:visible, [class*="error" i]:visible, [class*="toast" i]:visible').all()[:4]
        ]
        alerts = [t for t in alerts if t]
        rastrear(f"[DIAG ENVIO] path={parsed_url.path} dialogs={n_dialogs} modal_clicked={modal_clicked} buttons_tail={btn_texts} alerts={alerts}")
    except Exception:
        pass
    raise RuntimeError("Clicksign não confirmou o envio do envelope (evitado falso positivo)")


def upload_pdf_with_file_chooser(page: Page, pdf_path: Path) -> None:
    rastrear("[ETAPA 3] Clicando em Adicionar documentos e anexando PDF via file_chooser")

    def try_direct_file_input() -> bool:
        for scope in [page, *page.frames]:
            try:
                file_inputs = scope.locator('input[type="file"]')
                if file_inputs.count() > 0:
                    file_inputs.first.set_input_files(str(pdf_path.resolve()), timeout=10_000)
                    rastrear("[ETAPA 3] PDF anexado diretamente via input[type=file]")
                    return True
            except Exception:
                pass
        return False

    def select_file(trigger: Locator, force: bool = False) -> None:
        with page.expect_file_chooser(timeout=12_000) as chooser_info:
            trigger.click(timeout=12_000, force=force)
        chooser_info.value.set_files(str(pdf_path.resolve()))

    if try_direct_file_input():
        return

    fechar_modais_promocionais(page)
    upload_area = locator_candidates(page, "upload_trigger")
    if upload_area is None:
        add_documents = wait_for_candidate(page, "new_envelope", 15_000)
        if add_documents is None:
            raise RuntimeError("botão Adicionar documentos não encontrado no dashboard Clicksign")
        try:
            select_file(add_documents, force=False)
            return
        except PlaywrightTimeoutError:
            if try_direct_file_input():
                return
            # Tenta clicar com force=True caso haja overlay/tooltip bloqueando o clique normal
            try:
                add_documents.click(timeout=6_000, force=True)
                page.wait_for_timeout(1_500)
                if try_direct_file_input():
                    return
            except Exception:
                pass

    upload_area = wait_for_candidate(page, "upload_trigger", 10_000)
    if upload_area is None:
        if try_direct_file_input():
            return
        # Fallback: dentro de /folders/<id> a Clicksign pode ter sidebar diferente;
        # tenta abrir o envelope pelo dashboard e selecionar a pasta depois em Pasta atual.
        if "/folders/" in page.url:
            acc_id = (
                os.getenv("CLICKSIGN_ACCOUNT_ID", "").strip()
                or clicksign_account_id_from_url(page.url)
                or DEFAULT_CLICKSIGN_ACCOUNT_ID
            )
            rastrear("[ETAPA 3] Voltando ao dashboard para abrir upload (pasta será confirmada em Pasta atual)")
            page.goto(f"https://app.clicksign.com/app/dashboard/accounts/{acc_id}/dashboard", wait_until="domcontentloaded", timeout=45_000)
            fechar_modais_promocionais(page)
            dash_btn = wait_for_candidate(page, "new_envelope", 15_000)
            if dash_btn is not None:
                try:
                    select_file(dash_btn, force=True)
                    return
                except PlaywrightTimeoutError:
                    if try_direct_file_input():
                        return
        try:
            parsed_url = urlparse(page.url)
            btn_texts = [
                re.sub(r"\s+", " ", (b.inner_text() or "").strip())[:40]
                for b in page.locator("button:visible").all()[:15]
            ]
            btn_texts = [t for t in btn_texts if t]
            n_files = page.locator('input[type="file"]').count()
            n_frames = len(page.frames)
            rastrear(f"[DIAG UPLOAD] path={parsed_url.path} file_inputs={n_files} frames={n_frames} buttons={btn_texts}")
        except Exception:
            pass
        raise RuntimeError("área de upload não encontrada")
    try:
        select_file(upload_area, force=False)
    except PlaywrightTimeoutError as error:
        if try_direct_file_input():
            return
        raise RuntimeError("seletor de arquivo do Clicksign não abriu") from error


def wait_for_signer_listing(page: Page, email: str) -> None:
    listed = page.get_by_text(email, exact=True).first
    listed.wait_for(state="visible", timeout=10_000)


def find_agenda_contact(page: Page, email: str, name_terms: list[str], require_name: bool = True) -> Locator | None:
    dialogs = page.locator('[role="dialog"], [aria-modal="true"]')
    scope: Page | Locator = dialogs.last if dialogs.count() else page
    rows = scope.locator(SELECTORS["agenda_contact_rows"][0][1])
    target_email = normalize_report_value(email)
    targets_name = [normalize_report_value(name) for name in name_terms if normalize_report_value(name)]
    for index in range(min(rows.count(), 500)):
        row = rows.nth(index)
        try:
            row_text = normalize_report_value(row.inner_text(timeout=500))
            if target_email and target_email in row_text:
                if not require_name or any(name in row_text for name in targets_name):
                    return row
        except Exception:
            continue
    email_text = scope.get_by_text(email, exact=True).first
    if email_text.count() and email_text.is_visible():
        current = email_text
        for _ in range(8):
            try:
                parent = current.locator("xpath=..")
                parent_text = normalize_report_value(parent.inner_text(timeout=500))
                has_checkbox = parent.get_by_role("checkbox").count() > 0 or parent.locator('input[type="checkbox"]').count() > 0
                name_matches = not require_name or any(name in parent_text for name in targets_name)
                if target_email in parent_text and name_matches and has_checkbox:
                    return parent
                current = parent
            except Exception:
                break
    return None


def select_signer_role_and_add(page: Page, email: str) -> None:
    dialogs = page.locator('[role="dialog"], [aria-modal="true"]')
    scope: Page | Locator = dialogs.last if dialogs.count() else page
    dropdown = wait_for_candidate(scope, "signer_role_dropdown", 10_000)
    if dropdown is None:
        raise RuntimeError("dropdown Assinar como não encontrado")
    if dropdown.evaluate("element => element.tagName.toLowerCase()") == "select":
        dropdown.select_option(label="Assinar", timeout=8_000)
    else:
        # The custom combobox may already be expanded; don't click it closed again.
        role_option = wait_for_candidate(page, "signer_role_option_assinar", 500)
        if role_option is None:
            try:
                dropdown.click(timeout=3_000, no_wait_after=True)
            except PlaywrightTimeoutError:
                # Clicksign can render the listbox before Playwright's click settles.
                pass
            role_option = wait_for_candidate(page, "signer_role_option_assinar", 4_000)
        if role_option is None:
            try:
                dropdown.focus(timeout=2_000)
                page.keyboard.press("Enter")
            except Exception:
                try:
                    dropdown.evaluate("element => element.click()")
                except Exception:
                    pass
            role_option = wait_for_candidate(page, "signer_role_option_assinar", 4_000)
        if role_option is None:
            raise RuntimeError("opção de papel Assinar não encontrada")

        if role_option.get_attribute("type") == "checkbox":
            if not role_option.is_checked():
                try:
                    role_option.check(timeout=4_000)
                except Exception:
                    label_id = role_option.get_attribute("aria-labelledby") or ""
                    label = page.locator(f'[id="{label_id}"]').first if label_id else role_option.locator("xpath=..")
                    label.click(force=True, timeout=4_000)
        elif role_option.get_attribute("role") == "checkbox":
            if role_option.get_attribute("aria-checked") != "true":
                role_option.click(force=True, timeout=4_000)
        else:
            role_option.click(timeout=4_000)

    add_button = wait_for_candidate(scope, "signer_role_add_button", 10_000)
    if add_button is None:
        raise RuntimeError("botão Adicionar do papel de assinatura não encontrado")
    deadline = time.monotonic() + 10
    while add_button.is_disabled() and time.monotonic() < deadline:
        page.wait_for_timeout(200)
    if add_button.is_disabled():
        raise RuntimeError("botão Adicionar do papel de assinatura permaneceu desabilitado")
    add_button.click(timeout=8_000)
    wait_for_signer_listing(page, email)


def select_agenda_contact_row(page: Page, row: Locator) -> None:
    checkbox = row.get_by_role("checkbox").first
    if not checkbox.count():
        checkbox = row.locator('input[type="checkbox"]').first
    if not checkbox.count():
        raise RuntimeError("seletor do contato na agenda indisponível")
    if checkbox.is_checked():
        return
    label_ids = (checkbox.get_attribute("aria-labelledby") or "").split()
    checkbox_id = checkbox.get_attribute("id") or ""
    associated_labels = [page.locator(f'[id="{label_id}"]').first for label_id in label_ids]
    if checkbox_id:
        associated_labels.insert(0, page.locator(f'label[for="{checkbox_id}"]').first)
    associated_labels.append(row.locator("label").first)
    for label in associated_labels:
        try:
            if label.count() and label.is_visible():
                label.click(force=True, timeout=3_000)
                page.wait_for_timeout(150)
                if checkbox.is_checked():
                    return
        except Exception:
            continue

    try:
        if checkbox.is_enabled():
            checkbox.check(timeout=3_000)
            if checkbox.is_checked():
                return
    except Exception:
        pass

    try:
        row_bounds = row.bounding_box()
        checkbox_bounds = checkbox.bounding_box()
        if row_bounds and checkbox_bounds:
            position = {
                "x":checkbox_bounds["x"] - row_bounds["x"] + checkbox_bounds["width"] / 2,
                "y":checkbox_bounds["y"] - row_bounds["y"] + checkbox_bounds["height"] / 2,
            }
            row.click(position=position, force=True, timeout=3_000)
        else:
            row.click(force=True, timeout=3_000)
    except Exception:
        pass
    page.wait_for_timeout(200)
    if not checkbox.is_checked():
        raise RuntimeError("contato encontrado na agenda, mas não foi possível selecioná-lo")


def choose_signer_from_agenda(page: Page, email: str, name_terms: list[str]) -> bool:
    agenda_button = locator_candidates(page, "signer_agenda")
    if agenda_button is None:
        rastrear("[AGENDA] Botão Signatário da agenda não visível")
        return False
    rastrear("[AGENDA] Abrindo agenda de signatários")
    agenda_button.click(timeout=10_000)
    search_field = wait_for_candidate(page, "agenda_signer_search", 6_000)
    rastrear("[AGENDA] Buscando contato por nome do PDF, cadastro e e-mail")
    if search_field is None:
        row = find_agenda_contact(page, email, name_terms, require_name=False)
    else:
        row = None
        for index, term in enumerate(dict.fromkeys(str(value).strip() for value in name_terms if str(value).strip())):
            try:
                fill_first(page, "agenda_signer_search", term)
            except Exception:
                rastrear("[AGENDA] Busca por nome não pôde ser preenchida; tentando outra consulta")
                continue
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                row = find_agenda_contact(page, email, name_terms, require_name=True)
                if row is not None:
                    break
                page.wait_for_timeout(250)
            if row is not None:
                break
            if index == 0 and len(name_terms) > 1:
                rastrear("[AGENDA] Nome do PDF não correspondeu; tentando nome do cadastro")
        if row is None:
            rastrear("[AGENDA] Tentando fallback de busca pelo e-mail")
            try:
                fill_first(page, "agenda_signer_search", email)
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    row = find_agenda_contact(page, email, name_terms, require_name=False)
                    if row is not None:
                        break
                    page.wait_for_timeout(250)
            except Exception:
                row = find_agenda_contact(page, email, name_terms, require_name=False)
    if row is None:
        cancel = locator_candidates(page, "agenda_cancel")
        if cancel is not None:
            cancel.click(timeout=5_000)
        rastrear("[AGENDA] Signatário não encontrado; verificando cadastro automático")
        return False

    rastrear("[AGENDA] Signatário correspondente encontrado; selecionando contato existente")
    rastrear("[AGENDA] Ativando checkbox associado ao contato selecionado")
    select_agenda_contact_row(page, row)

    dialogs = page.locator('[role="dialog"], [aria-modal="true"]')
    scope: Page | Locator = dialogs.last if dialogs.count() else page
    click_first(scope, "advance")
    select_signer_role_and_add(page, email)
    wait_for_signer_listing(page, email)
    return True


def add_signer_to_envelope(page: Page, item: Any, pdf_path: Path, allow_new_signer: bool = True) -> bool:
    rastrear("[ETAPA 5] Buscando signatário na agenda ou abrindo Signatário novo")
    name = str(row_value(item, "nome", "") or "")
    email = str(row_value(item, "email_principal", "") or "")
    cpf = str(row_value(item, "cpf", "") or "")
    if not email:
        raise RuntimeError("e-mail do signatário ausente")

    pdf_stem = Path(pdf_path).stem
    filename_name = pdf_stem.rsplit("_", 1)[0] if "_" in pdf_stem else pdf_stem
    agenda_names = list(dict.fromkeys([filename_name, name]))
    if choose_signer_from_agenda(page, email, agenda_names):
        return True
    if not allow_new_signer:
        raise RuntimeError("Signatário não encontrado na agenda (cadastro automático desativado)")
    new_signer = locator_candidates(page, "add_signer")
    if new_signer is None:
        raise RuntimeError("seletor de novo signatário não encontrado")
    new_signer.click(timeout=10_000)
    fill_first(page, "signer_name", name)
    fill_first(page, "signer_email", email)
    cpf_field = locator_candidates(page, "signer_cpf")
    if cpf and cpf_field is not None:
        cpf_field.fill(cpf, timeout=8_000)
    set_email_authentication(page)
    click_first(page, "advance")
    select_signer_role_and_add(page, email)
    return True


def select_observer_notification(page: Page) -> None:
    dropdown = locator_candidates(page, "observer_notification")
    if dropdown is None:
        raise RuntimeError("seletor de notificação do observador não encontrado")
    try:
        if dropdown.evaluate("element => element.tagName.toLowerCase()") == "select":
            options = dropdown.locator("option").all()
            selected = None
            fallback = None
            for option in options:
                label = " ".join(option.inner_text().split())
                value = option.get_attribute("value") or ""
                if not value or re.search(r"selecione", label, re.I):
                    continue
                fallback = fallback or option
                if re.search(r"ao finalizar", label, re.I):
                    selected = option
                    break
            selected = selected or fallback
            if selected is None:
                raise RuntimeError("opção de notificação indisponível")
            dropdown.select_option(value=selected.get_attribute("value"), timeout=8_000)
            return
        dropdown.click(timeout=8_000)
        options = page.locator('[role="option"]')
        candidates = []
        for index in range(min(options.count(), 20)):
            option = options.nth(index)
            if not option.is_visible():
                continue
            label = " ".join(option.inner_text(timeout=500).split())
            if label and not re.search(r"selecione", label, re.I):
                candidates.append((option, label))
        if not candidates:
            raise RuntimeError("opções de notificação indisponíveis")
        selected = next((option for option, label in candidates if re.search(r"ao finalizar", label, re.I)), candidates[0][0])
        selected.click(timeout=8_000)
    except Exception as error:
        if isinstance(error, RuntimeError):
            raise
        raise RuntimeError("falha ao selecionar notificação do observador") from error


def add_observer_to_envelope(page: Page, email: str) -> None:
    email_field = locator_candidates(page, "observer_email")
    if email_field is None:
        click_first(page, "observer_section")
        email_field = wait_for_candidate(page, "observer_email", 8_000)
    if email_field is None:
        raise RuntimeError("campo de e-mail observador não encontrado")
    fill_first(page, "observer_email", email)
    select_observer_notification(page)
    checkbox = locator_candidates(page, "observer_finalized_checkbox")
    if checkbox is None:
        raise RuntimeError("checkbox de documento finalizado do observador não encontrado")
    ensure_custom_checkbox_checked(page, checkbox)
    add_button = wait_for_candidate(page, "observer_add_plus", 10_000)
    if add_button is None:
        raise RuntimeError("botão Adicionar observador não encontrado")
    add_deadline = time.monotonic() + 10
    while add_button.is_disabled() and time.monotonic() < add_deadline:
        page.wait_for_timeout(200)
    if add_button.is_disabled():
        raise RuntimeError("botão Adicionar observador permaneceu desabilitado")
    add_button.click(timeout=8_000)
    click_first(page, "observer_confirm", optional=True)


def ensure_custom_checkbox_checked(page: Page, checkbox: Locator) -> None:
    if checkbox.is_checked():
        return
    label_ids = (checkbox.get_attribute("aria-labelledby") or "").split()
    checkbox_id = checkbox.get_attribute("id") or ""
    labels = [page.locator(f'[id="{label_id}"]').first for label_id in label_ids]
    if checkbox_id:
        labels.insert(0, page.locator(f'label[for="{checkbox_id}"]').first)
    try:
        labels.append(checkbox.locator("xpath=ancestor::label[1]"))
    except Exception:
        pass
    for label in labels:
        try:
            if not label.count() or not label.is_visible():
                continue
            label.evaluate("element => element.click()")
            page.wait_for_timeout(150)
            if checkbox.is_checked():
                return
        except Exception:
            continue
    try:
        checkbox.evaluate("element => element.click()")
        page.wait_for_timeout(150)
    except Exception:
        pass
    if not checkbox.is_checked():
        raise RuntimeError("checkbox Receber o documento finalizado não foi marcado")


def confirmar_modal_envio(page: Page, wait_seconds: float = 5.0) -> bool:
    deadline = time.monotonic() + max(wait_seconds, 0.2)
    while time.monotonic() < deadline:
        dialogs = page.locator('[role="dialog"], [aria-modal="true"]')
        try:
            for index in range(min(dialogs.count(), 4)):
                dialog = dialogs.nth(index)
                if not dialog.is_visible():
                    continue
                confirm = locator_candidates(dialog, "final_send_confirm")
                if confirm is not None and not confirm.is_disabled():
                    confirm.click(timeout=8_000)
                    rastrear("[ETAPA 8] Modal de confirmação de envio clicado")
                    return True
        except Exception:
            pass
        page.wait_for_timeout(250)
    return False


def native_button_is_disabled(button: Locator) -> bool:
    try:
        tag = button.evaluate("element => element.tagName.toLowerCase()")
        if tag in {"button", "input"}:
            return bool(button.evaluate("element => Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true'"))
    except Exception:
        pass
    return button.is_disabled()


def enviar_documento(page: Page, item: Any, competency: Any, pdf_path: Path, dry_run: bool) -> str | None:
    rastrear("[ETAPA 2] Aguardando dashboard e botão Adicionar documentos")
    folder_reference = str(row_value(competency, "pasta_clicksign_url", "") or row_value(competency, "clicksign_folder_url", "") or "").strip()
    base_url = os.getenv("CLICKSIGN_URL", "").strip() or DEFAULT_CLICKSIGN_URL
    navigation_url = folder_reference if urlparse(folder_reference).scheme in {"http", "https"} else base_url
    if urlparse(folder_reference).scheme in {"http", "https"} or not is_clicksign_app(page):
        page.goto(navigation_url, wait_until="domcontentloaded", timeout=45_000)
    try:
        page.wait_for_load_state("networkidle", timeout=15_000)
    except PlaywrightTimeoutError:
        pass
    if urlparse(page.url).hostname == "app.clicksign.com":
        fechar_modais_promocionais(page)
    if is_clicksign_accounts_page(page):
        account_id = (
            os.getenv("CLICKSIGN_ACCOUNT_ID", "").strip()
            or clicksign_account_id_from_url(navigation_url)
            or DEFAULT_CLICKSIGN_ACCOUNT_ID
        )
        rastrear("[ETAPA 2] Página de seleção de contas detectada; selecionando conta")
        select_clicksign_account(page, account_id)
        try:
            page.wait_for_load_state("networkidle", timeout=15_000)
        except PlaywrightTimeoutError:
            pass
    if locator_candidates(page, "upload_trigger") is None:
        try:
            page.wait_for_selector('text="Adicionar documentos"', timeout=15_000)
        except PlaywrightTimeoutError:
            account_id = (
                os.getenv("CLICKSIGN_ACCOUNT_ID", "").strip()
                or clicksign_account_id_from_url(navigation_url)
                or DEFAULT_CLICKSIGN_ACCOUNT_ID
            )
            dashboard_url = f"https://app.clicksign.com/app/dashboard/accounts/{account_id}/dashboard"
            if page.url != dashboard_url:
                rastrear("[ETAPA 2] Abrindo dashboard direto como fallback para localizar Adicionar documentos")
                page.goto(dashboard_url, wait_until="domcontentloaded", timeout=45_000)
                try:
                    page.wait_for_load_state("networkidle", timeout=15_000)
                except PlaywrightTimeoutError:
                    pass
                fechar_modais_promocionais(page)
            if locator_candidates(page, "upload_trigger") is None and wait_for_candidate(page, "new_envelope", 5_000) is None:
                raise RuntimeError("botão Adicionar documentos não encontrado no dashboard Clicksign")
    upload_pdf_with_file_chooser(page, pdf_path)
    rastrear("[ETAPA 3] Aguardando confirmação visual Upload concluído")
    try:
        page.wait_for_selector('text="Upload concluído"', timeout=30_000)
    except PlaywrightTimeoutError as error:
        raise RuntimeError("Clicksign não confirmou Upload concluído em 30 segundos") from error
    try:
        page.wait_for_load_state("networkidle", timeout=20_000)
    except PlaywrightTimeoutError:
        pass
    select_current_folder(page, folder_reference)
    rastrear("[ETAPA 4] Aguardando tela de Signatários")
    if wait_for_candidate(page, "signers_heading", 1_500) is None:
        click_first(page, "advance", optional=True)
    if wait_for_candidate(page, "signers_heading", 20_000) is None:
        raise RuntimeError("tela de signatários não carregou")
    allow_new_signer = bool(int(row_value(competency, "cadastrar_novo_signatario", 1) or 0))
    add_signer_to_envelope(page, item, pdf_path, allow_new_signer)
    subject_field = wait_for_candidate(page, "subject", 1_500)
    if subject_field is None:
        click_first(page, "advance", optional=True)
        subject_field = wait_for_candidate(page, "subject", 20_000)
    if subject_field is None:
        raise RuntimeError("tela de mensagem do envelope não carregou")
    rastrear("[ETAPA 6] Preenchendo Assunto e Mensagem do e-mail")
    competence_label = f"{row_value(competency, 'mes', '')}/{row_value(competency, 'ano', '')}"
    subject = str(row_value(competency, "assunto_email", "") or f"Recibo de Prebenda - {competence_label}")
    message = str(row_value(competency, "mensagem_mes", "") or row_value(competency, "mensagem_email", "") or f"Olá! Segue o recibo de prebenda referente a {competence_label} para assinatura eletrônica.")
    fill_first(page, "subject", subject)
    fill_first(page, "message", message)
    ensure_reminders(page)
    observer_email = str(row_value(competency, "email_observador", "") or "").strip()
    if observer_email:
        rastrear("[ETAPA 7] Configurando Observador (se informado na competência)")
        add_observer_to_envelope(page, observer_email)
    else:
        rastrear("[ETAPA 7] Observador não configurado; etapa opcional ignorada")
    if dry_run:
        return None
    rastrear("[ETAPA 8] Verificando botão Enviar habilitado e enviando envelope")
    rastrear("[ETAPA 8] Localizando button[data-testid=finishEnvelopeButton]")
    dispatch_button = wait_for_candidate(page, "dispatch", 20_000)
    if dispatch_button is None:
        raise RuntimeError("botão de envio ausente")
    rastrear("[ETAPA 8] Botão final localizado; aguardando habilitação")
    enabled_deadline = time.monotonic() + 20
    while native_button_is_disabled(dispatch_button) and time.monotonic() < enabled_deadline:
        page.wait_for_timeout(250)
    if native_button_is_disabled(dispatch_button):
        disabled = dispatch_button.get_attribute("disabled")
        aria_disabled = dispatch_button.get_attribute("aria-disabled")
        raise RuntimeError(f"botão finishEnvelopeButton desabilitado no próprio elemento (disabled={bool(disabled)}, aria-disabled={aria_disabled or 'ausente'})")
    rastrear("[ETAPA 8] Botão final habilitado; clicando Enviar")
    fallback_reference = pdf_path.name
    try:
        dispatch_button.scroll_into_view_if_needed(timeout=5_000)
        page.wait_for_timeout(300)
        try:
            dispatch_button.click(timeout=8_000)
        except Exception:
            dispatch_button.evaluate("element => element.click()")
        page.wait_for_timeout(800)
    except Exception as error:
        raise DispatchMayHaveSucceeded(extract_envelope_reference(page, navigation_url) or fallback_reference) from error
    confirmar_modal_envio(page)
    return wait_for_dispatch_confirmation(page, navigation_url, fallback_reference)


def r2_configured() -> bool:
    return all((os.getenv(name) or "").strip() for name in ("R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"))


def _get_r2_client():
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url=(os.getenv("R2_ENDPOINT") or "").strip(),
        aws_access_key_id=(os.getenv("R2_ACCESS_KEY_ID") or "").strip(),
        aws_secret_access_key=(os.getenv("R2_SECRET_ACCESS_KEY") or "").strip(),
        region_name="auto",
        config=Config(signature_version="s3v4"),
    )


def load_clicksign_session_from_r2() -> dict[str, Any] | None:
    if not r2_configured():
        return None
    try:
        key = (os.getenv("CLICKSIGN_R2_SESSION_KEY") or "sessao/clicksign_storage_state.json").strip()
        resp = _get_r2_client().get_object(Bucket=(os.getenv("R2_BUCKET") or "").strip(), Key=key)
        raw = resp["Body"].read().decode("utf-8")
        data = json.loads(raw)
        if isinstance(data, dict) and data.get("cookies"):
            rastrear("[AUTH] Sessão Clicksign carregada do Cloudflare R2")
            return data
    except Exception:
        return None
    return None


def notify_sheet_sent(item: Any) -> bool:
    """Notifica o Google Apps Script da planilha para marcar enviado em Validacao de assinatura e Cadastro de Pessoa."""
    url = (os.getenv("APPS_SCRIPT_PLANILHA_URL") or "").strip()
    token = (os.getenv("PLANILHA_WEBHOOK_TOKEN") or "").strip()
    if not url or not token:
        return False
    try:
        payload = {
            "token": token,
            "action": "marcar_enviado",
            "nome": str(item["nome"] or "").strip(),
            "cpf": re.sub(r"\D", "", str(item["cpf"] or "")),
        }
        req = Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(req, timeout=15) as resp:
            if 200 <= resp.status < 300:
                rastrear("[PLANILHA] Envio registrado via Apps Script")
                return True
    except Exception as err:
        rastrear(f"[PLANILHA] Aviso: não foi possível registrar na planilha ({type(err).__name__})")
    return False


def save_clicksign_session_to_r2(context: Any) -> bool:
    if not r2_configured() or context is None:
        return False
    try:
        state = context.storage_state()
        filtered = {
            "cookies": [c for c in state.get("cookies", []) if "clicksign" in str(c.get("domain", "")).lower()],
            "origins": [],
        }
        if not filtered["cookies"]:
            return False
        key = (os.getenv("CLICKSIGN_R2_SESSION_KEY") or "sessao/clicksign_storage_state.json").strip()
        _get_r2_client().put_object(
            Bucket=(os.getenv("R2_BUCKET") or "").strip(),
            Key=key,
            Body=json.dumps(filtered, separators=(",", ":")).encode("utf-8"),
            ContentType="application/json",
        )
        rastrear("[AUTH] Cookies Clicksign renovados e salvos no Cloudflare R2")
        return True
    except Exception as error:
        rastrear(f"[AUTH] Falha ao salvar sessão renovada no R2 ({type(error).__name__})")
        return False


def download_pdf_from_r2(key: str, dest_path: Path) -> bool:
    if not r2_configured():
        return False
    try:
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
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        object_key = str(key).replace("\\", "/").lstrip("/")
        client.download_file((os.getenv("R2_BUCKET") or "").strip(), object_key, str(dest_path))
        return dest_path.is_file() and dest_path.stat().st_size > 0
    except Exception as error:
        rastrear(f"[R2] falha ao baixar PDF ({type(error).__name__})")
        return False


def safe_pdf_path(value: str | None, competency: Any | None = None) -> Path | None:
    if value is None or not str(value).strip():
        return None
    normalized = os.path.normpath(str(value).strip().replace("\\", os.sep).replace("/", os.sep))
    receipts_root = (BASE_DIR / "recibos").resolve()
    source = Path(normalized)
    candidate = source.resolve() if source.is_absolute() else (BASE_DIR / source).resolve()
    candidates = [candidate]
    filename = source.name
    if filename and competency is not None:
        month = str(row_value(competency, "mes", "") or "").strip()
        year = str(row_value(competency, "ano", "") or "").strip()
        if month and year:
            fallback = (receipts_root / os.path.normpath(f"{month}-{year}") / filename).resolve()
            if fallback != candidate:
                candidates.append(fallback)
    for option in candidates:
        try:
            option.relative_to(receipts_root)
        except ValueError:
            continue
        if option.suffix.lower() == ".pdf" and option.is_file():
            return option
    if r2_configured():
        for option in candidates:
            try:
                option.relative_to(receipts_root)
            except ValueError:
                continue
            if option.suffix.lower() == ".pdf" and download_pdf_from_r2(str(value).strip(), option):
                return option
    return None


def update_item_error(connection: sqlite3.Connection, item_id: int, attempts: int, code: str, summary: str | None = None) -> None:
    final = attempts >= MAX_ATTEMPTS
    connection.execute(
        "UPDATE prebendas_mensais SET tentativas=?,status_envio=?,codigo_erro=?,ultimo_erro=?,instrucao_resolucao=? WHERE id=?",
        (attempts, "ERRO" if final else "PENDENTE", code, summary or "Falha no processamento automático do Clicksign.", "Revise o PDF e os dados do signatário e tente novamente.", item_id),
    )
    connection.commit()


def register_item_exception(connection: sqlite3.Connection, item_id: int, attempts: int, code: str, error: BaseException, formatted_traceback: str, item: Any = None) -> None:
    diagnostic = safe_exception_diagnostic(error)
    sanitized_traceback = sanitize_traceback_text(formatted_traceback, item)
    rastrear(f"[EXCEÇÃO] {diagnostic}\n{sanitized_traceback}")
    update_item_error(connection, item_id, min(attempts, MAX_ATTEMPTS), code, f"Erro técnico: {diagnostic}.")
    set_worker_message(connection, f"Erro técnico: {diagnostic}.")
    log(f"falha técnica no item: {diagnostic}", attempts)


def process_pending(connection: sqlite3.Connection, page: Page, control: sqlite3.Row, dry_run: bool = False, only_competency: int | None = None) -> tuple[int, int]:
    competency_id = only_competency or control["competencia_id"]
    competency = get_competency(connection, int(competency_id) if competency_id else None)
    if competency is None:
        set_worker_message(connection, "Nenhuma competência ativa selecionada.")
        log("nenhuma competência selecionada")
        return 0, 0
    set_worker_message(connection, "Conectado ao Clicksign; verificando recibos pendentes...")
    cutoff_value = control["parar_ate_linha"] if control["parar_ate_linha"] is not None else control["parar_na_linha"]
    cutoff = None
    if cutoff_value is not None and str(cutoff_value).strip():
        try:
            numeric_cutoff = float(cutoff_value)
            if not numeric_cutoff.is_integer() or numeric_cutoff < 1:
                raise ValueError("parar_ate_linha inválido")
            cutoff = int(numeric_cutoff)
        except (TypeError, ValueError, OverflowError):
            set_worker_message(connection, "Erro técnico: limite Parar até a linha inválido.")
            log("limite Parar até a linha inválido")
            return 0, 1
    continue_on_error = control["continuar_no_erro"]
    if continue_on_error is None:
        continue_on_error = 1 if control["modo_erro"] == "CONTINUAR" else 0
    rows = connection.execute(
        """SELECT p.id,p.caminho_pdf,p.ordem_linha,p.tentativas,m.nome,m.cpf,m.email_principal,m.situacao_ativo,m.nao_enviar_padrao
           FROM prebendas_mensais p JOIN missionarios m ON m.id=p.missionario_id
           WHERE p.competencia_id=? AND p.status_envio='PENDENTE' AND p.caminho_pdf IS NOT NULL
             AND COALESCE(m.situacao_ativo,1)=1 AND COALESCE(m.nao_enviar_padrao,0)=0
           ORDER BY p.ordem_linha ASC,p.id ASC""",
        (int(competency["id"]),),
    ).fetchall()
    processed = 0
    failed = 0
    stop_message = None
    if not rows:
        pending_count = connection.execute(
            "SELECT COUNT(*) AS total FROM prebendas_mensais WHERE competencia_id=? AND status_envio='PENDENTE'",
            (int(competency["id"]),),
        ).fetchone()["total"]
        if int(pending_count or 0) == 0:
            status_message = "Nenhum recibo PENDENTE encontrado (verifique competência e Parar até a linha)."
        elif cutoff:
            eligible_line_count = connection.execute(
                "SELECT COUNT(*) AS total FROM prebendas_mensais WHERE competencia_id=? AND status_envio='PENDENTE' AND (ordem_linha IS NULL OR ordem_linha<=?)",
                (int(competency["id"]), int(cutoff)),
            ).fetchone()["total"]
            status_message = f"Nenhum recibo PENDENTE elegível até a linha {int(cutoff)}." if int(eligible_line_count or 0) == 0 else "Há recibos PENDENTE sem PDF válido ou não elegíveis para envio."
        else:
            status_message = "Há recibos PENDENTE sem PDF válido ou não elegíveis para envio."
        set_worker_message(connection, status_message)
        log("fila pendente elegível", 0)
        return 0, 0

    somente_ids_raw = (os.getenv("SOMENTE_IDS") or "").strip()
    only_ids: set[int] = set()
    if somente_ids_raw:
        only_ids = {int(tok) for tok in re.split(r"[,\s;]+", somente_ids_raw) if tok.isdigit()}
        if only_ids:
            rows = [r for r in rows if int(r["id"]) in only_ids]
            log(f"aplicando SOMENTE_IDS: {len(rows)} recibo(s) selecionado(s)")

    lote_limite_raw = (os.getenv("LOTE_LIMITE") or "").strip()
    if lote_limite_raw and not only_ids:
        try:
            lote_limite = int(lote_limite_raw)
            if lote_limite > 0 and len(rows) > lote_limite:
                log(f"aplicando LOTE_LIMITE={lote_limite} sobre {len(rows)} pendentes")
                rows = rows[:lote_limite]
        except ValueError:
            log("LOTE_LIMITE inválido; ignorando limite de lote")

    set_worker_message(connection, f"Conectado ao Clicksign; {len(rows)} recibo(s) elegível(is) na fila.")
    log("itens pendentes elegíveis", len(rows))
    for index, item in enumerate(rows, start=1):
        rastrear("[ETAPA 1] Lendo fila e verificando arquivo PDF em disco")
        try:
            item_id = int(item["id"])
            if not dry_run:
                active_control = query_control(connection)
                if active_control is None or (active_control["status"] != "RODANDO" and int(active_control["ativo"] or 0) != 1):
                    stop_message = "Execução interrompida porque o robô foi pausado."
                    set_worker_message(connection, stop_message)
                    log("fila interrompida por pausa")
                    break
            raw_line = item["ordem_linha"]
            line = None
            if raw_line is not None and str(raw_line).strip():
                numeric_line = float(raw_line)
                if not numeric_line.is_integer():
                    raise ValueError("ordem_linha não é inteira")
                line = int(numeric_line)
            current_attempts = int(item["tentativas"] or 0)
            pdf_path = safe_pdf_path(item["caminho_pdf"], competency)
        except Exception as error:
            attempts = int(row_value(item, "tentativas", 0) or 0) + 1
            register_item_exception(connection, int(row_value(item, "id", 0) or 0), attempts, "QUEUE_ITEM_ERROR", error, traceback.format_exc(), item)
            failed += 1
            if not continue_on_error:
                stop_message = "Fila interrompida no primeiro erro conforme configuração."
                break
            continue
        if not only_ids and cutoff and line is not None and line > int(cutoff):
            stop_message = f"Limite da linha {int(cutoff)} atingido; os recibos restantes continuam pendentes."
            log("limite de linha atingido", int(cutoff))
            break
        if current_attempts >= MAX_ATTEMPTS:
            current_attempts = 0
            connection.execute("UPDATE prebendas_mensais SET tentativas=0 WHERE id=? AND status_envio='PENDENTE'", (item_id,))
            connection.commit()
            log("tentativas reiniciadas para item PENDENTE", 0)
        if pdf_path is None:
            update_item_error(connection, item_id, min(current_attempts + 1, MAX_ATTEMPTS), "PDF_INVALID", "Erro técnico: PDF local ausente ou fora da pasta recibos/.")
            set_worker_message(connection, "Erro técnico: PDF ausente ou inválido.")
            failed += 1
            if not continue_on_error:
                stop_message = "Fila interrompida no primeiro erro conforme configuração."
                break
            continue
        success = False
        for attempt in range(current_attempts + 1, MAX_ATTEMPTS + 1):
            try:
                signer_email_check = str(row_value(item, "email_principal", "") or "").strip()
                signer_name_check = str(row_value(item, "nome", "") or "").strip()
                if not signer_name_check or not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", signer_email_check):
                    if not dry_run:
                        connection.execute(
                            "UPDATE prebendas_mensais SET tentativas=?,status_envio='ERRO',codigo_erro='CADASTRO_INCOMPLETO',ultimo_erro=?,instrucao_resolucao=? WHERE id=?",
                            (attempt, "Missionário sem nome ou e-mail válido no Cadastro Geral.", "Corrija nome/e-mail no Cadastro Geral ou marque 'Não enviar' antes de retomar a fila.", item_id),
                        )
                        connection.commit()
                    line_label = f"linha {line}" if line is not None else f"item {item_id}"
                    stop_message = f"Fila travada ({line_label}): missionário sem nome ou e-mail válido no Cadastro Geral. Corrija o cadastro ou marque 'Não enviar' para continuar."
                    set_worker_message(connection, stop_message)
                    rastrear(f"[TRAVA] {stop_message}")
                    failed += 1
                    success = False
                    break
                set_worker_message(connection, f"Enviando recibo {index} de {len(rows)} (tentativa {attempt}/{MAX_ATTEMPTS})...")
                log("iniciando recibo da fila", index)
                envelope_id = enviar_documento(page, item, competency, pdf_path, dry_run)
                if dry_run:
                    processed += 1
                    success = True
                    set_worker_message(connection, f"Simulação concluída para o recibo {index}.")
                    break
                connection.execute(
                    "UPDATE prebendas_mensais SET tentativas=?,status_envio='AGUARDANDO_ASSINATURA',clicksign_envelope_id=?,data_envio=CURRENT_TIMESTAMP,codigo_erro=NULL,ultimo_erro=NULL,instrucao_resolucao=NULL WHERE id=?",
                    (attempt, envelope_id, int(item["id"])),
                )
                connection.commit()
                processed += 1
                success = True
                set_worker_message(connection, "Enviado com sucesso; aguardando assinatura.")
                log("envio confirmado", processed)
                notify_sheet_sent(item)
                break
            except DispatchMayHaveSucceeded as error:
                connection.execute(
                    "UPDATE prebendas_mensais SET tentativas=?,status_envio='AGUARDANDO_ASSINATURA',clicksign_envelope_id=?,data_envio=CURRENT_TIMESTAMP,codigo_erro='CONFIRMACAO_AMBIGUA',ultimo_erro='Envio submetido; confirmação visual pendente.',instrucao_resolucao='Sincronize a pasta Clicksign antes de reenviar.' WHERE id=?",
                    (attempt, error.envelope_reference, int(item["id"])),
                )
                connection.commit()
                processed += 1
                success = True
                set_worker_message(connection, "Envio submetido; aguardando confirmação/sincronização do Clicksign.")
                log("envio submetido com confirmação pendente", processed)
                break
            except Exception as error:
                if not dry_run:
                    register_item_exception(connection, item_id, attempt, "CLICKSIGN_UI_ERROR", error, traceback.format_exc(), item)
                else:
                    diagnostic = safe_exception_diagnostic(error)
                    sanitized_traceback = sanitize_traceback_text(traceback.format_exc(), item)
                    rastrear(f"[EXCEÇÃO] {diagnostic}\n{sanitized_traceback}")
                    log(f"falha técnica durante dry-run: {diagnostic}", attempt)
                if attempt == MAX_ATTEMPTS:
                    failed += 1
        if stop_message:
            break
        if not success and not continue_on_error:
            stop_message = "Fila interrompida no primeiro erro conforme configuração."
            break
    if stop_message:
        set_worker_message(connection, stop_message)
        if not dry_run:
            set_worker_history(connection, "send", f"{processed} enviado(s) · {failed} falha(s) · interrompido")
    elif processed or failed:
        summary = f"{processed} enviado(s) · {failed} falha(s)"
        set_worker_message(connection, f"Disparos concluídos: {processed} enviado(s), {failed} falha(s).")
        if not dry_run:
            set_worker_history(connection, "send", summary)
    else:
        set_worker_message(connection, "Fila verificada; nenhum item foi processado.")
        if not dry_run:
            set_worker_history(connection, "send", "0 enviado(s) · nenhum item elegível")
    return processed, failed


def limpar_pdfs_antigos(dias: int = 90, connection: sqlite3.Connection | None = None) -> int:
    receipts_root = ROOT / "recibos"
    if not receipts_root.is_dir():
        return 0
    owns_connection = connection is None
    db = connection or connect_db()
    cutoff = time.time() - max(0, int(dias)) * 24 * 60 * 60
    removed = 0
    try:
        for path in receipts_root.rglob("*"):
            if path.is_symlink() or not path.is_file() or path.suffix.lower() != ".pdf":
                continue
            try:
                if path.stat().st_mtime >= cutoff:
                    continue
                relative_path = f"recibos/{path.relative_to(receipts_root).as_posix()}"
                result = db.execute(
                    "SELECT COUNT(*) AS total, SUM(CASE WHEN status_envio='ASSINADO' THEN 1 ELSE 0 END) AS assinados FROM prebendas_mensais WHERE replace(caminho_pdf, char(92), '/') = ?",
                    (relative_path,),
                ).fetchone()
                total = int(result["total"] or 0)
                signed = int(result["assinados"] or 0)
                if total == 0 or signed != total:
                    continue
                path.unlink()
                db.execute(
                    "UPDATE prebendas_mensais SET caminho_pdf=NULL WHERE replace(caminho_pdf, char(92), '/') = ? AND status_envio='ASSINADO'",
                    (relative_path,),
                )
                removed += 1
            except OSError:
                continue
        db.commit()
        return removed
    finally:
        if owns_connection:
            db.close()


def mark_robot_stopped(connection: sqlite3.Connection) -> None:
    connection.execute("UPDATE controle_robo SET status='PARADO',ativo=0,acao_pendente=NULL,atualizado_em=CURRENT_TIMESTAMP WHERE id=1")
    connection.commit()


def release_worker_lock() -> None:
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        try:
            lock = json.loads(WORKER_LOCK_PATH.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except Exception:
            time.sleep(0.1)
            continue
        if int(lock.get("workerPid") or 0) == os.getpid():
            try:
                WORKER_LOCK_PATH.unlink()
            except FileNotFoundError:
                pass
            return
        if lock.get("workerPid") is not None:
            return
        time.sleep(0.1)


def row_matches_receipt(page_row: Locator, item: sqlite3.Row) -> bool:
    envelope_id = str(item["clicksign_envelope_id"] or "").strip()
    filename = Path(str(item["caminho_pdf"] or "")).name.strip()
    missionary_name = str(item["nome"] or "").strip()
    if not filename and not missionary_name and not envelope_id:
        return False
    try:
        text = page_row.inner_text(timeout=2_000).casefold()
        hrefs = [link.get_attribute("href") or "" for link in page_row.locator("a[href]").all()]
        if filename and filename.casefold() in text:
            return True
        if filename and any(filename.casefold() in href.casefold() for href in hrefs):
            return True
        if envelope_id:
            identifier = envelope_id.rstrip("/").rsplit("/", 1)[-1]
            if identifier and (identifier.casefold() in text or any(identifier.casefold() in href.casefold() for href in hrefs)):
                return True
        return bool(missionary_name and missionary_name.casefold() in text)
    except Exception:
        return False


def current_list_matches(page: Page, item: sqlite3.Row) -> tuple[bool, str]:
    rows = page.locator(SELECTORS["envelope_rows"][0][1])
    try:
        count = min(rows.count(), 1000)
    except Exception:
        return False, ""
    for index in range(count):
        row = rows.nth(index)
        try:
            if not row_matches_receipt(row, item):
                continue
            text = row.inner_text(timeout=2_000)
            for key, result in (("signed_status", "ASSINADO"), ("cancelled_status", "CANCELADO"), ("rejected_status", "RECUSADO")):
                status = locator_candidates(row, key)
                status_text = status.inner_text(timeout=1_000) if status is not None else ""
                if re.search(r"assinado|finalizado|conclu.do|signed|completed", status_text or text, re.I) and result == "ASSINADO":
                    return True, result
                if re.search(r"cancelad|cancelled", status_text or text, re.I) and result == "CANCELADO":
                    return True, result
                if re.search(r"recusad|rejeitad|declined", status_text or text, re.I) and result == "RECUSADO":
                    return True, result
            return True, ""
        except Exception:
            continue
    return False, ""


def click_list_section(page: Page, selector_key: str) -> bool:
    changed = click_first(page, selector_key, optional=True)
    if changed:
        page.wait_for_timeout(400)
    compact = locator_candidates(page, "compact_list")
    if compact is not None:
        try:
            compact.click(timeout=3_000)
            page.wait_for_timeout(250)
        except Exception:
            pass
    return changed


def scan_receipt_section(page: Page, pending: dict[int, sqlite3.Row], section_key: str, section_status: str) -> list[tuple[int, str]]:
    if not click_list_section(page, section_key):
        return []
    refused_only = False
    if section_status == "RECUSADO":
        refused_checkbox = locator_candidates(page, "rejected_only_checkbox")
        if refused_checkbox is not None:
            try:
                if not refused_checkbox.is_checked():
                    refused_checkbox.check(timeout=4_000)
                    page.wait_for_timeout(350)
                refused_only = refused_checkbox.is_checked()
            except Exception:
                refused_only = False
        if not refused_only:
            return []
    updates = []
    for item_id, item in list(pending.items()):
        matched, discovered_status = current_list_matches(page, item)
        if not matched:
            continue
        status = discovered_status or (section_status if section_status != "RECUSADO" or refused_only else "")
        if status:
            updates.append((item_id, status))
            pending.pop(item_id, None)
    return updates


def normalize_report_value(value: Any) -> str:
    text = str(value or "").strip().casefold()
    decomposed = unicodedata.normalize("NFD", text)
    return " ".join("".join(char for char in decomposed if unicodedata.category(char) != "Mn").split())


def report_rows_from_csv(path: Path) -> list[dict[str, Any]]:
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
    sample = text[:8192]
    try:
        delimiter = csv.Sniffer().sniff(sample, delimiters=";,").delimiter
    except csv.Error:
        delimiter = ";" if sample.count(";") > sample.count(",") else ","
    reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
    return [{normalize_report_value(key):value for key, value in row.items() if key is not None} for row in reader]


def report_rows_from_xlsx(path: Path) -> list[dict[str, Any]]:
    from openpyxl import load_workbook

    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        for sheet in workbook.worksheets:
            values = iter(sheet.iter_rows(values_only=True))
            for _ in range(20):
                headers = next(values, None)
                if headers is None:
                    break
                normalized_headers = [normalize_report_value(value) for value in headers]
                if "nome do documento" in normalized_headers and "status do documento" in normalized_headers:
                    return [dict(zip(normalized_headers, row)) for row in values]
        raise RuntimeError("cabeçalho do relatório XLSX não encontrado")
    finally:
        workbook.close()


def wait_for_report_form(page: Page, timeout_ms: int = 1_000) -> bool:
    return wait_for_candidate(page, "report_start_date", timeout_ms) is not None


def wait_for_page_idle(page: Page, timeout_ms: int = 20_000) -> None:
    try:
        page.wait_for_load_state("networkidle", timeout=timeout_ms)
    except PlaywrightTimeoutError:
        pass


def start_document_report(page: Page, competency: Any) -> None:
    if not wait_for_report_form(page):
        opened = click_first(page, "view_report", optional=True)
        if not opened and click_first(page, "reports_menu", optional=True):
            opened = click_first(page, "report_documents", optional=True)
            if not opened:
                opened = click_first(page, "report_access_documents", optional=True)
        if opened:
            wait_for_page_idle(page)

        if not wait_for_report_form(page, 2_000):
            candidates = [
                page.url,
                str(row_value(competency, "pasta_clicksign_url", "") or ""),
                str(row_value(competency, "clicksign_folder_url", "") or ""),
                os.getenv("CLICKSIGN_URL", ""),
            ]
            account_id = next((found for candidate in candidates if (found := clicksign_account_id_from_url(candidate))), None)
            if account_id:
                report_url = f"https://app.clicksign.com/accounts/{account_id}/reports/documents"
                rastrear("[SYNC] Abrindo rota direta do Relatório de Documentos da conta")
                response = page.goto(report_url, wait_until="domcontentloaded", timeout=45_000)
                if response is not None and response.status >= 400:
                    raise RuntimeError(f"rota direta do relatório retornou HTTP {response.status}")
                wait_for_page_idle(page)

        if not wait_for_report_form(page, 15_000):
            raise RuntimeError("formulário Relatório de Documentos não foi encontrado")

    rastrear("[SYNC] Mantendo o intervalo padrão de criação do Clicksign")
    rastrear("[SYNC] Selecionando limite de 5000 linhas")
    select_report_row_limit(page)
    rastrear("[SYNC] Gerando relatório de documentos")
    click_first(page, "report_generate")
    try:
        page.wait_for_load_state("networkidle", timeout=30_000)
    except PlaywrightTimeoutError:
        pass
    if wait_for_candidate(page, "report_download_csv", 30_000) is None:
        raise RuntimeError("relatório não carregou o botão Baixar CSV")


def download_report_rows(page: Page) -> list[dict[str, Any]]:
    with tempfile.TemporaryDirectory(prefix="clicksign-report-") as temporary_directory:
        csv_path = Path(temporary_directory) / "report.csv"
        csv_button = wait_for_candidate(page, "report_download_csv", 5_000)
        if csv_button is None:
            raise RuntimeError("botão Baixar CSV indisponível")
        rastrear("[SYNC] Baixando relatório em CSV")
        with page.expect_download(timeout=30_000) as download_info:
            csv_button.click(force=True, timeout=10_000)
        download_info.value.save_as(str(csv_path))
        return report_rows_from_csv(csv_path)


def report_value(row: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        normalized_key = normalize_report_value(key)
        if normalized_key in row:
            return row[normalized_key]
    return None


def parse_finalization_date(value: Any) -> str | None:
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return datetime.combine(value, datetime.min.time()).strftime("%Y-%m-%d %H:%M:%S")
    text = str(value or "").strip()
    if not text:
        return None
    for pattern in ("%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M", "%d/%m/%Y", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, pattern).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None


def report_row_matches(row: dict[str, Any], item: Any, competency: Any = None) -> bool:
    document_name = normalize_report_value(report_value(row, "Nome do documento", "Nome Documento", "Documento"))
    email = normalize_report_value(report_value(row, "Email", "E-mail", "E-mail do signatário", "Email do signatário"))
    filename = Path(str(row_value(item, "caminho_pdf", "") or "")).name
    filename_normalized = normalize_report_value(filename)
    stem_normalized = normalize_report_value(Path(filename).stem)
    missionary_name = normalize_report_value(row_value(item, "nome", ""))
    # Exige a competência (ex.: "agosto 2026") no nome do documento para NUNCA misturar meses!
    doc_clean = re.sub(r"[^a-z0-9]+", " ", document_name).strip()
    comp_mes = normalize_report_value(row_value(competency, "mes", "")) if competency else ""
    comp_ano = normalize_report_value(row_value(competency, "ano", "")) if competency else ""
    comp_token = re.sub(r"[^a-z0-9]+", " ", f"{comp_mes} {comp_ano}").strip()
    if document_name:
        if comp_token and comp_token not in doc_clean:
            return False
        name_clean = re.sub(r"[^a-z0-9]+", " ", missionary_name).strip()
        return bool(
            document_name == filename_normalized
            or document_name == stem_normalized
            or (filename_normalized and filename_normalized in document_name)
            or (stem_normalized and stem_normalized in document_name)
            or (comp_token and name_clean and name_clean in doc_clean)
        )
    # Sem nome do documento, nunca cruza só por e-mail quando há competência definida
    if comp_token:
        return False
    item_email = normalize_report_value(row_value(item, "email_principal", ""))
    email_matches = bool(item_email and email and item_email in email)
    return email_matches


def ensure_reports_dashboard(page: Page, competency: Any) -> Page:
    folder_url = str(row_value(competency, "pasta_clicksign_url", "") or row_value(competency, "clicksign_folder_url", "") or "").strip()
    configured_url = os.getenv("CLICKSIGN_URL", "").strip()
    candidates = [page.url, folder_url, configured_url]
    dashboard_candidate = next((candidate for candidate in candidates if is_clicksign_dashboard_url(candidate)), None)
    account_id = (
        os.getenv("CLICKSIGN_ACCOUNT_ID", "").strip()
        or next((found for candidate in candidates if (found := clicksign_account_id_from_url(candidate))), None)
        or DEFAULT_CLICKSIGN_ACCOUNT_ID
    )
    target_url = dashboard_candidate or f"https://app.clicksign.com/app/dashboard/accounts/{account_id}/dashboard"
    existing_dashboard = next((tab for tab in page.context.pages if is_clicksign_dashboard(tab) and f"/accounts/{account_id}/dashboard" in urlparse(tab.url).path), None)
    if existing_dashboard is not None:
        page = existing_dashboard
        rastrear("[SYNC] Reutilizando a aba do dashboard Clicksign da conta configurada")
    elif page.url != target_url:
        rastrear("[SYNC] Abrindo diretamente o dashboard /app/dashboard/accounts/.../dashboard")
        response = page.goto(target_url, wait_until="domcontentloaded", timeout=45_000)
        if response is not None and response.status >= 400:
            raise RuntimeError(f"dashboard da conta retornou HTTP {response.status}")
    try:
        page.wait_for_load_state("networkidle", timeout=15_000)
    except PlaywrightTimeoutError:
        pass
    if is_clicksign_accounts_page(page):
        rastrear("[SYNC] Selecionando a conta Clicksign na página de contas")
        select_clicksign_account(page, account_id)
        if not is_clicksign_dashboard(page):
            rastrear("[SYNC] Abrindo dashboard após selecionar a conta")
            response = page.goto(target_url, wait_until="domcontentloaded", timeout=45_000)
            if response is not None and response.status >= 400:
                raise RuntimeError(f"dashboard da conta retornou HTTP {response.status}")
            try:
                page.wait_for_load_state("networkidle", timeout=15_000)
            except PlaywrightTimeoutError:
                pass
    if not is_clicksign_dashboard(page):
        login_if_needed(page, os.getenv("CLICKSIGN_EMAIL", "").strip(), os.getenv("CLICKSIGN_PASSWORD", ""))
        wait_for_app_page(page, 20_000)
    if not is_clicksign_dashboard(page):
        raise RuntimeError("dashboard Clicksign da conta não ficou acessível")
    fechar_modais_promocionais(page)
    if wait_for_candidate(page, "view_report", 10_000) is None and wait_for_candidate(page, "reports_menu", 2_000) is None:
        raise RuntimeError("dashboard não exibiu atalhos para relatórios")
    return page


def synchronize_signatures(connection: sqlite3.Connection, page: Page, competency_id: int | None) -> int:
    control = query_control(connection)
    selected_id = competency_id or (int(control["competencia_id"]) if control and control["competencia_id"] else None)
    competency = get_competency(connection, selected_id)
    synchronized = 0
    try:
        if not competency:
            set_worker_message(connection, "Nenhuma competência selecionada para sincronização.")
            return 0
        set_worker_message(connection, "Conectado ao Clicksign; abrindo relatório de documentos...")
        page = ensure_reports_dashboard(page, competency)
        start_document_report(page, competency)
        report_rows = download_report_rows(page)
        set_worker_message(connection, "Relatório carregado; cruzando documentos da competência...")
        pending = connection.execute(
            """SELECT p.id,p.caminho_pdf,p.status_envio,m.nome,m.email_principal
               FROM prebendas_mensais p JOIN missionarios m ON m.id=p.missionario_id
               WHERE p.competencia_id=? AND p.status_envio IN ('PENDENTE','ENVIADO','AGUARDANDO_ASSINATURA')""",
            (int(competency["id"]),),
        ).fetchall()
        updated_ids = set()
        for report_row in report_rows:
            status_text = normalize_report_value(report_value(report_row, "Status do documento", "Status"))
            refused = normalize_report_value(report_value(report_row, "Com assinaturas recusadas", "Assinaturas recusadas")) in {"sim", "yes", "true", "1"}
            if "cancelado" in status_text or refused:
                target_status = "ERRO"
            elif "finalizado" in status_text:
                target_status = "ASSINADO"
            elif "em processo" in status_text:
                target_status = "AGUARDANDO_ASSINATURA"
            else:
                continue
            final_date = parse_finalization_date(report_value(report_row, "Data de finalização", "Data de finalizacao"))
            for item in pending:
                item_id = int(item["id"])
                if item_id in updated_ids or not report_row_matches(report_row, item, competency):
                    continue
                if target_status == "ASSINADO":
                    connection.execute(
                        "UPDATE prebendas_mensais SET status_envio='ASSINADO',data_assinatura=COALESCE(?,CURRENT_TIMESTAMP),ultimo_erro=NULL,codigo_erro=NULL WHERE id=?",
                        (final_date, item_id),
                    )
                elif target_status == "ERRO":
                    connection.execute(
                        "UPDATE prebendas_mensais SET status_envio='ERRO',ultimo_erro='Cancelado ou recusado no Clicksign',codigo_erro='CLICKSIGN_CANCELADO_RECUSADO' WHERE id=?",
                        (item_id,),
                    )
                else:
                    connection.execute("UPDATE prebendas_mensais SET status_envio='AGUARDANDO_ASSINATURA' WHERE id=?", (item_id,))
                updated_ids.add(item_id)
                synchronized += 1
        connection.commit()
        set_worker_message(connection, f"Sincronização concluída: {synchronized} item(ns) atualizado(s).")
        set_worker_history(connection, "sync", f"CSV processado · {synchronized} item(ns) atualizado(s)")
        log("linhas do relatório sincronizadas", synchronized)
        return synchronized
    finally:
        connection.execute("UPDATE controle_robo SET acao_pendente=NULL,atualizado_em=CURRENT_TIMESTAMP WHERE id=1 AND acao_pendente='SINCRONIZAR'")
        connection.commit()
def safe_map_text(value: str) -> str | None:
    text = " ".join((value or "").split())
    if not text or len(text) > 100 or PERSONAL_PATTERN.search(text) or not SAFE_UI_LABEL.fullmatch(text):
        return None
    return text


def map_page(page: Page) -> None:
    elements = page.evaluate(
        """() => Array.from(document.querySelectorAll('button,a,[name],[placeholder],[aria-label]')).filter(el => {
          const style = window.getComputedStyle(el);
          return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        }).map(el => ({
          tag: el.tagName.toLowerCase(), text: el.innerText || el.textContent || '',
          name: el.getAttribute('name') || '', placeholder: el.getAttribute('placeholder') || '',
          aria: el.getAttribute('aria-label') || '', inRow: Boolean(el.closest('tr,[role=row],tbody,[role=listitem]'))
        }))"""
    )
    printed: set[tuple[str, str]] = set()
    for element in elements:
        if element["inRow"]:
            continue
        tag = element["tag"]
        label = safe_map_text(element["text"])
        if tag in {"button", "a"} and label:
            printed.add(("BUTTON" if tag == "button" else "LINK", label))
        for attr in ("name", "placeholder", "aria"):
            safe_value = safe_map_text(element[attr])
            if safe_value:
                printed.add((attr.upper(), safe_value))
    for kind, label in sorted(printed):
        print(f"{kind}: {label}")


def resolve_folder_url(connection: sqlite3.Connection, competency_id: int | None) -> str:
    competency = get_competency(connection, competency_id)
    if competency and competency["clicksign_folder_url"]:
        return str(competency["clicksign_folder_url"])
    return os.getenv("CLICKSIGN_URL", "").strip() or DEFAULT_CLICKSIGN_URL


def worker_main(args: argparse.Namespace) -> int:
    load_dotenv(ROOT / ".env")
    login_url = os.getenv("CLICKSIGN_URL", "").strip() or DEFAULT_CLICKSIGN_URL
    email = os.getenv("CLICKSIGN_EMAIL", "").strip()
    password = os.getenv("CLICKSIGN_PASSWORD", "")
    connection = connect_db()
    ensure_worker_columns(connection)
    control = query_control(connection)
    if args.enviar or args.sincronizar:
        set_worker_message(connection, "Worker iniciado; preparando conexão com Clicksign...")
        log("worker iniciado")
    if args.enviar:
        set_worker_message(connection, "Worker iniciado; aguardando o controle do painel mudar para RODANDO...")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not (control and (control["status"] == "RODANDO" or int(control["ativo"] or 0) == 1)):
            time.sleep(0.25)
            control = query_control(connection)
        if not control or (control["status"] != "RODANDO" and int(control["ativo"] or 0) != 1):
            set_worker_message(connection, "Erro técnico: o controle não entrou em RODANDO dentro de 10 segundos.")
            log("controle não entrou em RODANDO", 0)
            mark_robot_stopped(connection)
            connection.close()
            return 1
        set_worker_message(connection, "Controle RODANDO confirmado; iniciando conexão com Clicksign...")
        log("controle RODANDO confirmado")

    if args.sincronizar:
        selected_id = args.competencia_id or (int(control["competencia_id"]) if control and control["competencia_id"] else None)
        sync_count = 0
        sync_succeeded = False
        with sync_playwright() as playwright:
            session = obter_contexto_e_pagina(playwright)
            if session is None:
                set_worker_message(connection, "Erro técnico: Chrome/CDP indisponível. Abra o Chrome e tente novamente.")
                log("conexão Chrome/CDP indisponível")
                try:
                    removed = limpar_pdfs_antigos(connection=connection)
                    log("PDFs antigos removidos", removed)
                except Exception:
                    log("falha na limpeza de PDFs antigos", 1)
                mark_robot_stopped(connection)
                connection.close()
                return 1
            browser, context, page = session
            try:
                set_worker_message(connection, "Conectado ao Chrome; localizando dashboard Clicksign...")
                sync_count = synchronize_signatures(connection, page, selected_id)
                sync_succeeded = True
                log("assinaturas sincronizadas", sync_count)
                if save_clicksign_session_to_r2(context):
                    log("sessao Clicksign atualizada no R2")
            except Exception as error:
                diagnostic = safe_exception_diagnostic(error)
                safe_msg = safe_error_text(error, os.getenv("CLICKSIGN_EMAIL", ""), os.getenv("CLICKSIGN_PASSWORD", ""), os.getenv("TURSO_TOKEN", ""))[:260]
                set_worker_message(connection, f"Erro técnico: {diagnostic} durante a sincronização.")
                log(f"falha na sincronização: {diagnostic} | detalhe: {safe_msg}", 1)
                return 1
            finally:
                try:
                    current = query_control(connection)
                    if current and (current["status"] == "RODANDO" or int(current["ativo"] or 0) == 1):
                        ensure_login(page, login_url, email, password)
                        sent, failed = process_pending(connection, page, current)
                        log("processados", sent)
                        log("falhas", failed)
                except Exception as error:
                    diagnostic = safe_exception_diagnostic(error)
                    set_worker_message(connection, f"Erro técnico: {diagnostic} ao processar fila pendente após sincronização.")
                    log(f"falha no processamento pendente: {diagnostic}", 1)
                try:
                    removed = limpar_pdfs_antigos(connection=connection)
                    log("PDFs antigos removidos", removed)
                    if sync_succeeded:
                        set_worker_message(connection, f"Sincronização concluída: {sync_count} item(ns) atualizado(s); {removed} PDF(s) antigo(s) removido(s).")
                except Exception as error:
                    if sync_succeeded:
                        set_worker_message(connection, f"Sincronização concluída; erro técnico na limpeza ({safe_error_summary(error)}).")
                    log("falha na limpeza de PDFs antigos", 1)
                mark_robot_stopped(connection)
                try:
                    browser.close()
                except Exception:
                    pass
                connection.close()
        return 0

    if args.mapear:
        map_url = login_url or DEFAULT_CLICKSIGN_URL
        with sync_playwright() as playwright:
            session = obter_contexto_e_pagina(playwright)
            if session is None:
                connection.close()
                return 1
            browser, context, page = session
            try:
                interactive_map_login(page, map_url, email, password)
            except Exception as error:
                print(f"Erro técnico ao iniciar modo de mapeamento: {safe_error_text(error, email, password)}", flush=True)
                return 1
            finally:
                try:
                    browser.close()
                except Exception:
                    pass
                connection.close()
        return 0

    one_shot = args.enviar or args.dry_run
    if one_shot:
        with sync_playwright() as playwright:
            session = obter_contexto_e_pagina(playwright)
            if session is None:
                if args.enviar:
                    set_worker_message(connection, "Erro técnico: Chrome/CDP indisponível. Abra o Chrome e tente novamente.")
                    mark_robot_stopped(connection)
                connection.close()
                return 1
            browser, context, page = session
            try:
                if args.enviar:
                    set_worker_message(connection, "Conectado ao Chrome; autenticando no Clicksign...")
                ensure_login(page, login_url, email, password)
                state = query_control(connection)
                if state is None:
                    set_worker_message(connection, "Erro técnico: estado do controle do robô indisponível.")
                    log("controle indisponível", 0)
                    return 1
                if args.enviar:
                    set_worker_message(connection, "Conectado ao Clicksign; verificando a fila da competência...")
                sent, failed = process_pending(connection, page, state, dry_run=args.dry_run, only_competency=args.competencia_id)
                log("simulados" if args.dry_run else "processados", sent)
                log("falhas", failed)
                if args.enviar and not args.dry_run and save_clicksign_session_to_r2(context):
                    log("sessao Clicksign atualizada no R2")
            except Exception as error:
                if args.enviar:
                    set_worker_message(connection, f"Erro técnico: {safe_exception_diagnostic(error)} durante o disparo.")
                log(f"falha no processamento: {safe_exception_diagnostic(error)}", 1)
                return 1
            finally:
                if args.enviar:
                    try:
                        current = query_control(connection)
                        if current and current["acao_pendente"] == "SINCRONIZAR":
                            count = synchronize_signatures(connection, page, int(current["competencia_id"]) if current["competencia_id"] else None)
                            set_worker_message(connection, f"Sincronização pendente concluída: {count} item(ns) atualizado(s).")
                            log("assinaturas sincronizadas", count)
                    except Exception as error:
                        diagnostic = safe_exception_diagnostic(error)
                        set_worker_message(connection, f"Erro técnico: {diagnostic} na sincronização pendente.")
                        log(f"falha na sincronização pendente: {diagnostic}", 1)
                    finally:
                        mark_robot_stopped(connection)
                try:
                    browser.close()
                except Exception:
                    pass
                connection.close()
        return 0

    if not login_url:
        log("CLICKSIGN_URL ausente; configure o ambiente local", 0)
        connection.close()
        return 1
    log("monitoramento iniciado; verificação a cada 3 segundos")
    try:
        with sync_playwright() as playwright:
            session = obter_contexto_e_pagina(playwright)
            if session is None:
                return 1
            browser, context, page = session
            try:
                while True:
                    try:
                        state = query_control(connection)
                        if state is None:
                            time.sleep(POLL_SECONDS)
                            continue
                        action = state["acao_pendente"]
                        if action == "SINCRONIZAR":
                            count = synchronize_signatures(connection, page, int(state["competencia_id"]) if state["competencia_id"] else None)
                            log("assinaturas sincronizadas", count)
                        elif state["status"] == "RODANDO" or int(state["ativo"] or 0) == 1:
                            ensure_login(page, login_url, email, password)
                            sent, failed = process_pending(connection, page, state)
                            if sent or failed:
                                log("processados", sent)
                                log("falhas", failed)
                    except Exception as error:
                        diagnostic = safe_exception_diagnostic(error)
                        set_worker_message(connection, f"Erro técnico: {diagnostic} no ciclo do worker.")
                        log(f"erro temporário no ciclo do worker: {diagnostic}", 1)
                    time.sleep(POLL_SECONDS)
            finally:
                try:
                    browser.close()
                except Exception:
                    pass
    except KeyboardInterrupt:
        log("worker encerrado")
    finally:
        connection.close()
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Worker local para Clicksign")
    parser.add_argument("--enviar", action="store_true", help="processa a fila uma vez")
    parser.add_argument("--sincronizar", action="store_true", help="sincroniza assinaturas uma vez")
    parser.add_argument("--dry-run", action="store_true", help="simula o fluxo sem o clique final de envio")
    parser.add_argument("--mapear", action="store_true", help="mapeia controles genéricos da pasta Clicksign")
    parser.add_argument("--competencia-id", type=int, default=None, help="seleciona a competência")
    return parser.parse_args()


if __name__ == "__main__":
    arguments = parse_args()
    log("processo CLI iniciado")
    exit_code = 0
    try:
        exit_code = worker_main(arguments)
    except Exception as error:
        summary = safe_exception_diagnostic(error)
        log(f"falha fatal no worker: {summary}")
        try:
            recovery_connection = connect_db()
            ensure_worker_columns(recovery_connection)
            set_worker_message(recovery_connection, f"Erro técnico: {summary}.")
            if arguments.enviar or arguments.sincronizar:
                mark_robot_stopped(recovery_connection)
            recovery_connection.close()
        except Exception:
            pass
        exit_code = 1
    finally:
        release_worker_lock()
    raise SystemExit(exit_code)
