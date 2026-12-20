import { retiredCommerce } from "./companion";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { z } from "zod";
import { routes } from "./registry";
// Starting a preview during Swift compilation must not touch identical inputs.
function writeChanged(file: string, content: string) {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return;
  writeFileSync(file, content);
}
const paths: Record<string, any> = {};
const swift: string[] = [],
  ts: string[] = [];
for (const [operationId, r] of Object.entries(routes)) {
  const parameters = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
    name: m[1],
    in: "path",
    required: true,
    schema: { type: "string" },
  })) as any[];
  if (
    [
      "createOrder",
      "pay",
      "capture",
      "exchange",
      "purchase",
      "retailPay",
      "retailCapture",
      "cartCheckout",
      "cartPay",
      "cartCancel",
    ].includes(operationId)
  )
    parameters.push({
      name: "Idempotency-Key",
      in: "header",
      required: true,
      schema: { type: "string" },
    });
  if (operationId === "retailWebhook" || operationId === "webhook")
    parameters.push({
      name: "X-Signature",
      in: "header",
      required: true,
      schema: { type: "string" },
    });
  if (operationId === "adopt")
    parameters.push({
      name: "Idempotency-Key",
      in: "header",
      required: false,
      schema: { type: "string" },
    });
  const query = (name: string, values?: string[]) =>
    parameters.push({
      name,
      in: "query",
      required: false,
      schema: { type: "string", ...(values ? { enum: values } : {}) },
    });
  if (
    [
      "mealMessageDesk",
      "stockHistory",
      "shippingDesk",
      "vetRecords",
      "customers",
      "myTickets",
      "ticketDesk",
      "financeDesk",
      "refundDesk",
      "notices",
      "feed",
      "highlights",
      "memberFeed",
      "comments",
      "memberComments",
      "familyMessages",
      "album",
    ].includes(operationId)
  )
    query("cursor");
  if (
    ["unadopt", "shareCertificate", "revokeCertificate"].includes(operationId)
  )
    query("certificate");
  if (operationId === "unitPowerRead")
    parameters.push({
      name: "feederBefore",
      in: "query",
      required: false,
      schema: { type: "string", format: "uuid" },
    });
  if (["customers", "financeDesk"].includes(operationId)) query("q");
  if (operationId === "customers") query("pending", ["true", "false"]);
  if (operationId === "mealMessageDesk")
    query("state", ["pending", "approved", "rejected", "all"]);
  if (operationId === "shippingDesk")
    query("state", ["paid", "shipped", "delivered", "all"]);
  if (operationId === "ticketDesk")
    query("state", ["open", "claimed", "waiting", "resolved"]);
  if (operationId === "refundDesk")
    query("state", ["pending", "approved", "rejected", "superseded"]);
  if (["financeReconciliation", "financeExport"].includes(operationId))
    query("day");
  if (["meals", "petProducts"].includes(operationId)) query("date");
  if (operationId === "highlights") query("pet");
  if (operationId === "notices") {
    query("category", ["transaction", "relationship", "activity"]);
    query("seen", ["true", "false"]);
  }
  if (operationId === "feed" || operationId === "memberFeed") {
    query(
      "scope",
      operationId === "feed"
        ? ["all", "official"]
        : ["all", "official", "following", "mine"],
    );
    query("pet");
    query("zone");
  }
  if (operationId === "careHistory") {
    query("device");
    query("cursor");
    parameters.push({
      name: "minute_ms",
      in: "query",
      required: false,
      schema: { type: "integer", minimum: 0, multipleOf: 60000 },
    });
    parameters.push({
      name: "day",
      in: "query",
      required: false,
      schema: { type: "string", format: "date" },
    });
  }
  if (operationId === "farmingReport")
    for (const name of ["as_of_ms", "standard_version"])
      parameters.push({
        name,
        in: "query",
        required: false,
        schema: { type: "integer" },
      });
  if (operationId === "aquaticDesk")
    parameters.push({
      name: "as_of_ms",
      in: "query",
      required: false,
      schema: { type: "integer" },
    });
  if (["farmingDesk", "broodDesk", "aquaticDesk"].includes(operationId))
    parameters.push({
      name: "mode",
      in: "query",
      required: true,
      schema: { type: "string", enum: ["simulation", "real"] },
    });
  const json = (v: z.ZodType) =>
    z.toJSONSchema(v, { io: "input", unrepresentable: "any" });
  (paths[r.path] ??= {})[r.method] = {
    operationId,
    parameters,
    security:
      r.auth === "public"
        ? []
        : [{ [r.auth === "staff" ? "staffCookie" : "bearer"]: [] }],
    ...(r.method !== "get" &&
    (r.method !== "delete" ||
      ["factorRemove", "passkeyDelete"].includes(operationId))
      ? {
          requestBody: {
            required: true,
            content: { "application/json": { schema: json(r.body) } },
          },
        }
      : {}),
    responses: {
      200: {
        description: "OK",
        content: { "application/json": { schema: json(r.response) } },
      },
      default: {
        description: "Structured API error",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
    },
  };
  if (retiredCommerce.has(operationId)) {
    paths[r.path][r.method] = {
      operationId,
      deprecated: true,
      parameters: parameters.filter((p: any) => p.in === "path"),
      responses: {
        410: { description: "Retired. Free companionship has no checkout." },
      },
    };
  }
  swift.push("    case " + operationId);
  ts.push(
    "  " +
      operationId +
      ": " +
      JSON.stringify({ method: r.method.toUpperCase(), path: r.path }),
  );
}
writeChanged(
  "packages/contracts/openapi.json",
  JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "GrowingHome", version: "0.1.0" },
      paths,
      components: {
        securitySchemes: {
          bearer: { type: "http", scheme: "bearer" },
          staffCookie: { type: "apiKey", in: "cookie", name: "gh_staff" },
        },
        schemas: {
          Error: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message", "details"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  details: { type: "object" },
                },
              },
            },
          },
        },
      },
    },
    null,
    2,
  ) + "\n",
);
writeChanged(
  "packages/contracts/operations.ts",
  "// Generated by generate.ts\nexport const operations = {\n" +
    ts.join(",\n") +
    "\n} as const;\n",
);
mkdirSync("apps/ios/GrowingHome", { recursive: true });
writeChanged(
  "apps/ios/GrowingHome/Operations.swift",
  "// Generated by packages/contracts/generate.ts\nimport Foundation\nenum Operation {\n" +
    swift.join("\n") +
    "\n    var spec: (String, String) {\n        switch self {\n" +
    Object.entries(routes)
      .map(
        ([op, r]) =>
          "        case ." +
          op +
          ': return ("' +
          r.method.toUpperCase() +
          '", "' +
          r.path +
          '")',
      )
      .join("\n") +
    "\n        }\n    }\n}\n",
);
