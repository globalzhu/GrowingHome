import { unitAdvice, finishAdvice, verifyCareModel } from "./unit-advice";
import { mountUnitStream } from "./unit-live";
import { mountMobile } from "./mobile";
import { DeviceWait } from "./device-wait";
import {mountTrialMedia} from "./trial-media";
import {trialDesk} from "./mobile-trial";
import {powerAdmin} from "./unit-power";
import { mountWaterChange, waterAdmin } from "./water-change";
import {startStaffAnalysis, finishStaffAnalysis, analyzeAssessment, type AnalysisJob} from "./keeper-analysis";
import {adminPlan} from "./keeper-plan";
import {adminGrowth} from "./keeper-growth";
import {unitKits} from "./unit-kits";
import { equipment } from "./equipment";
import { aquatic } from "./aquatic";
import { aquaticCare } from "./aquatic-care";
import { aquaticCompanion } from "./aquatic-companion";
import { fleetProtection } from "./fleet-protection";
import { lineage } from "./lineage";
import { postRefund } from "./payment-ledger";
import { companionReport } from "./companion-report";
import { farmCare } from "./farm-care";
import { farming } from "./farming";
import { retiredCommerce } from "../../packages/contracts/companion";
import { companion } from "./companion";
import { releaseRetail } from "./retail";
import { spending } from "./spending";
import { retailPayments } from "./retail-payments";
import { feedingPlans } from "./feeding-plans";
import { mealMessages } from "./meal-messages";
import { residents } from "./residents";
import { vetHealth } from "./vet-health";
import { welfareAdmin } from "./welfare-admin";
import { finance } from "./finance";
import { tickets } from "./tickets";
import { customerAdmin } from "./customer-admin";
import { fleet } from "./fleet";
import { fleetAlerts } from "./fleet-alerts";
import { careWishes, mountWishMedia } from "./care-wishes";
import { todayCare } from "./care-today";
import { mealPreparation } from "./care-meals";
import { careSchedule } from "./care-schedule";
import { carePhotos } from "./care-photos";
import { hopper } from "./hopper";
import { inspection } from "./inspection";
import { celebrations } from "./celebrations";
import { achievements } from "./achievements";
import { butler } from "./butler";
import { departures } from "./departures";
import { anniversaries } from "./anniversaries";
import { polls } from "./polls";
import { highlights, mountHighlights } from "./highlights";
import { circle } from "./circle";
import { notifications } from "./notifications";
import { history } from "./history";
import { family } from "./family";
import { growth } from "./growth";
import { roomChat } from "./room-chat";
import { snapshots } from "./snapshots";
import { mountPlayMedia } from "./play-media";
import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import express from "express";
import { resolve } from "node:path";
import type { Store } from "./db";
import { playlist, validMedia } from "./stream";
import { routes, Op } from "../../packages/contracts/registry";
import { Context, Runtime, Failure, sha, sign, equal, deny, log } from "./base";
import { auth, identify } from "./auth";
import { voice } from "./voice";
import { interactions } from "./interactions";
import { market } from "./market";
import { offline, social } from "./community";
import { commerce } from "./orders";
import { product, staff } from "./product";
import { seed } from "./welfare";
@Module({})
class CloudModule {}
export async function server(
  db: Store,
  env: Runtime,
  mediaDir: string,
  options?: { staffOrigin: string; mobile?: boolean },
) {
  const app = express();
  const devices = new DeviceWait();
  app.disable("x-powered-by");
  const staffOnly = options !== undefined;
  if (staffOnly) {
    const origin = new URL(options.staffOrigin);
    if (origin.protocol !== "https:" || origin.origin !== options.staffOrigin)
      throw new Error("A canonical HTTPS staff origin is required");
    app.enable("case sensitive routing");
    app.use((req, res, next) => {
      const reject = (status: number, code: string) => {
        res
          .set("Cache-Control", "no-store")
          .status(status)
          .json({
            error: { code, message: code, details: {} },
          });
      };
      // Validate the actual authority forwarded by the private TLS proxy.
      // Never trust client-supplied X-Forwarded-Host or infer an origin.
      if (
        req.headersDistinct.host?.length !== 1 ||
        req.headers.host?.toLowerCase() !== origin.host
      )
        return reject(403, "FORBIDDEN");
      const read = req.method === "GET" || req.method === "HEAD";
      if (!(
        (options.mobile && req.path.startsWith("/app/v1/")) ||
        req.path.startsWith("/admin/v1/") ||
        (read &&
          (req.path === "/healthz" ||
            req.path === "/staff" ||
            req.path.startsWith("/staff/")))
      ))
        return reject(404, "NOT_FOUND");
      const water = options.mobile && req.method === "PUT" && /^\/app\/v1\/camera-ingest\/[0-9a-f-]{36}\/water$/.test(req.path);
      const change = options.mobile && req.method === "PUT" && /^\/app\/v1\/water-change\/[0-9a-f-]{36}$/.test(req.path);
      const ingest = options.mobile && req.method === "PUT" && /^\/app\/v1\/camera-ingest\/[0-9a-f-]{36}\/\d{1,16}$/.test(req.path);
      if (
        req.method === "OPTIONS" ||
        (((!read && !ingest && !water && !change) || req.headers.origin !== undefined) &&
          req.headers.origin !== origin.origin)
      )
        return reject(403, "FORBIDDEN");
      if (
        !read &&
        (req.headersDistinct["content-type"]?.length !== 1 ||
          req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !==
            (ingest ? (req.is("image/jpeg") ? "image/jpeg" : "video/mp2t") : "application/json"))
      )
        return reject(415, "JSON_REQUIRED");
      next();
    });
  } else {
    app.use("/api/v1/pets/:id/voice", express.json({ limit: "430kb" }));
  }
  if (options?.mobile)
    app.post("/app/v1/account/avatar", express.json({ limit: "140kb", inflate: false }));
  app.use(
    ["/admin/v1/trial-media", "/admin/v1/tasks/:id/complete", "/admin/v1/wishlist/:id/advance"],
    express.json({ limit: "11mb" }),
  );
  app.use(
    [
      ...(staffOnly ? [] : ["/api/v1/sleepovers/:id/checkins"]),
      "/admin/v1/residents/:id/photo",
      "/admin/v1/pets/:id/inspections",
      "/admin/v1/pets/:id/incidents",
      "/admin/v1/hoppers/refills/:id",
    ],
    express.json({ limit: "3mb" }),
  );
  app.use(
    express.json({
      limit: "32kb",
      verify(req, _res, buf) {
        (req as any).raw = buf.toString();
      },
    }),
  );
  if (!staffOnly || options?.mobile) mountWaterChange(app, db, env);
  if (options?.mobile) {
    mountUnitStream(app, db, env);
    mountTrialMedia(app,db,mediaDir);
    mountMobile(app, db, env, devices);
  }
  const closePlayMedia = staffOnly ? undefined : mountPlayMedia(app, db, env);
  app.use("/staff", express.static(resolve("apps/admin/dist")));
  if (!staffOnly) mountPublicMedia(app, db, env, mediaDir);
  app.get("/healthz", (_req, res) =>
    res.json({ ok: true, mode: staffOnly ? "staff" : "simulation" }),
  );
  for (const [name, spec] of Object.entries(routes)) {
    const op = name as Op;
    if (
      staffOnly &&
      (!spec.path.startsWith("/admin/v1/") ||
        (spec.auth !== "staff" && op !== "staffLogin"))
    )
      continue;
    (app as any)[spec.method](
      spec.path.replace(/\{(\w+)\}/g, ":$1"),
      async (req: express.Request, res: express.Response) => {
        try {
          if (retiredCommerce.has(op)) deny(410, "COMPANION_COMMERCE_RETIRED");
          if (Object.values(req.params).some((value) => value.includes("\0")))
            deny(422, "INVALID_INPUT");
          const parsed = spec.body.safeParse(req.body ?? {});
          if (!parsed.success) deny(422, "INVALID_INPUT");
          const c = {
            env,
            now: env.now(),
            body: parsed.data,
            headers: req.headers,
            params: req.params,
            query: req.query,
            raw: (req as any).raw ?? "",
            ip: req.socket.remoteAddress ?? "",
          } as Context;
          let adviceJob:object|undefined;
          let observation:AnalysisJob|undefined;
          let result = await db.tx(async (sql) => {
            c.sql = sql;
            c.now = env.now(); // Use transaction time after waiting for other device actions.
            try {
              if (
                spec.auth === "session" ||
                spec.auth === "member" ||
                op === "register"
              )
                await identify(c);
              if (spec.auth === "session" || spec.auth === "member") {
                if (!c.user) deny(401, "LOGIN_REQUIRED");
                if (spec.auth === "member" && c.user.guest)
                  deny(403, "MEMBER_REQUIRED");
              }
              if (
                c.user?.deletion_ms &&
                spec.method !== "get" &&
                !["undoDeletion", "logout", "deletion"].includes(op)
              )
                deny(403, "DELETION_PENDING");
              if (spec.auth === "staff") {
                const token = (c.headers.cookie ?? "")
                  .split(";")
                  .map((s) => s.trim())
                  .find((s) => s.startsWith("gh_staff="))
                  ?.slice(9);
                c.staff = token
                  ? (
                      await sql(
                        "select * from staff_sessions where token=$1 and expires>$2",
                        [sha(token), c.now],
                      )
                    )[0]
                  : undefined;
                if (!c.staff) deny(401, "STAFF_LOGIN_REQUIRED");
                if (
                  c.staff.actor !== "admin" &&
                  op !== "dashboard" &&
                  op !== "staffLogout" &&
                  !spec.roles.includes(c.staff.actor)
                )
                  deny(403, "FORBIDDEN");
                if (
                  spec.method !== "get" &&
                  !equal(c.headers["x-csrf-token"] ?? "", c.staff.csrf)
                )
                  deny(403, "CSRF_REQUIRED");
              }
              if (
                c.user &&
                [
                  "submitVoice",
                  "say",
                  "post",
                  "comment",
                  "familyMessage",
                ].includes(op)
              ) {
                const [mute] = await sql(
                  "select until_ms::float8 as until_ms from community_mutes where user_id=$1 and until_ms>$2",
                  [c.user.id, c.now],
                );
                if (mute)
                  deny(403, "COMMUNITY_MUTED", { until_ms: mute.until_ms });
              }
              if (op === "keeperPlanAssess") {
                observation = await startStaffAnalysis(c);
                return {plan:null,archive:null};
              }
              const data =
                (await unitAdvice(op,c)) ??
                (await trialDesk(op, c, mediaDir)) ??
                (await powerAdmin(op, c)) ??
                (await waterAdmin(op, c, options?.staffOrigin)) ??
                (await adminPlan(op, c)) ??
                (await adminGrowth(op, c)) ??
                (await unitKits(op, c)) ??
                (await equipment(op, c)) ??
                (await aquatic(op, c)) ??
                (await aquaticCare(op, c)) ??
                (await aquaticCompanion(op, c)) ??
                (await companionReport(op, c)) ??
                (await fleetProtection(op, c)) ??
                (await lineage(op, c)) ??
                (await farmCare(op, c)) ??
                (await farming(op, c)) ??
                (await companion(op, c)) ??
                (await spending(op, c)) ??
                (await auth(op, c)) ??
                (await residents(op, c)) ??
                (await vetHealth(op, c)) ??
                (await feedingPlans(op, c)) ??
                (await mealMessages(op, c)) ??
                (await welfareAdmin(op, c)) ??
                (await customerAdmin(op, c)) ??
                (await tickets(op, c)) ??
                (await retailPayments(op, c)) ??
                (await finance(op, c)) ??
                (await commerce(op, c)) ??
                (await circle(op, c)) ??
                (await highlights(op, c)) ??
                (await polls(op, c)) ??
                (await departures(op, c)) ??
                (await butler(op, c)) ??
                (await anniversaries(op, c)) ??
                (await notifications(op, c)) ??
                (await history(op, c)) ??
                (await family(op, c)) ??
                (await celebrations(op, c)) ??
                (await achievements(op, c)) ??
                (await growth(op, c)) ??
                (await roomChat(op, c)) ??
                (await product(op, c)) ??
                (await fleet(op, c)) ??
                (await fleetAlerts(op, c)) ??
                (await careWishes(op, c)) ??
                (await todayCare(op, c)) ??
                (await mealPreparation(op, c)) ??
                (await careSchedule(op, c)) ??
                (await carePhotos(op, c)) ??
                (await hopper(op, c)) ??
                (await inspection(op, c)) ??
                (await staff(op, c, staffOnly)) ??
                (await social(op, c)) ??
                (await offline(op, c)) ??
                (await market(op, c)) ??
                (await snapshots(op, c)) ??
                (await voice(op, c)) ??
                (await interactions(op, c));
              if(op==="unitAdviceRun") adviceJob=(data as {job:object}).job;
              const valid = spec.response.parse(data);
              if (
                spec.auth === "staff" &&
                (spec.method !== "get" ||
                  [
                    "companionMetrics",
                    "farmingReport",
                    "farmingDesk",
                    "farmCareDesk",
                    "broodDesk",
                    "careHistory",
                    "previewPassport",
                    "fleetProtection",
                    "residentDesk",
                    "vetRecords",
                    "vetHistory",
                    "welfareDesk",
                    "feedingDesk",
                    "mealMessageDesk",
                    "catalogueDesk",
                    "stockHistory",
                    "stayDesk",
                    "staffStayPhoto",
                    "stayContact",
                    "visitDesk",
                    "visitRoster",
                    "shippingDesk",
                    "shippingAddress",
                    "stockDesk",
                    "customers",
                    "customerDetail",
                    "ticketDesk",
                    "staffTicket",
                    "staffOrders",
                    "financeDesk",
                    "financeOrder",
                    "refundDesk",
                    "financeReconciliation",
                    "financeExport",
                  ].includes(op) ||
                  op === "reviewAttachment" ||
                  op === "previewWish" ||
                  op === "previewHighlight" ||
                  op === "carePhoto" ||
                  op === "adoptionDesk" ||
                  op === "placementDesk")
              )
                await log(
                  sql,
                  c.staff!.actor,
                  op,
                  c.params.id ??
                    (op === "saveFleet" || op === "removeFleet"
                      ? c.body.id
                      : op),
                  op === "trialMedia" ? {name:(valid as {name:string}).name} : [
                    "createFarmBatch",
                    "saveFarmRule",
                    "createBrood",
                    "allocateBroodCost",
                    "publishPassport",
                    "revokePassport",
                    "stopFleetScope",
                    "setFleetDependencies",
                    "takeFleetIncident",
                    "releaseFleetIncident",
                    "startFleetRollout",
                    "extendFleetRollout",
                    "rollbackFleetRollout",
                    "createFarmAnimal",
                    "recordFarmCost",
                    "recordFarmGrowth",
                    "recordFarmExit",
                    "farmEvidence",
                    "farmTakeover",
                    "farmResolve",
                    "farmObservation",
                    "farmPresence",
                  ].includes(op)
                    ? { record_id: (valid as any).id }
                    : op === "stayAccess"
                      ? {
                          enabled: c.body.enabled,
                          agreement: c.body.agreement,
                          transport: c.body.transport,
                          accident: c.body.accident,
                          liability: c.body.liability,
                          rabbit_cases: c.body.rabbit_cases,
                        }
                      : op === "reviewStay"
                        ? {
                            decision: c.body.decision,
                            household: c.body.household,
                            video: c.body.video,
                          }
                        : op === "moveApplication" &&
                            c.body.state !== "approved" &&
                            c.body.state !== "completed"
                          ? { state: c.body.state }
                          : op === "redeemVisit"
                            ? {
                                booking_id: (valid as any).id,
                                hygiene: true,
                                briefed: true,
                              }
                            : op === "createVisit"
                              ? {
                                  slot_id: (valid as any).id,
                                  starts_ms: (valid as any).starts_ms,
                                  capacity: c.body.capacity,
                                  price_minor: c.body.price_minor,
                                }
                              : op === "reviewMealMessage"
                                ? { decision: c.body.decision }
                                : [
                                      "authorizeFeedProduct",
                                      "saveMealTemplate",
                                      "saveFeedProduct",
                                      "bindMealTemplate",
                                    ].includes(op)
                                  ? {
                                      version: c.body.version,
                                      product_id: c.body.product_id,
                                      allowed: c.body.allowed,
                                      template_id: c.body.template_id,
                                      effective_day: c.body.effective_day,
                                      listed: c.body.listed,
                                    }
                                  : op === "ship" || op === "deliver"
                                    ? {}
                                    : op === "adjustStock"
                                      ? {
                                          version: c.body.version,
                                          delta: c.body.delta,
                                        }
                                      : op === "saveResident" ||
                                          op === "residentPhoto"
                                        ? { revision: c.body.revision }
                                        : op === "saveVetRecord" ||
                                            op === "withdrawVetRecord"
                                          ? {
                                              record_id: (valid as any).id,
                                              version: (valid as any).version,
                                              state: (valid as any).state,
                                              visibility: (valid as any)
                                                .visibility,
                                            }
                                          : op === "setResidence"
                                            ? {
                                                health: c.body.health,
                                                return_ms: c.body.return_ms,
                                                version: c.body.version,
                                              }
                                            : op === "saveWelfare"
                                              ? {
                                                  version: c.body.version,
                                                  policy: {
                                                    ...c.body.policy,
                                                    weight_min_g: undefined,
                                                    weight_max_g: undefined,
                                                    weight_range:
                                                      c.body.policy
                                                        .weight_min_g !== null,
                                                  },
                                                }
                                              : op === "customerNote"
                                                ? { note: true }
                                                : op === "customerAction"
                                                  ? {
                                                      action: c.body.action,
                                                      hours: c.body.hours,
                                                    }
                                                  : op === "handleTicket"
                                                    ? { action: c.body.action }
                                                    : op === "requestRefund"
                                                      ? {
                                                          amount_minor:
                                                            c.body.amount_minor,
                                                          ticket_id:
                                                            c.params.id,
                                                        }
                                                      : op === "reviewRefund"
                                                        ? {
                                                            decision:
                                                              c.body.decision,
                                                          }
                                                        : op === "reviewWish"
                                                          ? {
                                                              decision:
                                                                c.body.decision,
                                                            }
                                                          : op ===
                                                              "refillHopper"
                                                            ? {
                                                                grams:
                                                                  c.body.grams,
                                                                version:
                                                                  c.body
                                                                    .version,
                                                                photo: true,
                                                              }
                                                            : op ===
                                                                  "reportIncident" ||
                                                                op ===
                                                                  "submitInspection"
                                                              ? {
                                                                  request_id:
                                                                    c.body
                                                                      .request_id,
                                                                  day: c.body
                                                                    .day,
                                                                  shift:
                                                                    c.body
                                                                      .shift,
                                                                  photo: true,
                                                                }
                                                              : op ===
                                                                  "closeIncident"
                                                                ? {
                                                                    resolved: true,
                                                                  }
                                                                : op ===
                                                                    "fulfilWish"
                                                                  ? {
                                                                      state:
                                                                        c.body
                                                                          .state,
                                                                      video:
                                                                        !!c.body
                                                                          .video_base64,
                                                                    }
                                                                  : op ===
                                                                      "reviewHighlight"
                                                                    ? {
                                                                        decision:
                                                                          c.body
                                                                            .decision,
                                                                        title:
                                                                          c.body
                                                                            .title,
                                                                      }
                                                                    : op ===
                                                                        "moderate"
                                                                      ? {
                                                                          decision:
                                                                            c
                                                                              .body
                                                                              .decision,
                                                                          previewed:
                                                                            !!c
                                                                              .body
                                                                              .preview_key,
                                                                        }
                                                                      : op ===
                                                                          "voiceReview"
                                                                        ? {
                                                                            decision:
                                                                              c
                                                                                .body
                                                                                .decision,
                                                                            heard: true,
                                                                          }
                                                                        : op ===
                                                                            "manualFeed"
                                                                          ? {
                                                                              verified: true,
                                                                            }
                                                                          : c.body,
                  c.now,
                );
              return valid;
            } catch (e) {
              if (e instanceof Failure && e.persist) return e;
              throw e;
            }
          });
          if (result instanceof Failure) throw result;
          if (op === "unitPowerSet" && (result as { status: string }).status === "queued")
            devices.wake("power", c.params.id);
          if (op === "unitPowerFeederAction" && ["feed", "stop"].includes(c.body.kind))
            devices.wake("feeder", c.params.id);
          if (op === "unitAdviceModel") await verifyCareModel(db, c.body.model, c.body.revision);
          if (observation) {
            const job:AnalysisJob = observation;
            const answer = await analyzeAssessment(job);
            result = spec.response.parse(await db.tx(sql=>finishStaffAnalysis(sql,c,job,answer)));
          }
          if (adviceJob) await finishAdvice(db,(result as {id:string}).id,adviceJob);
          if (c.cookie) res.setHeader("Set-Cookie", c.cookie);
          res.set(
            "Cache-Control",
            spec.method === "get" &&
              spec.path.includes("/public/") &&
              !spec.path.includes("/share/") &&
              ![
                "publicCertificate",
                "publicPost",
                "residentAvatar",
                "publicPassport",
              ].includes(op)
              ? "public,max-age=30"
              : op === "wishVideo" ||
                  [
                    "spendingStatus",
                    "confirmNightPayment",
                    "pet",
                    "pets",
                    "petProducts",
                    "order",
                    "orders",
                    "receipts",
                    "shared",
                    "catalogue",
                    "wishlist",
                    "shipment",
                    "meals",
                    "residentAvatar",
                  ].includes(op) ||
                  spec.auth === "staff" ||
                  spec.path.includes("/certificate") ||
                  op === "publicPassport" ||
                  /\/(cart|shop|addresses|welcome|welcome-offer|celebrations|achievements|posts|feed|family|memorial|meal-gifts|meal-gift|departures|ask|real-adoption|placements|adoptions|adoption-releases|anniversaries|highlights|polls|notifications|community|moderation)(\/|$)/.test(
                    spec.path,
                  ) ||
                  spec.path.includes("/auth/") ||
                  [
                    "companionWeek",
                    "watchMeals",
                    "joinMeal",
                    "aquaticSubjects",
                    "aquaticFollows",
                    "setAquaticFollow",
                    "revokeReceiptShare",
                  ].includes(op) ||
                  spec.path.includes("/sleepovers") ||
                  spec.path.includes("/visits/") ||
                  spec.path.includes("/me/tickets") ||
                  spec.path.includes("/me/2fa") ||
                  spec.path.includes("/voice") ||
                  spec.path.includes("/control/") ||
                  spec.path.includes("/snapshots")
                ? "private,no-store"
                : "private,no-cache",
          );
          res.json(result);
        } catch (e) {
          res.set("Cache-Control", "no-store");
          const f =
            e instanceof Failure ? e : new Failure(500, "INTERNAL_ERROR");
          if (!(e instanceof Failure)) {
            if (staffOnly) console.error("Staff request failed", op);
            else console.error(e);
          }
          if (f.status === 429)
            res.set("Retry-After", String(f.details.retry_after ?? 60));
          res.status(f.status).json({
            error: { code: f.code, message: f.code, details: f.details },
          });
        }
      },
    );
  }
  if (staffOnly) {
    // Body-parser and static-file errors may contain the input or a local path.
    // Handle them here before the default framework exception logger.
    const safeError: express.ErrorRequestHandler = (err, _req, res, _next) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = [400, 404, 413, 415].includes(err?.status)
        ? err.status
        : 500;
      const code = status === 500 ? "INTERNAL_ERROR" : "INVALID_INPUT";
      res
        .set("Cache-Control", "no-store")
        .status(status)
        .json({
          error: { code, message: code, details: {} },
        });
    };
    app.use(safeError);
    app.use((_req, res) => {
      res
        .set("Cache-Control", "no-store")
        .status(404)
        .json({
          error: { code: "NOT_FOUND", message: "NOT_FOUND", details: {} },
        });
    });
  } else {
    await db.tx(async (sql) => {
      await seed(sql, env.now());
      // An old snack is not a scheduled meal. Retire unfulfilled holds without
      // erasing the payment or pretending an uncertain dispatch was successful.
      for (const r of await sql(`select o.id from orders o join slots s on s.id=o.slot
       where s.kind='snack' and o.state='paid' and not exists(select 1 from job_orders jo join jobs j on j.id=jo.job where jo.order_id=o.id and j.state='served')`))
        await postRefund(sql, r.id, env.now(), "commerce-retired");
      await sql(
        "update jobs set state='refunded',cause='commerce-retired' where state in ('scheduled','retrying','waiting_pet','manual','queued') and slot in(select id from slots where kind='snack')",
      );
      // Previously captured transactions are still
      // reconciled against the original ledger and late captures reversed.
      await sql(
        "update orders set state='cancelled',cancel_reason='commerce-retired' where state='pending'",
      );
      for (const r of await sql("select id from retail where state='pending'"))
        await releaseRetail(sql, r.id, env.now(), "commerce-retired");
    });
  }
  const nest = await NestFactory.create(CloudModule, new ExpressAdapter(app), {
    logger: false,
    bodyParser: false,
  });
  await nest.init();
  if (closePlayMedia) nest.getHttpServer().once("close", closePlayMedia);
  return nest;
}

