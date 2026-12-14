"use strict";

// Boot-time host detection: is this agent running on an Azure VM (nested
// Hyper-V host) or on on-prem hardware? The Azure Instance Metadata
// Service answers only from inside Azure; anywhere else the link-local
// request fails fast (refused/timeout) and we degrade to on-prem.
// Never throws — boot must never fail on this probe. Hermetic tests
// inject fetchImpl; production passes none (global fetch).
//
// Returned identity (subscription, resource group, VM name) is what the
// later NSG-allow step needs to scope rules to this host's own NIC.

const IMDS_URL = "http://169.254.169.254/metadata/instance?api-version=2021-02-01";

async function detectAzureEnvironment({ fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
  const notAzure = { isAzure: false };
  let res;
  try {
    const ctrl = new AbortController();
    const timer =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => ctrl.abort(), timeoutMs)
        : null;
    try {
      res = await fetchImpl(IMDS_URL, { headers: { Metadata: "true" }, signal: ctrl.signal });
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch {
    return notAzure;
  }
  if (!res || res.ok !== true) return notAzure;
  let doc;
  try {
    doc = await res.json();
  } catch {
    return notAzure;
  }
  const compute = doc && typeof doc === "object" ? doc.compute : null;
  if (!compute || typeof compute !== "object") return notAzure;
  const str = (v) => (typeof v === "string" ? v : "");
  return {
    isAzure: true,
    subscriptionId: str(compute.subscriptionId),
    resourceGroup: str(compute.resourceGroupName),
    vmName: str(compute.name),
    location: str(compute.location),
  };
}

module.exports = { detectAzureEnvironment, IMDS_URL };
