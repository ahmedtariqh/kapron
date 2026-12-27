# REA Feature Parity Map & Architecture Blueprint — Kapron vs. Major LLM Apps

Deconstructed using the Competitor Reverse Engineer (REA) framework against **Gemini**, **ChatGPT**, **Claude**, **DeepSeek**, and **AnythingLLM**.

## 1. Ground-Truth Feature Matrix

| Capability | Gemini | ChatGPT | Claude | DeepSeek | AnythingLLM | Kapron (Before) | Kapron (With This Update) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Streaming chat, branching, history search | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Multi-provider BYOK / Local LLMs | No | No | No | Open-weight | Yes | Yes (OpenAI, Gemini, OpenRouter, Ollama/LM Studio, LiteLLM/OmniRoute) | Yes |
| Custom personas / assistants | Gems | GPTs | Projects | Basic | Agent Builder | Gems (versioned + portable) | Yes |
| Live canvas / code / doc artifacts | Canvas | Canvas | Artifacts | Basic | Limited | Canvas + JS sandbox + DOCX/XLSX/PPTX | Yes |
| Long-term scoped memory | Yes | Yes | Partial | Limited | Workspace | Yes (Personal + Project-scoped) | Yes |
| RAG / Document Notebooks | NotebookLM | Files | Projects | Uploads | LanceDB RAG | Notebooks + NotebookLM bridge | Yes |
| Native Web Search & Citations | Yes | Yes | Yes | Yes | Yes | Tavily Research Plans | Yes |
| Voice input / Realtime Live Call | Live | Advanced Voice | Mobile | No | Meeting Asst | OpenAI Realtime WebRTC + Dictation | Yes |
| Always-on background micro-agents & teams | Scheduled | Tasks | No | No | Agent Flows | Cron Workflows only | **Added (`server/agents.js`, `src/agents.jsx`)** — Business & Life OS teams, shared blackboard, circuit breaker |
| Scoped encrypted Secrets Vault UI + JIT decrypt | No | No | No | No | Partial `.env` | Provider keys only (`kapron_vault`) | **Added (`server/secrets.js`, `src/secrets.jsx`)** — AES-256-GCM AAD scoped vault, rotation, expiry, audit log |
| Chat-driven control of connectors, skills, workflows | Partial | No | MCP tools | No | `@agent` | Manual UI only | **Added (`server/control-plane.js`)** — Slash + NL commands with confirmation gating |
| Ephemeral compute sandboxes (Local / Docker / VM / VPS) | Cloud only | Code Interpreter | Analysis/Claude Code | No | Docker container | Browser iframe JS only | **Added (`server/sandboxes.js`, `src/sandboxes.jsx`)** — Local, Docker spec, remote VM/VPS runner with auto-teardown |

## 2. Competitor Drawbacks Exploited by Kapron

- **Vendor Lock-In (Gemini, ChatGPT, Claude):** Proprietary memory, prompts, and workflows cannot be backed up or switched across providers. Kapron is BYOK + local-first with full JSON backup/portability.
- **Hidden Cost Traps & Tier Ceilings:** Per-seat SaaS pricing with capped agent runs. Kapron supports self-hosted LiteLLM/OmniRoute, local Ollama/LM Studio, preflight USD guards, and atomic daily quota tracking.
- **No Persistent Multi-Agent Teams:** Consumer chat apps remain reactive single-turn sessions. Kapron's `kapron_agents` + `kapron_agent_groups` provide persistent Business & Life teams running continuously with shared state and automatic error circuit breakers.
- **Unprotected Secrets in Prompts/Configs:** AnythingLLM and naive wrappers store keys in plaintext `.env` or JSON files. Kapron seals secrets per `(owner, id, scope, scope_id)` using AES-256-GCM AAD, never returns plaintext to the UI or chat, and audits every JIT decryption.

## 3. Recommended Stack & Architecture Adjustments

1. **Normalize high-churn state out of `kapron_workspace` JSON blob:** The new `kapron_secrets`, `kapron_secret_audit`, `kapron_sandboxes`, `kapron_agent_groups`, `kapron_agents`, and `kapron_agent_logs` tables use relational D1/SQLite storage to eliminate optimistic-locking (`409`) contention during background agent ticks.
2. **Runtime Floor:** `scripts/local.mjs` uses `node:sqlite`, which requires **Node.js >= 22.13.0**. Add a graceful SQLite adapter fallback or Docker image pinned to `node:22-alpine` for consistent VPS/Life OS deployment.
3. **Always-On Daemon:** In local/VPS deployments, schedule `tickAgents(env)` inside `scripts/local.mjs` (or a dedicated Worker Cron Trigger) with graceful SIGTERM draining so active ephemeral sandboxes always execute `DELETE /sessions/:id`.
4. **Next Iteration Roadmap (Post-PR):**
   - Full MCP `stdio` / `SSE` / `Streamable HTTP` client adapter in `server/connectors.js`.
   - Vector embeddings + LanceDB/SQLite-vec hybrid retrieval in `server/notebooks.js`.
   - Live reasoning trace panel (`<think>` collapsible block cloning DeepSeek-R1 / Claude extended thinking).
   - Native Android Termux / Life OS companion runner daemon implementing the `POST /sessions`, `/exec`, `DELETE /sessions/:id` protocol.
