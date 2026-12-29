import { schnorr } from "@noble/curves/secp256k1.js";
import { z } from "zod";

const encodedKey = /^[0-9a-f]{64}$/;
export const publicKeySchema = z.string().refine((value) => {
  if (!encodedKey.test(value)) return false;
  try {
    schnorr.utils.lift_x(BigInt(`0x${value}`));
    return true;
  } catch {
    return false;
  }
});
