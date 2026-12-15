"use strict";

// Machine-readable contract for the agent loopback API, served as
// GET /openapi.json (offline-friendly: no external UI needed, paste the
// JSON into any OpenAPI viewer). The route-coverage test pins that every
// url.pathname literal in ops.js/provision-ui.js appears here, so a new
// endpoint without docs fails the suite.
//
// Auth model (also stated in the document description): NONE on this
// server. No JWT, no tokens, no IP allowlist — every loopback server
// binds 127.0.0.1 only, so any local process can call and no remote
// host can reach it. The portal REST API is a separate service and
// uses Bearer JWT instead.

function emptyObject() {
  return { type: "object", additionalProperties: true };
}

function errorJson() {
  return {
    description: "Error",
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: { error: { type: "string" } },
        },
      },
    },
  };
}

function errorText() {
  return {
    description: "Error",
    content: { "text/plain": { schema: { type: "string" } } },
  };
}

function htmlPage(description) {
  return {
    description,
    content: { "text/html": { schema: { type: "string" } } },
  };
}

function formBody(properties, required) {
  const schema = { type: "object", properties };
  if (required && required.length > 0) schema.required = required;
  return {
    required: true,
    content: { "application/x-www-form-urlencoded": { schema } },
  };
}

function str(description) {
  return { type: "string", description };
}

const runLog = {
  type: "array",
  items: { type: "string" },
  description: "Newest entries appended last; the fetch-image progress lines live here.",
};

