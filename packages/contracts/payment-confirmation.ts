import { z } from "zod";

export const paymentBody = z.strictObject({
  confirmation: z.string().min(1).max(180).optional(),
});