function mountPublicMedia(
  app: express.Express,
  db: Store,
  env: Runtime,
  mediaDir: string,
) {
  // Recheck publication for every byte-range request, including old shared URLs.
  mountHighlights(app, db, env, mediaDir);
  mountWishMedia(app, db, env, mediaDir);
  app.get("/media/post/:id.mp4", async (req, res) => {
    res.set("Cache-Control", "private,no-store");
    const [row] = await db.tx((sql) =>
      sql(
        `select r.media->>'landscape' as file from visible_contributions c
      join receipts r on r.id=c.receipt_id where c.id=$1 and c.channel='post' and r.kind='video' and exists(select 1 from authorized_post_receipts a where a.post_id=c.id)`,
        [req.params.id],
      ),
    );
    if (!row || !/^[a-zA-Z0-9-]+\.mp4$/.test(row.file)) {
      res.sendStatus(404);
      return;
    }
    res.sendFile(row.file, { root: resolve(mediaDir), dotfiles: "deny" });
  });
  app.get("/media/:file", async (req, res) => {
    const file = req.params.file,
      exp = Number(req.query.exp);
    if (
      (file.startsWith("wish-") && file.endsWith("-evidence.mp4")) ||
      !/^[a-zA-Z0-9-]+\.(png|mp4|m3u8|ts)$/.test(file) ||
      !validMedia(env, file, exp, String(req.query.sig ?? ""))
    ) {
      res.sendStatus(403);
      return;
    }
    if (
      file.endsWith(".mp4") &&
      (
        await db.tx((sql) =>
          sql(
            `select 1 from manual_proofs p left join receipts r on r.job=p.job
      where $1 in (p.stored_name,r.media->>'landscape',r.media->>'portrait')
      union all select 1 from receipts r join jobs j on r.job=j.id where $1 in (r.media->>'landscape',r.media->>'portrait')
      and (r.sponsors not in ('[]'::jsonb,'["GrowingHome"]'::jsonb) or j.cause='manual-evidence' or j.state<>'served'
      or not exists(select 1 from ledger l where l.job=j.id and l.kind='served' and l.units=1)) limit 1`,
            [file],
          ),
        )
      ).length
    ) {
      res.set("Cache-Control", "no-store").sendStatus(403);
      return;
    }
    const camera = file.match(/^(.+)-(wide|feeder)(?:-[0-9]+)?\.(?:m3u8|ts)$/);
    if (camera) {
      const [p] = await db.tx((sql) =>
        sql(
          "select p.health,p.fault,p.maintenance from pets p join streams s on s.habitat_id=p.habitat and s.enabled and s.source=$2 where p.id=$1",
          [camera[1], camera[2]],
        ),
      );
      if (
        !p ||
        p.maintenance ||
        p.health !== "active" ||
        ["offline", "stream_down"].includes(p.fault)
      ) {
        res.set("Cache-Control", "no-store").sendStatus(409);
        return;
      }
    }
    if (file.endsWith(".m3u8")) {
      res
        .set("Cache-Control", "no-store")
        .type("application/vnd.apple.mpegurl")
        .send(playlist(env, file, env.now()));
      return;
    }
    res
      .set("Cache-Control", "private,no-store")
      .sendFile(file, { root: resolve(mediaDir), dotfiles: "deny" });
  });
}
