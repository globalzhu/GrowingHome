import { z } from "zod";
const nil = z.strictObject({}),
  ok = z.object({ ok: z.literal(true) });
const text = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((v) => !v.includes("\0"));
const reason = text(240);
const stamp = z.number().int().nonnegative();
// Explicit allowlists keep sensitive columns out of both the list and detail
// responses even if the underlying admin queries gain additional fields.
const row = z.object({
  id: z.string(),
  nickname: z.string(),
  email_masked: z.string(),
  created_ms: stamp,
  banned: z.boolean(),
  muted_until: stamp.nullable(),
  deletion_ms: stamp.nullable(),
  reviewed_ms: stamp.nullable(),
});
const pet = z.object({ pet: z.string(), name: z.string() });
const detail = row.extend({
  email: z.string().nullable(),
  adult: z.boolean(),
  as_of_ms: stamp,
  ban_reason: z.string().nullable(),
  orders: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      state: z.string(),
      amount_minor: z.number().int(),
      created_ms: stamp,
      pet: z.string().nullable(),
    }),
  ),
  adoptions: z.array(pet.extend({ active: z.boolean(), started: stamp })),
  bonds: z.array(pet.extend({ points: z.number().int() })),
  devices: z.array(
    z.object({ label: z.string(), last_active_ms: stamp, expires_ms: stamp }),
  ),
  notes: z.array(
    z.object({ text: z.string(), actor: z.string(), created_ms: stamp }),
  ),
  risks: z.array(
    z.enum([
      "password_failures",
      "factor_failures",
      "excessive_sessions",
      "community_reports",
      "muted",
      "banned",
      "deletion_pending",
    ]),
  ),
});
const actions = z.union([
  z.strictObject({
    action: z.literal("mute"),
    reason,
    hours: z.number().int().min(1).max(720),
  }),
  z.strictObject({
    action: z.enum([
      "unmute",
      "ban",
      "unban",
      "reset",
      "logout",
      "review_deletion",
      "process_deletion",
    ]),
    reason,
  }),
]);
export function customerRoutes(route: typeof import("./registry").route) {
  const path = "/admin/v1/customers",
    roles = ["support"];
  return {
    customers: route(
      "get",
      path,
      "staff",
      nil,
      z.object({ items: z.array(row), next_cursor: z.string().nullable() }),
      roles,
    ),
    customerDetail: route("get", path + "/{id}", "staff", nil, detail, roles),
    customerNote: route(
      "post",
      path + "/{id}/notes",
      "staff",
      z.strictObject({ text: text(500) }),
      ok,
      roles,
    ),
    customerAction: route(
      "post",
      path + "/{id}/actions",
      "staff",
      actions,
      ok,
      roles,
    ),
  };
}
