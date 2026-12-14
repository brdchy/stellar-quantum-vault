const refreshBtn = document.getElementById("refreshBtn");
const simulateBtn = document.getElementById("simulateBtn");
const lookupSessionBtn = document.getElementById("lookupSessionBtn");
const sessionPkInput = document.getElementById("sessionPkInput");
const sessionOutput = document.getElementById("sessionOutput");
const contractLink = document.getElementById("contractLink");
const xlmBalance = document.getElementById("xlmBalance");
const rootNonce = document.getElementById("rootNonce");
const vaultStatus = document.getElementById("vaultStatus");
const timeline = document.getElementById("timeline");
const simContractBanner = document.getElementById("simContractBanner");

let activeContractId = "";

async function loadStatus(contractId = "", sessionPk = "") {
  const params = new URLSearchParams();
  if (contractId) params.set("contractId", contractId);
  if (sessionPk) params.set("sessionPk", sessionPk);

  try {
    const res = await fetch(`/api/status?${params.toString()}`);
    const data = await res.json();
    activeContractId = data.contractId;

    contractLink.textContent = data.contractId;
    contractLink.href = data.explorerUrl;
    xlmBalance.textContent = `${data.xlmBalanceXlm} XLM`;
    rootNonce.textContent = data.rootNonce !== null ? String(data.rootNonce) : "Not initialized";
    vaultStatus.textContent = data.frozen === true ? "FROZEN" : data.initialized ? "Active (Healthy)" : "Uninitialized";
    vaultStatus.style.color = data.frozen ? "#f87171" : "#34d399";

    if (sessionPk) {
      sessionOutput.classList.remove("hidden");
      sessionOutput.textContent = data.session
        ? JSON.stringify(data.session, null, 2)
        : "Session not found on-chain.";
    }
  } catch (err) {
    xlmBalance.textContent = "Error";
    vaultStatus.textContent = err.message;
  }
}

refreshBtn.addEventListener("click", () => {
  loadStatus(activeContractId, sessionPkInput.value.trim());
});

lookupSessionBtn.addEventListener("click", () => {
  loadStatus(activeContractId, sessionPkInput.value.trim());
});

function upsertStep(ev) {
  const id = `sim-step-${ev.step}`;
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    timeline.appendChild(el);
  }
  el.className = `step-item status-${ev.status}`;

  const links = [];
  if (ev.explorerUrl1) {
    links.push(`<a class="tx-link" href="${ev.explorerUrl1}" target="_blank" rel="noopener">Tx #1: ${ev.txHash1.slice(0, 10)}...</a>`);
  }
  if (ev.explorerUrl) {
    const label = ev.explorerUrl1 ? "Tx #2" : "View Tx";
    links.push(`<a class="tx-link" href="${ev.explorerUrl}" target="_blank" rel="noopener">${label}: ${ev.txHash.slice(0, 10)}...</a>`);
  }

  el.innerHTML = `
    <div>
      <div class="step-title">[${ev.step}/8] ${ev.title}</div>
      <div class="step-detail">${ev.detail || ""}</div>
    </div>
    <div class="step-links">${links.join("")}</div>
  `;
}

simulateBtn.addEventListener("click", async () => {
  simulateBtn.disabled = true;
  simulateBtn.textContent = "Running on Testnet...";
  timeline.innerHTML = "";
  simContractBanner.classList.add("hidden");

  try {
    const res = await fetch("/api/simulate", { method: "POST" });
    if (!res.ok) {
      const errData = await res.json();
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === "step") {
          upsertStep(ev);
          if (ev.contractId && ev.contractExplorerUrl) {
            simContractBanner.classList.remove("hidden");
            simContractBanner.innerHTML = `Live Simulation Contract: <a class="mono-link" href="${ev.contractExplorerUrl}" target="_blank" rel="noopener">${ev.contractId}</a>`;
          }
        } else if (ev.type === "done") {
          if (ev.sessionPkHex) {
            sessionPkInput.value = ev.sessionPkHex;
          }
          await loadStatus(ev.contractId, ev.sessionPkHex || "");
        } else if (ev.type === "error") {
          const errEl = document.createElement("div");
          errEl.className = "step-item status-error";
          errEl.innerHTML = `<div><div class="step-title">Simulation Error</div><div class="step-detail">${ev.message}</div></div>`;
          timeline.appendChild(errEl);
        }
      }
    }
  } catch (err) {
    const errEl = document.createElement("div");
    errEl.className = "step-item status-error";
    errEl.innerHTML = `<div><div class="step-title">Request Failed</div><div class="step-detail">${err.message}</div></div>`;
    timeline.appendChild(errEl);
  } finally {
    simulateBtn.disabled = false;
    simulateBtn.textContent = "Run Live Attack Simulation";
  }
});

loadStatus();
