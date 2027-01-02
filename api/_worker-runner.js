import { spawn } from "node:child_process";
import { appendFile, open, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getClient } from "./_db.js";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const workerPath = join(projectRoot, "worker.py");
const lockPath = join(projectRoot, ".worker.lock");

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function readLock() {
  try { return JSON.parse(await readFile(lockPath, "utf8")); }
  catch { return null; }
}

async function removeLockFor(workerPid) {
  const current = await readLock();
  if (current && Number(current.workerPid) === Number(workerPid)) {
    try { await unlink(lockPath); } catch {}
  }
}

async function recordWorkerFailure(message) {
  try {
    await getClient().execute({
      sql:"UPDATE controle_robo SET status='PARADO',ativo=0,mensagem_status=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=1 AND status='RODANDO'",
      args:[message],
    });
  } catch {}
  try {
    await appendFile(join(projectRoot, "worker.log"), `${new Date().toISOString()} [runner] ${message}\n`, "utf8");
  } catch {}
}

async function dispararGitHubAction(action, extraInputs = {}) {
  const token = (process.env.GITHUB_TOKEN || "").trim();
  if (!token) {
    throw new Error("GITHUB_TOKEN não configurado nas Environment Variables da Vercel.");
  }
  const repo = (process.env.GITHUB_REPO || "tiassistenciacomunitaria-afk/projeto_prebendas").trim();
  const ref = (process.env.GITHUB_REF || "main").trim();
  const workflowFile = action === "--enviar" ? "robo-enviar.yml" : "robo-sincronizar.yml";

  const controlResult = await getClient().execute("SELECT competencia_id FROM controle_robo WHERE id = 1");
  const competenciaId = controlResult.rows[0]?.competencia_id;
  const inputs = {};
  if (competenciaId !== undefined && competenciaId !== null && String(competenciaId).trim() !== "") {
    inputs.competencia_id = String(competenciaId);
  }
  if (action === "--enviar") {
    inputs.limite_lote = String(process.env.LOTE_LIMITE || "50");
    if (extraInputs && extraInputs.somente_ids) {
      inputs.somente_ids = String(extraInputs.somente_ids);
    }
  }

  const response = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref, inputs }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Falha ao acionar GitHub Actions (${response.status}): ${detail || workflowFile}`);
  }

  await getClient().execute({
    sql: "UPDATE controle_robo SET mensagem_status=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=1",
    args: [action === "--enviar" ? "Lote enviado ao GitHub Actions (Robô 1)." : "Sincronização enviada ao GitHub Actions (Robô 2)."],
  });

  return { started: true, remote: true, workflow: workflowFile, repo, ref };
}

export async function iniciarWorker(action, extraInputs = {}) {
  if (!["--enviar", "--sincronizar"].includes(action)) throw new TypeError("Ação de worker não suportada.");
  if (process.env.VERCEL) return dispararGitHubAction(action, extraInputs);

  let lockHandle;
  let ownsLock = false;
  try {
    lockHandle = await open(lockPath, "wx");
    ownsLock = true;
    await lockHandle.writeFile(JSON.stringify({ ownerPid:process.pid, workerPid:null, action, startedAt:Date.now() }), "utf8");
  } catch (error) {
    if (error?.code !== "EEXIST") {
      try { await lockHandle?.close(); } catch {}
      lockHandle = null;
      if (ownsLock) try { await unlink(lockPath); } catch {}
      throw error;
    }
    const current = await readLock();
    if (!current) return { started:false, alreadyRunning:true };
    const pid = current.workerPid || current.ownerPid;
    if (isProcessAlive(pid)) return { started:false, alreadyRunning:true, pid:Number(pid) };
    try { await unlink(lockPath); } catch {}
    return iniciarWorker(action);
  } finally {
    await lockHandle?.close();
  }

  let child;
  try {
    child = spawn(process.env.PYTHON || "python", [workerPath, action], {
      cwd:projectRoot,
      detached:true,
      stdio:"ignore",
      windowsHide:false,
    });
    let spawnError = null;
    child.once("error", (error) => {
      spawnError = error;
      setTimeout(() => { void removeLockFor(child.pid); }, 100);
      const code = /^[A-Z0-9_]+$/.test(String(error?.code || "")) ? error.code : "SPAWN_ERROR";
      void recordWorkerFailure(`Erro ao iniciar worker Python (${code}); verifique Python/PATH.`);
    });
    child.once("exit", (code) => {
      void removeLockFor(child.pid);
      if (code !== 0 && code !== null) void recordWorkerFailure(`Worker encerrou com código ${Number(code)}; consulte worker.log.`);
    });
    if (!child.pid) throw new Error("Não foi possível obter o PID do worker.");
    const lock = { ownerPid:process.pid, workerPid:child.pid, action, startedAt:Date.now() };
    await writeFile(lockPath, JSON.stringify(lock), { encoding:"utf8", flag:"w" });
    if (spawnError) {
      await removeLockFor(child.pid);
      throw new Error("Não foi possível iniciar o worker Python.");
    }
    child.unref();
    return { started:true, pid:child.pid, action };
  } catch (error) {
    if (child?.pid) {
      try { child.kill(); } catch {}
    }
    try { await unlink(lockPath); } catch {}
    throw error;
  }
}
