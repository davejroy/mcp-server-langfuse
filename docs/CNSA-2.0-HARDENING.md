# CNSA 2.0 Post-Quantum Cryptography (PQC) Hardening Guide

This guide maps the NSA **Commercial National Security Algorithm Suite 2.0 (CNSA 2.0)** requirements to every layer of a self-hosted `mcp-server-langfuse` + Langfuse + AI Gateway deployment.

## CNSA 2.0 Algorithm Baseline

| Function | CNSA 2.0 Algorithm | Standard | Where It Applies in This Stack |
| --- | --- | --- | --- |
| **Key Establishment** | `ML-KEM-1024` | NIST FIPS 203 | TLS 1.3 edge reverse proxy (Caddy/Nginx/Envoy/OpenSSL 3.5+ or Cloudflare Tunnel) |
| **Digital Signatures** | `ML-DSA-87` | NIST FIPS 204 | TLS server certificates & OAuth 2.1 IdP signing keys (as ecosystem PKI adopts FIPS 204) |
| **Symmetric Encryption** | `AES-256-GCM` | NIST FIPS 197 | TLS 1.3 cipher suite (`TLS_AES_256_GCM_SHA384`), Langfuse `ENCRYPTION_KEY`, disk/DB encryption |
| **Hashing / MAC** | `SHA-384` or `SHA-512` | NIST FIPS 180-4 | **Implemented in code:** `GovernanceAuditLogger` SHA-384 hash chain & `HitlApprovalManager` HMAC-SHA-384 |
| **Software / Container Signing** | `LMS` / `XMSS` (or `ML-DSA-87`) | NIST SP 800-208 | Signing release artifacts and GHCR container images in CI |

## What Is Implemented Directly in `mcp-server-langfuse`

1. **SHA-384 Hash-Chained Audit Trail (`src/governance.ts`):** Every MCP tool call logged to `MCP_AUDIT_LOG_PATH` hashes arguments and chains `prevHash -> entryHash` using **SHA-384** (CNSA 2.0 compliant).
2. **HMAC-SHA-384 HITL Approval Nonces (`src/governance.ts`):** High-risk write approval tokens use a 384-bit key and **HMAC-SHA-384**.
3. **256-bit+ Token & TLS Posture Audit (`audit-cnsa2-posture` tool):** Verifies `MCP_AUTH_TOKEN` entropy (>= 256 bits), HTTPS enforcement on `LANGFUSE_BASEURL` and `LANGFUSE_AI_GATEWAY_PUBLIC_URL`, audit chain activation, and JWKS cryptographic verification.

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
