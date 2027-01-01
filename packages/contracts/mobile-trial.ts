import { z } from "zod";
import { trialSound } from "./trial-sound";
export const trialInteraction = z.strictObject({
  group: z.string().regex(/^[a-z0-9-]{1,40}$/),
  kind: z.enum([
    "heart",
    "unheart",
    "save",
    "unsave",
    "follow",
    "unfollow",
    "adopt",
    "unadopt",
    "feed",
    "light",
  ]),
  request: z.uuid().optional(),
});
const short = (n: number) => z.string().trim().min(1).max(n);
const memberNames = z.array(short(30)).min(1).max(100)
  .refine((names) => new Set(names).size === names.length);
export const trialContent = z.strictObject({
  members: memberNames.optional(),
  name: short(30),
  title: short(80),
  intro: short(240),
  format: z.enum(["video", "album", "live"]),
  sound: trialSound.optional(),
  clip: z.string().regex(/^(?:[A-Za-z0-9_-]{1,80}\.mp4)?$/),
  pages: z
    .array(
      z.strictObject({
        image: z.string().regex(/^(?:dawn|dusk|asset-[a-f0-9]{64}\.jpg)$/),
        text: short(100),
      }),
    )
    .min(1)
    .max(9),
  liveNote: short(160),
  binding: z.enum(["none", "feeder", "lamp"]),
});
export type TrialContent = z.infer<typeof trialContent>;
const pet = z.object({
  id: z.string(),
  species: z.string(),
  revision: z.number().int(),
  published: z.boolean(),
  adoptable: z.boolean(),
  adopter: z.string().nullable(),
  content: trialContent,
});
export type TrialPet = z.infer<typeof pet>;
const videoFields = z.strictObject({
  format: trialContent.shape.format.optional(),
  pages: trialContent.shape.pages.nullish(),
  liveNote: trialContent.shape.liveNote.nullish(),
  playClip: z.string().nullable().optional(),
  petId: short(40),
  title: short(80),
  intro: short(600),
  sound: trialSound.optional(),
  clip: z.string().regex(/^(?:asset-[a-f0-9]{64}\.mp4)?$/),
  poster: z.string().regex(/^(?:dawn|dusk|asset-[a-f0-9]{64}\.jpg)$/),
  published: z.boolean(),
  revision: z.int().min(0),
});
const video = videoFields.extend({ id: z.uuid() });
export type TrialVideo = z.infer<typeof video>;
export const careModel = z.enum([
  "qwen3.7-flash",
  "qwen4-flash",
  "qwen3-vl-plus",
]);
export function trialRoutes(route: typeof import("./registry").route) {
  return {
    unitAdviceRead: route(
      "get",
      "/admin/v1/unit-advice/{id}",
      "staff",
      z.strictObject({}),
      z.object({
        configured: z.boolean(),
        provider: z.string(),
        model: z.string(),
        revision: z.int(),
        models: z.array(z.string()),
        reviews: z.array(
          z.object({
            id: z.uuid(),
            created: z.number(),
            state: z.string(),
            baseline: z.string(),
            provider: z.string(),
            model: z.string(),
            evidence: z.record(z.string(), z.unknown()),
            result: z.record(z.string(), z.unknown()).nullable(),
          }),
        ),
      }),
    ),
    unitAdviceModel: route(
      "post",
      "/admin/v1/unit-advice/{id}/model",
      "staff",
      z.strictObject({ model: careModel, revision: z.int().min(0) }),
      z.object({ ok: z.boolean() }),
    ),
    unitAdviceRun: route(
      "post",
      "/admin/v1/unit-advice/{id}/run",
      "staff",
      z.strictObject({ baseline: short(1000) }),
      z.object({ id: z.uuid() }),
    ),
    unitAdviceDecide: route(
      "post",
      "/admin/v1/unit-advice/{id}/decide",
      "staff",
      z.strictObject({ review: z.uuid(), accept: z.boolean() }),
      z.object({ ok: z.boolean() }),
    ),
    unitPetCreate: route(
      "post",
      "/admin/v1/unit-pet/{id}",
      "staff",
      z.strictObject({ name: short(30), members: memberNames }),
      z.object({ id: z.string() }),
    ),
    unitLiveRead: route(
      "get",
      "/admin/v1/unit-live/{id}",
      "staff",
      z.strictObject({}),
      z.object({
        revision: z.int(),
        asset: z.string().nullable(),
        enabled: z.boolean(),
        pets: z.array(z.string()),
        choices: z.array(z.object({ id: z.string(), name: z.string() })),
        account: z.string().nullable(),
        memberCount: z.int().nonnegative(),
        cameras: z.array(z.object({ id: z.string(), name: z.string() })),
        online: z.boolean(),
        water: z.array(z.object({ asset: z.string(), at: z.number(), celsius: z.number() })),
        reels: z.array(
          z.object({
            id: z.uuid(), at: z.number(), visible: z.boolean(), seconds: z.number(),
            story: z.object({
              title: z.string(), width: z.int().positive(), height: z.int().positive(),
              captions: z.array(z.string()).length(3),
            }).optional(),
          }),
        ),
      }),
    ),
    unitKeeperPublish: route(
      "post",
      "/admin/v1/unit-live/{id}/reel",
      "staff",
      z.strictObject({ reel: z.uuid(), visible: z.boolean() }),
      z.object({ ok: z.boolean() }),
    ),
    unitLiveSave: route(
      "post",
      "/admin/v1/unit-live/{id}",
      "staff",
      z.strictObject({
        revision: z.int().min(0),
        asset: z.string().max(100).nullable(),
        enabled: z.boolean(),
        pets: z.array(short(40)).max(100),
      }),
      z.object({ channel: z.string(), key: z.string().nullable() }),
    ),
    trialDesk: route(
      "get",
      "/admin/v1/mobile-trial",
      "staff",
      z.strictObject({}),
      z.object({
        items: z.array(pet),
        next_cursor: z.string().nullable().optional(),
        videos: z.array(video),
        invites: z.array(
          z.object({
            id: z.string(),
            suffix: z.string().nullable(),
            state: z.enum(["已用", "未用", "已停用", "过期"]),
            used: z.number().nullable(),
            expires: z.number(),
          }),
        ),
      }),
    ),
    trialEdit: route(
      "post",
      "/admin/v1/mobile-trial/{id}",
      "staff",
      z.strictObject({
        adoptable: z.boolean().optional(),
        adopter: z.uuid().nullable().optional(),
        revision: z.number().int(),
        published: z.boolean(),
        content: trialContent,
      }),
      z.object({ ok: z.boolean() }),
    ),
    trialVideoRemove: route(
      "post",
      "/admin/v1/trial-videos/{id}/remove",
      "staff",
      z.strictObject({ revision: z.int().positive() }),
      z.object({ ok: z.boolean() }),
    ),
    trialVideoSave: route(
      "post",
      "/admin/v1/trial-videos/{id}",
      "staff",
      videoFields,
      z.object({ ok: z.boolean() }),
    ),
    trialSoundPreview: route(
      "get",
      "/admin/v1/trial-sound/{id}",
      "staff",
      z.strictObject({}),
      z.object({ data: z.string(), type: z.enum(["audio/mp4", "video/mp4"]) }),
    ),
    trialMedia: route(
      "post",
      "/admin/v1/trial-media",
      "staff",
      z.strictObject({
        format: z.enum(["jpg", "mp4", "m4a"]),
        data: z.string().min(4).max(9786712),
      }),
      z.object({ name: z.string() }),
    ),
    trialMembers: route(
      "get",
      "/admin/v1/trial-members",
      "staff",
      z.strictObject({}),
      z.object({
        items: z.array(z.object({ id: z.uuid(), nickname: z.string() })),
      }),
    ),
    trialDisable: route(
      "post",
      "/admin/v1/trial-invites/{id}/disable",
      "staff",
      z.strictObject({}),
      z.object({ ok: z.boolean() }),
    ),
    trialInvite: route(
      "post",
      "/admin/v1/trial-invites",
      "staff",
      z.strictObject({
        hours: z.number().int().min(1).max(720),
        count: z.number().int().min(1).max(50),
      }),
      z.object({ codes: z.array(z.string()), expires: z.number() }),
    ),
  };
}
