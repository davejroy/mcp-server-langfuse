# CNSA 2.0 Post-Quantum Cryptography (PQC) Hardening Guide

This guide maps the NSA **Commercial National Security Algorithm Suite 2.0 (CNSA 2.0)** requirements to every layer of a self-hosted `mcp-server-langfuse` + Langfuse + AI Gateway deployment.

## CNSA 2.0 Algorithm Baseline

| Function | CNSA 2.0 Algorithm | Standard | Where It Applies in This Stack |
| --- | --- | --- | --- |
| **Key Establishment** | `ML-KEM-1024` | NIST FIPS 203 | TLS 1.3 edge reverse proxy (Caddy/Nginx/Envoy/OpenSSL 3.5+ or Cloudflare Tunnel) |
| **Digital Signatures** | `ML-DSA-87` | NIST FIPS 204 | TLS server certificates & OAuth 2.1 IdP signing keys (as ecosystem PKI adopts FIPS 204) |
| **Symmetric Encryption** | `AES-256-GCM` | NIST FIPS 197 | TLS 1.3 cipher suite (`TLS_AES_256_GCM_SHA384`), Langfuse `ENCRYPTION_KEY`, disk/DB encryption |
| **Hashing / MAC** | `SHA-384` or `SHA-512` (house standard: `SHA-512`) | NIST FIPS 180-4 | **Implemented in code:** `GovernanceAuditLogger` SHA-512 hash chain & `HitlApprovalManager` HMAC-SHA-512 |
| **Software / Container Signing** | `LMS` / `XMSS` (or `ML-DSA-87`) | NIST SP 800-208 | Signing release artifacts and GHCR container images in CI |

## What Is Implemented Directly in `mcp-server-langfuse`

1. **SHA-512 Hash-Chained Audit Trail (`src/governance.ts`):** Every MCP tool call logged to `MCP_AUDIT_LOG_PATH` hashes arguments and chains `prevHash -> entryHash` using **SHA-512** (CNSA 2.0 compliant). Each entry records `"alg": "sha512"`, and the algorithm is bound into the hashed data. See [Audit chain migration](#audit-chain-migration-sha-384---sha-512).
2. **Keyed audit chain (optional, `MCP_AUDIT_HMAC_KEY`):** each entry also carries `mac = HMAC-SHA-512(key, entryHash)`, so someone who can write the log file cannot recompute a valid history without the key. Verify with `verifyAuditLogFile(path, { hmacKey })`. Webhook deliveries carry `X-Audit-Signature: sha512=<HMAC-SHA-512 of the body>`. Entries with an `actor` use the `v3` canonical form (actor bound into the hash); entries without one keep the `v2` form, so existing chains verify unchanged.
3. **HMAC-SHA-512 HITL approval tokens (`src/governance.ts`, `src/approve.ts`):** stateless `v1.<claims>.<HMAC-SHA-512>` tokens keyed by a SHA-512-derived 512-bit key from `MCP_APPROVAL_SECRET`, minted only out-of-band by a human (`node build/src/approve.js`), single-use, max TTL 1 h. See `docs/SECURITY-GUARDRAILS.md`.
4. **Posture audit (`audit-cnsa2-posture` tool):** computes each status at call time: runtime OpenSSL >= 3.5, keyed audit chain and write-failure count, approval gate, webhook signing, upstream HTTPS, `MCP_AUTH_TOKEN` length (>= 256 bits), JWKS verification, OAuth scopes and algorithms, outbound allowlist and protected-label approval.

## Audit Chain Migration (SHA-384 -> SHA-512)

Audit logs written by versions up to 2.2.0 use SHA-384. Those entries have no `alg` field and store `argsHashSha384`. New entries use SHA-512, carry `"alg": "sha512"` and store `argsHash`.

- **No action needed for existing logs.** On start-up the logger reads the last line of `MCP_AUDIT_LOG_PATH`. If that line is a legacy SHA-384 entry, the next write is an `{"type": "alg-transition", "fromAlg": "sha384", "alg": "sha512", ...}` entry. Its `prevHash` is the legacy SHA-384 tip, so the old and new segments stay linked. All later entries are SHA-512.
- **Verification** (`verifyAuditChain` / `verifyAuditLogFile` in `src/governance.ts`) accepts a legacy SHA-384 segment, then one transition entry, then SHA-512 entries. It rejects:
  - a SHA-384 entry after any SHA-512 entry (downgrade),
  - a SHA-512 entry directly after a SHA-384 entry with no transition entry,
  - any hash or link mismatch, in either segment.
- Legacy loggers did not resume from the log tail, so a legacy segment may restart at the all-zero SHA-384 genesis after each process restart. Verification accepts this for legacy entries only and reports the count as `legacyGenesisRestarts`. SHA-512 segments must be one unbroken chain.
- SIEM consumers of `MCP_AUDIT_WEBHOOK_URL` should read the `alg` field (missing = `sha384`) and expect the `argsHash` field in place of `argsHashSha384`.
- **Remaining SHA-384 uses (intentional):** verifying legacy entries, JWT `RS384`/`ES384` signature checks (the digest is fixed by RFC 7518 and the token issuer), and the TLS 1.3 `TLS_AES_256_GCM_SHA384` cipher suite.

## Where Real Post-Quantum Hardening Lives (Infrastructure Layer)

Node.js application code does **not** perform TLS key exchange on its own behind a reverse proxy. To protect against **Harvest Now, Decrypt Later (HNDL)** attacks on Langfuse traces and prompts:

1. **Terminate TLS 1.3 with PQC Key Exchange at Your Edge Proxy:**
   - Use **OpenSSL 3.5+ / Nginx 1.29+ / BoringSSL / Cloudflare Tunnel** configured for TLS 1.3 only, `TLS_AES_256_GCM_SHA384`, and `ML-KEM-1024` (or hybrid `X25519MLKEM768` / `SecP384r1MLKEM1024` during transition per `draft-becker-cnsa2-tls-profile-07`).
2. **Use 256-Bit Symmetric Keys Everywhere:**
   - Ensure Langfuse's `ENCRYPTION_KEY`, PostgreSQL/ClickHouse volume encryption (LUKS2 `aes-xts-plain64` 512-bit / AES-256), and `MCP_AUTH_TOKEN` (`openssl rand -hex 32`) all use >= 256-bit entropy.
3. **Overlay Mesh / Tunnel Protection:**
   - Keep internal traffic between `mcp-server-langfuse`, Langfuse Web, and the AI Gateway on a private Docker bridge or PQC-capable mesh/VPN; never expose port `3080` or `3031` directly on `0.0.0.0` without TLS.
4. **Crypto-Agility for OAuth 2.1:**
   - Configure `MCP_OAUTH_JWKS_URI` so signature verification automatically tracks key rotations as Identity Providers (Authentik, Keycloak, Okta) roll out `ES384` and future `ML-DSA-87` JWK support.
