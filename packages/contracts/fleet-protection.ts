import { z } from "zod";

const base = "/admin/v1/fleet/protection";
const ref = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const zone = z.strictObject({ zone_id: ref });
const dependencies = z.strictObject({
  power: ref,
  water: ref,
  air: ref,
  network: ref,
  controller: ref,
  equipment: ref,
});
const nil = z.strictObject({}),
  ok = z.object({ ok: z.literal(true) });
const responders = ["keeper", "operations", "vet"];
const rows = z.array(z.record(z.string(), z.unknown()));

export function fleetProtectionRoutes(
  route: typeof import("./registry").route,
) {
  return {
    fleetProtection: route(
      "get",
      base,
      "staff",
      nil,
      z.object({ items: rows, shared: rows, incidents: rows, rollouts: rows }),
      responders,
    ),
    setFleetDependencies: route(
      "post",
      base + "/gateways/{id}/dependencies",
      "staff",
      dependencies.extend({ revision: z.number().int().nonnegative() }),
      ok,
    ),
    stopFleetScope: route(
      "post",
      base + "/stop",
      "staff",
      z.strictObject({
        scope: z.enum([
          "gateway",
          "zone",
          "power",
          "water",
          "air",
          "network",
          "controller",
          "equipment",
        ]),
        target: ref,
        reason: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .regex(/^[^\p{Cc}<>]+$/u),
        request_id: z.uuid(),
      }),
      ok,
      responders,
    ),
    takeFleetIncident: route(
      "post",
      base + "/incidents/{id}/take",
      "staff",
      nil,
      ok,
      responders,
    ),
    releaseFleetIncident: route(
      "post",
      base + "/incidents/{id}/release",
      "staff",
      z.strictObject({ verified: z.literal(true), zone_id: ref.optional() }),
      ok.extend({ remaining_zones: z.array(ref) }),
    ),
    startFleetRollout: route(
      "post",
      base + "/rollouts",
      "staff",
      zone.extend({
        hours: z.union([z.literal(12), z.literal(24), z.literal(48)]),
        request_id: z.uuid(),
      }),
      ok,
    ),
    extendFleetRollout: route(
      "post",
      base + "/rollouts/{id}/extend",
      "staff",
      zone,
      ok,
    ),
    rollbackFleetRollout: route(
      "post",
      base + "/rollouts/{id}/rollback",
      "staff",
      nil,
      ok,
    ),
  };
}
