import { z } from "zod";
import { HqError } from "@hq/shared";

export const IdParam = z.object({ id: z.uuid() });

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  return schema.parse(data ?? {});
}

export function notFound(what: string): never {
  throw new HqError("NOT_FOUND", `${what} not found`);
}

export const num = (v: unknown) => (v == null ? null : Number(v));
