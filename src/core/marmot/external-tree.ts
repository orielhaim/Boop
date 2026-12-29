import { z } from "zod";

export const externalTreeInvite = z.object({
  deliveryId: z.string().min(1),
  transportSender: z.string().nullish(),
  unverifiedGroupId: z.string().nullish(),
  unverifiedGroupName: z.string().nullish(),
  unverifiedGroupDescription: z.string().nullish(),
  externalHosts: z.array(
    z.object({ ascii: z.string().min(1), unicode: z.string().min(1) }),
  ),
  blobSize: z.number().int().nonnegative(),
  receivedAt: z.number().nonnegative(),
  availableUntil: z.number().int().nonnegative().max(8_640_000_000_000),
});
export type MarmotExternalTreeInvite = z.infer<typeof externalTreeInvite>;

/** Declaring a delivery ID is insufficient for network consent. The
 * displayed identity, cost, metadata, deadline and hosts must still match. */
export function sameTreeOffer(
  reviewed: MarmotExternalTreeInvite,
  current: MarmotExternalTreeInvite,
) {
  return (
    current.externalHosts.length > 0 &&
    reviewed.deliveryId === current.deliveryId &&
    reviewed.transportSender === current.transportSender &&
    reviewed.unverifiedGroupId === current.unverifiedGroupId &&
    reviewed.unverifiedGroupName === current.unverifiedGroupName &&
    reviewed.unverifiedGroupDescription ===
      current.unverifiedGroupDescription &&
    reviewed.receivedAt === current.receivedAt &&
    reviewed.availableUntil === current.availableUntil &&
    reviewed.blobSize === current.blobSize &&
    reviewed.externalHosts.length === current.externalHosts.length &&
    reviewed.externalHosts.every(
      ({ ascii, unicode }, i) =>
        ascii === current.externalHosts[i].ascii &&
        unicode === current.externalHosts[i].unicode,
    )
  );
}
