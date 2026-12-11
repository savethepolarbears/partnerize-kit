import * as z from "zod/v4";
import { PZ_ID_REGEX } from "./config.js";

export const CONVERSION_INTERVAL_FIELDS = [
  "date_time",
  "approved_at",
  "status_updated_at",
  "check_in_date",
  "check_out_date",
] as const;

export const NON_CONVERSION_INTERVAL_FIELDS = ["date_time"] as const;

export type AnalyticsIntervalField = (typeof CONVERSION_INTERVAL_FIELDS)[number];

/**
 * Shared Transaction Query item schema enforced by CLI, MCP server, and PartnerizeClient.
 * Per-type required fields are a kit-side guardrail (the OpenAPI 1.4.99 item schema is
 * empty; the official spec example shows an untracked query carrying all fields).
 */
export const TqItemSchema = z
  .object({
    camref: z.string().trim().regex(PZ_ID_REGEX, "Valid alphanumeric Partnerize camref required"),
    transactionQueryType: z.enum(["untracked", "incorrect_commission", "declined"]),
    conversionReference: z.string().trim().min(1, "conversionReference is required").max(256),
    conversionDateTime: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/, "Use 'YYYY-MM-DD HH:mm:ss' or 'YYYY-MM-DD HH:mm'")
      .optional(),
    conversionValue: z.number().finite().nonnegative().optional(),
    conversionCurrency: z
      .string()
      .trim()
      .regex(/^[a-zA-Z]{3}$/, "Use 3-letter ISO-4217 currency code")
      .transform((c) => c.toUpperCase())
      .optional(),
    expectedCommission: z.number().finite().nonnegative().optional(),
    publisherReference: z.string().trim().max(128).optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.transactionQueryType === "untracked") {
      if (val.conversionValue === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "conversionValue is required when transactionQueryType='untracked'.",
        });
      }
      if (val.expectedCommission === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "expectedCommission is required when transactionQueryType='untracked'.",
        });
      }
      if (!val.conversionDateTime) {
        ctx.addIssue({
          code: "custom",
          message: "conversionDateTime is required when transactionQueryType='untracked'.",
        });
      }
    }
    if (val.transactionQueryType === "incorrect_commission" && val.expectedCommission === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "expectedCommission is required when transactionQueryType='incorrect_commission'.",
      });
    }
  });

export type ValidatedTqItem = z.infer<typeof TqItemSchema>;
