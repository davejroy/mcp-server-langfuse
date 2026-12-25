/**
 * Lightweight OpenTelemetry (OTLP/HTTP JSON) self-tracer for mcp-server-langfuse.
 *
 * When MCP_SELF_TRACE=true, exports every MCP tool call as an OTLP span to
 * `${LANGFUSE_BASEURL}/api/public/otel/v1/traces` with the
 * `x-langfuse-ingestion-version: 4` header so tool latency and errors appear in
 * Langfuse v4 in real time without adding heavy OpenTelemetry SDK dependencies.
 */

import crypto from "node:crypto";
import { boundedFetch } from "./guardrails.js";
import { redactSecrets } from "./security.js";
import { trimSlashes } from "./url.js";

export interface SelfTracerOptions {
  enabled: boolean;
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  serviceName: string;
  serviceVersion: string;
  transport: string;
}

/** The message of a returned MCP tool error, or undefined for a successful result. */
function returnedToolError(result: unknown): string | undefined {
  const r = result as { isError?: unknown; content?: Array<{ text?: unknown }> } | null | undefined;
  if (r?.isError !== true) return undefined;
  const text = r.content?.[0]?.text;
  return typeof text === "string" ? text : "Tool returned an error";
}

export class SelfTracer {
  private readonly authHeader: string;
  private readonly otlpEndpoint: string;

  constructor(private readonly opts: SelfTracerOptions) {
    this.authHeader = `Basic ${Buffer.from(
      `${opts.publicKey}:${opts.secretKey}`
    ).toString("base64")}`;
    this.otlpEndpoint = `${trimSlashes(opts.baseUrl)}/api/public/otel/v1/traces`;
  }

  /**
   * Wraps an MCP tool execution and emits an OTLP span asynchronously when enabled.
   */
  async traceTool<T>(
    toolName: string,
    project: string,
    fn: () => Promise<T>
  ): Promise<T> {
    if (!this.opts.enabled) {
      return fn();
    }

    const startNs = BigInt(Date.now()) * 1_000_000n;
    let statusCode: 1 | 2 = 1; // 1 = OK, 2 = ERROR
    let errorMessage: string | undefined;

    try {
      const result = await fn();
      // Handlers report upstream failures by returning `isError`, not by throwing.
      const failure = returnedToolError(result);
      if (failure !== undefined) {
        statusCode = 2;
        errorMessage = redactSecrets(failure).slice(0, 1000);
      }
      return result;
    } catch (err) {
      statusCode = 2;
      errorMessage = redactSecrets(
        err instanceof Error ? err.message : String(err)
      ).slice(0, 1000);
      throw err;
    } finally {
      const endNs = BigInt(Date.now()) * 1_000_000n;
      void this.exportSpan({
        toolName,
        project,
        startNs: startNs.toString(),
        endNs: endNs.toString(),
        statusCode,
        errorMessage,
      });
    }
  }

  private async exportSpan(span: {
    toolName: string;
    project: string;
    startNs: string;
    endNs: string;
    statusCode: 1 | 2;
    errorMessage?: string;
  }): Promise<void> {
    const traceId = crypto.randomBytes(16).toString("hex");
    const spanId = crypto.randomBytes(8).toString("hex");

    const attributes = [
      { key: "mcp.tool.name", value: { stringValue: span.toolName } },
      { key: "mcp.transport", value: { stringValue: this.opts.transport } },
      { key: "langfuse.project_profile", value: { stringValue: span.project } },
      { key: "langfuse.observation.type", value: { stringValue: "tool" } },
    ];
    if (span.errorMessage) {
      attributes.push({
        key: "error.message",
        value: { stringValue: span.errorMessage },
      });
    }

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: this.opts.serviceName } },
              {
                key: "service.version",
                value: { stringValue: this.opts.serviceVersion },
              },
            ],
          },
          scopeSpans: [
            {
              scope: {
                name: this.opts.serviceName,
                version: this.opts.serviceVersion,
              },
              spans: [
                {
                  traceId,
                  spanId,
                  name: `mcp.tool.${span.toolName}`,
                  kind: 2, // SERVER
                  startTimeUnixNano: span.startNs,
                  endTimeUnixNano: span.endNs,
                  attributes,
                  status: {
                    code: span.statusCode,
                    message: span.errorMessage ?? "",
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    try {
      const res = await boundedFetch(this.otlpEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: this.authHeader,
          "x-langfuse-ingestion-version": "4",
        },
        body: JSON.stringify(payload),
      });
      await res.body?.cancel();
    } catch {
      // Never allow self-tracing export errors to break MCP tool responses.
    }
  }
}
