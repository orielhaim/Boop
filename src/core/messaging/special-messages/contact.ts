import { z } from "zod";
import { parsePublicKey, publicKeySchema, toNpub } from "@/core/identity/keys";
import { nip05Address } from "@/core/nostr/nip05";

export const contactKind = 24887;

const cleanLine = (value: string) =>
  value.replace(/[\u0000-\u001f\u007f]/gu, "").trim();

const contactSchema = z
  .object({
    type: z.literal("contact"),
    v: z.literal(1),
    name: z.string().min(1).max(120),
    publicKey: publicKeySchema.nullish(),
    nip05: z.string().max(256).nullish(),
    phone: z.string().max(40).nullish(),
    about: z.string().max(300).nullish(),
  })
  .strict()
  .refine(
    (data) => Boolean(data.publicKey || data.nip05 || data.phone),
    { message: "Contact must include a public key, NIP-05, or phone" },
  );

export type ContactPayload = z.output<typeof contactSchema>;

export function parseContactMessage(raw: string): ContactPayload | null {
  if (!raw || raw.length > 4_096) return null;
  try {
    const parsed = contactSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const data = parsed.data;
    const nip05 = data.nip05?.trim() || null;
    if (nip05 && !nip05Address(nip05)) return null;
    return {
      ...data,
      name: cleanLine(data.name),
      nip05,
      phone: data.phone ? cleanLine(data.phone) || null : null,
      about: data.about ? cleanLine(data.about) || null : null,
    };
  } catch {
    return null;
  }
}

export function encodeContactMessage(input: {
  name: string;
  keyInput?: string;
  nip05?: string;
  phone?: string;
  about?: string;
}): string {
  const name = cleanLine(input.name);
  const keyText = input.keyInput?.trim() ?? "";
  const publicKey = keyText ? parsePublicKey(keyText) : null;
  if (keyText && !publicKey) {
    throw new Error("Invalid public key");
  }
  const nip05Text = input.nip05?.trim() ?? "";
  if (nip05Text && !nip05Address(nip05Text)) {
    throw new Error("Invalid NIP-05 address");
  }
  const phone = input.phone ? cleanLine(input.phone) || null : null;
  const about = input.about ? cleanLine(input.about) || null : null;

  return JSON.stringify(
    contactSchema.parse({
      type: "contact",
      v: 1,
      name,
      publicKey,
      nip05: nip05Text || null,
      phone,
      about,
    }),
  );
}

export function contactDisplayHandle(contact: ContactPayload): string | null {
  if (contact.nip05) return contact.nip05;
  if (contact.publicKey) {
    const npub = toNpub(contact.publicKey);
    return `${npub.slice(0, 12)}…${npub.slice(-6)}`;
  }
  return contact.phone ?? null;
}
