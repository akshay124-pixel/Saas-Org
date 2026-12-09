import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "./client";
import { products } from "./schema";

export async function findOrganizationProduct(db: DbOrTx, organizationId: string, productId: string) {
  const [product] = await db.select().from(products)
    .where(and(eq(products.organizationId, organizationId), eq(products.id, productId))).limit(1);
  return product;
}