const openApiDocument = {
  openapi: "3.0.3",
  info: {
    title: "Hyper-V agent loopback API",
    version: "1",
    description:
      "Offline provisioning UI plus local ops for one Hyper-V host (VM status, power, updates, switches, address suggestions). " +
      "Authentication: there is no authentication on this server — no JWT, no tokens, no IP allowlist. Access control is the socket bind: this server listens on " +
      "127.0.0.1 only (default port 8889, override with --ops-port / OPS_PORT), so any local process can call it and no " +
      "remote host can reach it. There is no remote bypass. The portal REST API is a separate service and authenticates " +
      "with Bearer JWT instead. A second server on an ephemeral loopback port serves the first-run setup page " +
      "(GET / and POST /save, HTML form); its URL is printed at boot and written next to the state dir.",
  },
  servers: [
    {
      url: "http://127.0.0.1:8889",
      description: "Default loopback port (--ops-port / OPS_PORT override).",
    },
  ],
  paths: {
    "/openapi.json": {
      get: {
        summary: "This document",
        description: "The machine-readable contract for every route on this server.",
        responses: {
          200: {
            description: "OpenAPI document",
            content: {
              "application/json": { schema: { type: "object", description: "This document." } },
            },
          },
        },
      },
    },
    "/provision": {
      get: {
        summary: "Offline provisioning page (HTML)",
        description: "Forms for the three modes (new switch, empty VM, full AD+RDS pair) plus the run list.",
        responses: { 200: htmlPage("Provisioning page.") },
      },
    },
    "/provision/start": {
      post: {
        summary: "Start a provisioning run",
        description:
          "mode=switch creates a switch; mode=empty creates a VM (three-part client/server/ip name, optional image download); " +
          "mode=ad-rds creates the AD+RDS pair. Client submits re-query live inventory; unknown switches and duplicate IPs are rejected before any provisioning PowerShell runs.",
        requestBody: formBody(
          {
            mode: { type: "string", enum: ["switch", "empty", "ad-rds"] },
            switchName: str("Existing switch, or __new__ with newSwitchName for a fresh one."),
            newSwitchName: str("Typed name for a new switch."),
            customer: str("Existing customer name, or __new__ with customerMode=new and client for a new one."),
            customerMode: { type: "string", enum: ["existing", "new"] },
            client: str("Client part of the VM name (new customer, or legacy single-name posts)."),
            server: str("Server-role part of the VM name."),
            ip: str("Static guest IPv4 under 172.31.x.x."),
            memory: str("e.g. 4GB."),
            dynamicMemory: str("Set to 0/false/off for static memory; omitted or truthy means dynamic memory on (default)."),
            productKey: str("Windows product key, 5 groups of 5 alphanumerics (e.g. the Datacenter GVLK); never stored, run only. Omitted means the GVLK default."),
            osSource: { type: "string", enum: ["local", "preset", "custom"] },
            vhdPath: str("Local VHD path (osSource=local)."),
            imagePreset: str("Catalog entry name (osSource=preset)."),
            vhdUrl: str("Image URL (osSource=custom)."),
            vhdSha256: str("Optional 64-hex checksum for custom/preset URLs."),
            domain: str("AD domain (ad-rds mode)."),
            gateway: str("Gateway for guest addressing (ad-rds mode)."),
            adminUser: str("Guest admin user (empty and ad-rds modes; default administrator when a password is given)."),
            adminPassword: str("Guest admin password; never stored, never logged, run only."),
            guestUsers: str("Comma-separated guest local logins to create with random passwords (empty mode with adminPassword); defaults to gcr_support,mon_support. Append :admin or :user per login (default admin); passwords never expire, never stored."),
            diskSizeGB: str("Total private-disk size in GB, min 128 (C: is grown to 128GB, the rest becomes the guest E: drive)."),
          },
          ["mode"]
        ),
        responses: {
          202: {
            description: "Run accepted",
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
              },
            },
          },
          400: errorText(),
          409: errorText(),
          503: errorText(),
        },
      },
    },
    "/provision/resume": {
      post: {
        summary: "Resume a parked run",
        description: "Rebuilds the plan from saved answers (re-validated against live inventory) and continues.",
        requestBody: formBody({ id: str("Run id (form field or ?id= query).") }, ["id"]),
        responses: {
          202: {
            description: "Run resumed",
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
              },
            },
          },
          400: errorText(),
          404: errorText(),
          409: errorText(),
          503: errorText(),
        },
      },
    },
    "/provision/run": {
      get: {
        summary: "Provisioning run page (HTML)",
        description: "Live progress for one run with polling and a resume form when parked. The form POSTs return {id}; this page is where the operator watches it.",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: { 200: htmlPage("Run page."), 404: errorText() },
      },
    },
    "/provision/status": {
      get: {
        summary: "Provisioning run status",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Run state with live log",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    mode: { type: "string" },
                    status: { type: "string", enum: ["running", "done", "parked", "failed"] },
                    done: { type: "boolean" },
                    failed: { type: "boolean" },
                    failedStep: { type: ["integer", "null"] },
                    log: runLog,
                  },
                },
              },
            },
          },
          404: errorJson(),
        },
      },
    },
    "/ops": {
      get: {
        summary: "Local ops page (HTML)",
        description: "VM status table grouped by client, power buttons, NAT forwards, update section, recent activity. Streams a loading shell first, then the rows.",
        responses: { 200: htmlPage("Ops page.") },
      },
    },
    "/ops/vms": {
      get: {
        summary: "List VMs",
        responses: {
          200: {
            description: "Every VM on this host",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    vms: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          name: { type: "string" },
                          state: { type: "string" },
                          uptime: { type: "string" },
                          actionable: { type: "boolean" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          500: errorJson(),
        },
      },
    },
    "/ops/guest-ips": {
      get: {
        summary: "Guest IPs and unmapped forwards for the ops list fill-in",
        description:
          "The /ops page paints its table after Get-VM alone, then the browser fetches this to swap the resolving cells for addresses " +
          "and fill the unmapped section. Served from the same display caches the page warms.",
        responses: {
          200: {
            description: "Guest address per VM plus forwarding rows no VM claims",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ips: { type: "object", additionalProperties: { type: "string" } },
                    unmapped: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          externalAddr: { type: "string" },
                          externalPort: { type: "integer" },
                          internalAddr: { type: "string" },
                          internalPort: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          500: errorJson(),
        },
      },
    },
    "/ops/power": {
      post: {
        summary: "Power action on a VM",
        description: "Destructive choice (turnoff) posts through the same confirm-gated form pattern as the page; the server re-validates name and action.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            action: { type: "string", enum: ["poweron", "restart", "shutdown", "turnoff"] },
          },
          ["vmName", "action"]
        ),
        responses: {
          202: {
            description: "Job accepted (an already-running job for the VM is returned instead of a new one)",
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
              },
            },
          },
          400: errorText(),
          409: errorText(),
        },
      },
    },
    "/ops/power-status": {
      get: {
        summary: "Power job status",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Job state with log",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    vmName: { type: "string" },
                    action: { type: "string" },
                    status: { type: "string", enum: ["running", "done", "failed"] },
                    log: runLog,
                  },
                },
              },
            },
          },
          404: errorJson(),
        },
      },
    },
    "/ops/check-updates": {
      post: {
        summary: "Refresh update check",
        description: "No body. Re-checks the release feed and returns the cached shape.",
        responses: {
          200: {
            description: "Cached check shape",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    checkedAt: { type: ["string", "null"] },
                    current: { type: ["string", "null"] },
                    latest: { type: ["string", "null"] },
                    offline: { type: "boolean" },
                    update: { type: "boolean" },
                  },
                },
              },
            },
          },
          503: errorText(),
        },
      },
    },
    "/ops/update": {
      post: {
        summary: "Start a self-update",
        description:
          "Downloads the versioned zip + SHA256SUMS.txt, verifies the hash, verify-boots the candidate, stages it beside the " +
          "state dir, then spawns the detached updater and exits after its proof-of-life. The updater swaps the binary after " +
          "this process exits (the running image is locked) and restarts via the scheduled task, or a direct relaunch for console runs.",
        requestBody: formBody(
          {
            idempotencyKey: str("Client-generated key; replays return the same job id."),
            reinstall: str("Set to 1 to reinstall the current version through the full pipeline."),
          },
          ["idempotencyKey"]
        ),
        responses: {
          202: {
            description: "Upgrade job accepted",
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
              },
            },
          },
          400: errorText(),
          409: errorText(),
          503: errorText(),
        },
      },
    },
    "/ops/update-status": {
      get: {
        summary: "Upgrade job status",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Upgrade state with log; a done job without its marker file reports failed",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    action: { type: "string" },
                    status: { type: "string" },
                    log: runLog,
                    from: { type: "string" },
                    to: { type: "string" },
                  },
                },
              },
            },
          },
          404: errorJson(),
        },
      },
    },
    "/ops/vm": {
      get: {
        summary: "Per-VM detail page (HTML)",
        description: "Status, power buttons, and the public-endpoint / host-forwarding / guest-address chain.",
        parameters: [{ name: "name", in: "query", required: true, schema: { type: "string" } }],
        responses: { 200: htmlPage("VM detail page."), 400: errorText() },
      },
    },
    "/ops/vm/public-ip": {
      post: {
        summary: "Record or clear the public endpoint for a VM",
        description: "An empty publicIp clears the recorded endpoint.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            publicIp: str("Public IPv4; empty clears the record."),
            publicPort: str("Defaults to 3389."),
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "Recorded or cleared",
            content: { "application/json": { schema: emptyObject() } },
          },
          400: errorText(),
          404: errorText(),
          500: errorText(),
        },
      },
    },
    "/ops/vm/ports": {
      post: {
        summary: "Replace a VM's port watchlist",
        description:
          "Full replace of the VM's watched ports from repeated ports keys (a single key may carry a comma-joined list); omitting every ports key clears the entry. " +
          "Unknown VM names are accepted (a watchlist may precede its VM); the VM page only renders entries for VMs that exist.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            ports: {
              type: "array",
              items: { type: "string" },
              description: "Watched TCP ports, 1-65535, as repeated keys (a single key may carry a comma-joined list). Omit all ports keys to clear.",
            },
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "Watchlist replaced or cleared",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    ports: { type: "array", items: { type: "integer" } },
                    cleared: { type: "boolean" },
                  },
                },
              },
            },
          },
          400: errorText(),
        },
      },
    },
    "/ops/guest-password/set": {
      post: {
        summary: "Store this VM's encrypted guest admin credential",
        description:
          "Validates the user, DPAPI-protects the password (plaintext travels in child-process env only), and stores " +
          "{ user, enc, updatedAt } under the VM's name. Guest installs and guest commands use that VM's credential only. " +
          "The value is never rendered back; audits name the VM.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            user: str("Guest admin user."),
            password: str("Guest admin password; DPAPI-protected, never stored in plaintext, never logged."),
          },
          ["vmName", "user", "password"]
        ),
        responses: {
          200: {
            description: "Credential stored",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { ok: { type: "boolean" }, user: { type: "string" } },
                },
              },
            },
          },
          400: errorText(),
          500: errorText(),
        },
      },
    },
    "/ops/guest-password/clear": {
      post: {
        summary: "Clear this VM's stored guest admin credential",
        description: "Drops the named VM's username + password pair. The body must carry a valid vmName.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "Credential cleared",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { ok: { type: "boolean" }, cleared: { type: "boolean" } },
                },
              },
            },
          },
          400: errorText(),
        },
      },
    },
    "/ops/vm/nat": {
      post: {
        summary: "Add a host forwarding to a VM",
        description:
          "Adds a Windows NAT static mapping through exactly one host NAT; the VM must have a guest address. " +
          "On an Azure host, this VM's AA-<name>-TCP/UDP pair is reconciled to cover the new port as well.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            externalPort: str("1-65535, required."),
            internalPort: str("Defaults to 3389."),
            protocol: { type: "string", enum: ["TCP", "UDP"], description: "Defaults to TCP." },
          },
          ["vmName", "externalPort"]
        ),
        responses: {
          200: {
            description: "Forward added (plus NSG reconciliation outcome on Azure hosts, null off-Azure)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    nsg: {
                      type: ["object", "null"],
                      properties: {
                        allowed: { type: "boolean" },
                        covered: { type: "array", items: { type: "object" } },
                        added: { type: "array", items: { type: "object" } },
                        removed: { type: "array", items: { type: "object" } },
                        deleted: { type: "array", items: { type: "string" } },
                        rules: { type: "object" },
                        preexisting: {
                          type: "array",
                          items: { type: "object" },
                          description: "Wanted ports already allowed by pre-existing non-managed rules (display only; writes still go to the VM's AA-<name>-TCP/UDP pair).",
                        },
                        orphaned: {
                          type: "array",
                          items: { type: "string" },
                          description: "AA-pattern rule names with no owning VM (reported only, never deleted).",
                        },
                        error: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/nat/suggest": {
      post: {
        summary: "Stage bulk rows: suggest free external ports for internal ports",
        description:
          "Takes comma-separated internal (guest) ports per protocol and returns staged rows " +
          "with suggested external ports. Suggestions skip NAT-mapped and host-listening ports " +
          "and chain sequentially. Read-only.",
        requestBody: formBody(
          {
            vmName: str("Full VM name (must have a guest address)."),
            tcp: str("Comma-separated TCP internal ports, e.g. 3389, 80, 443."),
            udp: str("Comma-separated UDP internal ports, e.g. 53, 123."),
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "Staged rows with suggestions (externalPort null when exhausted)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    rows: { type: "array", items: { type: "object" } },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/nat/bulk": {
      post: {
        summary: "Map many host forwards at once, then reconcile this VM's NSG pair",
        description:
          "Validates every row against the NAT table and host listeners before creating " +
          "anything (one loud 409 names the offender), creates all rows, then reconciles " +
          "this VM's AA-<name>-TCP/UDP pair once for the batch. Rows may carry an lb leg " +
          "({lbId, frontend, frontendPort}); those get a load balancer inbound NAT rule " +
          "created and bound to the host NIC (read-only validation first, per-row errors after).",
        requestBody: formBody(
          {
            vmName: str("Full VM name (must have a guest address)."),
            mappings: str("JSON array of 1-50 {externalPort, internalPort, protocol, lb?} rows; lb is an optional {lbId, frontend, frontendPort} load-balancer leg."),
          },
          ["vmName", "mappings"]
        ),
        responses: {
          200: {
            description: "Created rows plus NSG reconciliation outcome (null off-Azure)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    created: {
                      type: "array",
                      items: { type: "object" },
                      description: "Created rows; rows with an LB leg carry lb: {action, rule} or {error}.",
                    },
                    nsg: {
                      type: ["object", "null"],
                      properties: {
                        allowed: { type: "boolean" },
                        covered: { type: "array", items: { type: "object" } },
                        added: { type: "array", items: { type: "object" } },
                        removed: { type: "array", items: { type: "object" } },
                        deleted: { type: "array", items: { type: "string" } },
                        rules: { type: "object" },
                        preexisting: { type: "array", items: { type: "object" } },
                        orphaned: { type: "array", items: { type: "string" } },
                        error: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          409: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/nat/update": {
      post: {
        summary: "Change one forward's guest port in place, optionally (re)binding its LB rule",
        description: "Removes then re-adds the mapping with the same external address, port and protocol but a new internal port. The NSG pair is untouched (same external port). An optional lb JSON {lbId, frontend, frontendPort} creates/replaces the load balancer inbound NAT rule bound to the host NIC (empty object removes a matched rule); a failed re-add restores the old mapping.",
        requestBody: formBody(
          {
            vmName: str("Full VM name (must have a guest address)."),
            externalPort: str("1-65535, required."),
            protocol: { type: "string", enum: ["TCP", "UDP"], description: "Defaults to TCP." },
            internalPort: str("New guest port 1-65535, required."),
            lb: str("Optional JSON {lbId, frontend, frontendPort}; {} removes a matched LB rule."),
          },
          ["vmName", "externalPort", "internalPort"]
        ),
        responses: {
          200: {
            description: "Forward updated (or unchanged:true when already exact), with optional lb outcome",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    updated: { type: "object" },
                    unchanged: { type: "boolean" },
                    restored: { type: "boolean" },
                    lb: {
                      type: ["object", "null"],
                      description: "{action, rule} or {error} for the load balancer leg.",
                    },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          409: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/nat/delete": {
      post: {
        summary: "Remove a host forwarding from a VM, optionally its LB rule too",
        description: "Removes one exact static mapping (address, port, protocol). The NSG entry itself is left alone — run nsg sync afterwards to prune it. withLb removes the inbound NAT rule targeting this backend port as well.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            externalPort: str("1-65535, required."),
            protocol: { type: "string", enum: ["TCP", "UDP"], description: "Defaults to TCP." },
            withLb: str("Set to 1 to also delete the matched load balancer inbound NAT rule."),
          },
          ["vmName", "externalPort"]
        ),
        responses: {
          200: {
            description: "Forward removed (plus optional LB outcome)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    lb: { type: ["object", "null"], description: "{action, rule} or {error} for the removed LB rule, when withLb was set." },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/lb/frontend": {
      post: {
        summary: "Add a frontend IP to a load balancer",
        description:
          "Allocates a Standard static public IP and attaches it as a frontend IP configuration " +
          "on the chosen load balancer. Purely additive — nothing existing is touched. Azure hosts only.",
        requestBody: formBody(
          {
            lbId: str("Full Azure id of the load balancer (pick one from the list)."),
            name: str("New frontend name, e.g. fe-2."),
          },
          ["lbId", "name"]
        ),
        responses: {
          200: {
            description: "Created frontend with its public IP",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    frontend: {
                      type: "object",
                      properties: {
                        lb: { type: "string" },
                        name: { type: "string" },
                        ip: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
          400: errorJson(),
          409: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/nsg/sync": {
      post: {
        summary: "Reconcile managed NSG rules with mapped ports",
        description:
          "Brings each VM's AA-<name>-TCP/UDP pair in line with that VM's mapped host ports: " +
          "adds missing coverage, prunes stale entries, deletes an emptied pair. Forwarding rows with no owning VM are reported as unmanaged, never touched. " +
          "Foreign rules are never touched. Managed-pattern rules with no owning VM are reported as orphaned, never deleted. " +
          "Azure hosts only.",
        requestBody: formBody(
          {
            vmName: str("Full VM name (must exist; used for audit context only)."),
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "Reconciliation outcome",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    covered: { type: "array", items: { type: "object" } },
                    added: { type: "array", items: { type: "object" } },
                    removed: { type: "array", items: { type: "object" } },
                    deleted: { type: "array", items: { type: "string" } },
                    rules: { type: "object", description: "Per-VM actions keyed by VM name, then TCP/UDP." },
                    preexisting: {
                      type: "array",
                      items: { type: "object" },
                      description: "Wanted ports already allowed by pre-existing non-managed rules (display only).",
                    },
                    orphaned: {
                      type: "array",
                      items: { type: "string" },
                      description: "AA-pattern rule names with no owning VM (reported only, never deleted).",
                    },
                    unmanaged: {
                      type: "array",
                      items: { type: "object" },
                      description: "Forwarding rows pointing at no current VM (reported only, never assigned to a pair).",
                    },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/switches": {
      get: {
        summary: "List host switches",
        responses: {
          200: {
            description: "Switch names",
            content: {
              "application/json": {
                schema: { type: "object", properties: { switches: { type: "array", items: { type: "string" } } } },
              },
            },
          },
          500: errorJson(),
        },
      },
    },
    "/ops/suggest-range": {
      get: {
        summary: "Next free address group",
        description:
          "Scans the shared 172.31 pool across every guest address and every host interface address, suggesting the next " +
          "free 172.31.N.x group, so even a brand-new switch with no VMs on it draws from the shared pool — and never " +
          "one already on another vNIC (a second .1 on the host fails in host-net). Empty ?switch= means the same pool-wide suggestion. " +
          "The switch-scoped fields (used/group/suggested) describe the named switch's own addresses for the " +
          "provisioning form: used lists its taken IPs, suggested is max+1 in its group (pool base + .2 when empty).",
        parameters: [{ name: "switch", in: "query", required: false, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Suggestion (the echoed switch name is informational only)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    switch: { type: "string" },
                    octet: { type: "integer" },
                    base: { type: "string", description: "e.g. 172.31.16 — pool-wide next free group." },
                    used: { type: "array", items: { type: "string" }, description: "Taken IPs on the named switch, sorted." },
                    group: { type: ["integer", "null"], description: "The switch's highest third octet, null when empty." },
                    groupBase: { type: ["string", "null"] },
                    suggested: { type: "string", description: "Switch-scoped IP offer, or pool base + .2 when empty." },
                  },
                },
              },
            },
          },
          409: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/status": {
      get: {
        summary: "Machine-readable per-VM status",
        description: "VM state plus heartbeat and guest addresses for loopback checks (the HTML detail page at /ops/vm is for operators, not scripts).",
        parameters: [{ name: "name", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "VM status with heartbeat and guest addresses",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    state: { type: "string" },
                    heartbeat: { type: ["string", "null"] },
                    ips: { type: "array", items: { type: "string" } },
                    actionable: { type: "boolean" },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/ping": {
      post: {
        summary: "Ping a VM's guest address from this host",
        description: "Resolves the guest IP live and pings it from this host.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            count: str("Ping count, 1-10 (defaults to 2)."),
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "Ping result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    ip: { type: "string" },
                    replies: { type: "boolean" },
                    count: { type: "integer" },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/port": {
      post: {
        summary: "Probe a VM's guest TCP port from this host",
        description:
          "Resolves the guest IP live, opens TCP to the given port, and speaks the X.224 handshake: the self-check's " +
          "proof that the RDP stack answers on 3389, not just that TCP accepts. Closed ports are a 200 answer with open false, never an error.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            port: str("TCP port, 1-65535."),
          },
          ["vmName", "port"]
        ),
        responses: {
          200: {
            description: "Probe result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    ip: { type: "string" },
                    port: { type: "integer" },
                    open: { type: "boolean" },
                    rdp: { type: "boolean", description: "True when the port answered the X.224 handshake." },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/app-install": {
      post: {
        summary: "Start a guest app install from a URL",
        description:
          "Validates the VM (must exist and be Running — start it first, no auto-start), the http(s) URL, and the " +
          "installer basename, then resolves the stored guest credential and runs the guest download + silent install " +
          "as an async job. The URL, args, and password travel in child-process env only; logs carry the basename " +
          "and the exit code, never the full URL. Exit 3010 counts as done with a reboot note.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            url: str("Installer http(s) URL; the last path segment must be a plain file name."),
            args: str("Silent-installer arguments (defaults to empty; max 2048 chars, no NUL)."),
          },
          ["vmName", "url"]
        ),
        responses: {
          202: {
            description: "Install job accepted",
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/app-install/status": {
      get: {
        summary: "App-install job status",
        description: "Job state with log (basename and exit code only, never the full URL).",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Install state with live log",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    vmName: { type: "string" },
                    action: { type: "string" },
                    status: { type: "string", enum: ["running", "done", "failed"] },
                    log: runLog,
                  },
                },
              },
            },
          },
          404: errorJson(),
        },
      },
    },
    "/ops/vm/exec": {
      post: {
        summary: "Run a guarded command in one guest",
        description:
          "Runs the operator's PowerShell text inside ONE named guest over PowerShell Direct, as the stored guest user. " +
          "The command travels via child-process env and is invoked as a script block — never interpolated into the host script. " +
          "The VM must exist (404) and be Running (400 — start it first); the stored credential must decrypt (400 otherwise). " +
          "Responds 202 with the job id; poll the status route for the output tail. Capped at 2 minutes, 4096 chars, no NUL.",
        requestBody: formBody(
          {
            vmName: str("Full VM name — the only guest this can touch."),
            command: str("PowerShell text to run in the guest (max 4096 chars, no NUL)."),
          },
          ["vmName", "command"]
        ),
        responses: {
          202: {
            description: "Command accepted",
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/vm/exec/status": {
      get: {
        summary: "Guest-command job status",
        description: "Job state with log (command summary and output tail; the raw command and password are wiped after completion).",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Command state with live log",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    vmName: { type: "string" },
                    action: { type: "string" },
                    status: { type: "string", enum: ["running", "done", "failed"] },
                    log: runLog,
                  },
                },
              },
            },
          },
          404: errorJson(),
        },
      },
    },
    "/ops/vm/delete": {
      post: {
        summary: "Delete a VM",
        description:
          "Loopback VM removal for self-check cleanup: validated name only, TurnOff when the VM is not already Off, then Remove-VM. " +
          "A deleteDisk flag additionally removes the attached VHD when it lives under <imageDir>/private/ (per-VM copies) or under a " +
          "library dir claimed for this exact VM by move-storage's marker file; anything else is reported kept, never deleted. " +
          "Claimed library dirs are removed once emptied of the VM's disks.",
        requestBody: formBody(
          {
            vmName: str("Full VM name."),
            deleteDisk: str("Set to 1/true to also remove the attached VHD when it lives under the private dir."),
          },
          ["vmName"]
        ),
        responses: {
          200: {
            description: "VM removed (disk fields only when deleteDisk was set)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    diskRemoved: {
                      description: "Removed private-prefix or marker-claimed disk path (string) or paths (array) when deleteDisk was set.",
                      oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
                    },
                    libraryRemoved: {
                      description: "Marker-claimed library dir removed once emptied of the VM's disks (string, or array for several).",
                      oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
                    },
                    diskKept: {
                      oneOf: [
                        {
                          type: "object",
                          properties: { path: { type: "string" }, reason: { type: "string" } },
                        },
                        {
                          type: "array",
                          items: {
                            type: "object",
                            properties: { path: { type: "string" }, reason: { type: "string" } },
                          },
                        },
                      ],
                      description: "Kept disk (object) or disks (array) outside the private prefix; never deleted.",
                    },
                  },
                },
              },
            },
          },
          400: errorJson(),
          404: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/switches/delete": {
      post: {
        summary: "Delete a host switch",
        description: "Strict name check first (no spawn on hostile input), then unknown-switch 400, then attached-VM 400 naming the users, else Remove-VMSwitch.",
        requestBody: formBody(
          {
            switchName: str("Host switch name."),
          },
          ["switchName"]
        ),
        responses: {
          200: {
            description: "Switch removed",
            content: {
              "application/json": {
                schema: { type: "object", properties: { ok: { type: "boolean" } } },
              },
            },
          },
          400: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/ops/switches/host-address": {
      post: {
        summary: "Set or clear the host vNIC address for a switch",
        description:
          "Loopback host vNIC address for the static-IP plan: set {switchName, ip} is idempotent (second call reports existed), " +
          "{switchName, clear:true} removes the vNIC's IPv4s.",
        requestBody: formBody(
          {
            switchName: str("Host switch name."),
            ip: str("IPv4 for the host vNIC (set mode; ignored when clear is set)."),
            clear: str("Set to 1/true to remove the vNIC's IPv4s instead of setting one."),
          },
          ["switchName"]
        ),
        responses: {
          200: {
            description: "Address set or cleared",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    interfaceAlias: { type: "string" },
                    ip: { type: "string" },
                    existed: { type: "boolean" },
                    cleared: { type: "boolean" },
                  },
                },
              },
            },
          },
          400: errorJson(),
          500: errorJson(),
        },
      },
    },
    "/docs": {
      get: {
        summary: "Swagger-style try-it page (HTML)",
        description: "Offline try-it page for the loopback API (fetches /openapi.json live, one form per operation).",
        responses: { 200: htmlPage("Try-it docs page.") },
      },
    },
  },
};

// Shape the chain in agent.js expects: { handle(req, res) -> bool }.
function handleOpenApi(req, res) {
  let pathname = null;
  try {
    pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return false;
  }
  if (req.method !== "GET" || pathname !== "/openapi.json") return false;
  const body = JSON.stringify(openApiDocument, null, 2) + "\n";
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
  return true;
}

const openApi = { handle: handleOpenApi };

module.exports = { openApiDocument, handleOpenApi, openApi };
