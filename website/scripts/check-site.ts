/// <reference types="bun" />

import { readdir } from "node:fs/promises";
import { join } from "node:path";

// The app opens these URLs directly. Older versions of the policy are still
// linked from outside this repository, including individual sections.
const origin = "https://boop.orielhaim.com";
const dist = join(import.meta.dir, "../dist");
const files = new Set(
  (await readdir(dist, { recursive: true })).map(
    (path) => "/" + path.replaceAll("\\", "/"),
  ),
);
const pages = new Map<string, Set<string>>();
const links = new Map<string, string>();
const failures: string[] = [];

for (const file of files) {
  if (!file.endsWith(".html")) continue;
  const path = file === "/index.html" ? "/" : file.slice(0, -5);
  const ids = new Set<string>();
  const record = (href: string | null) => {
    if (!href) return;
    const url = new URL(href, origin + path);
    if (url.origin === origin) links.set(url.pathname + url.hash, path);
  };
  let titleCount = 0;
  let canonical: string | null = null;
  const rewriter = new HTMLRewriter()
    .on("[id]", {
      element(el) {
        const id = el.getAttribute("id")!;
        if (ids.has(id)) failures.push(`${path} has duplicate ID ${id}`);
        ids.add(id);
      },
    })
    .on("h1", {
      element() {
        titleCount++;
      },
    })
    .on("#menu a", {
      element(el) {
        const here = el.getAttribute("href") === path;
        if (here !== (el.getAttribute("aria-current") === "page"))
          failures.push(`Incorrect active navigation link on ${path}`);
      },
    })
    .on("[href]", {
      element(el) {
        const href = el.getAttribute("href");
        if (el.getAttribute("rel") === "canonical") canonical = href;
        record(href);
      },
    })
    .on("img", {
      element(el) {
        if (!el.hasAttribute("alt"))
          failures.push(`Missing image alt on ${path}`);
      },
    })
    .on("[src]", {
      element(el) {
        record(el.getAttribute("src"));
      },
    })
    .on("[srcset]", {
      element(el) {
        for (const item of el.getAttribute("srcset")!.split(","))
          record(item.trim().split(/\s+/)[0]);
      },
    })
    .on('meta[property="og:image"]', {
      element(el) {
        record(el.getAttribute("content"));
      },
    });
  await rewriter.transform(new Response(Bun.file(join(dist, file)))).text();
  if (titleCount !== 1)
    failures.push(`${path} has ${titleCount} main headings`);
  if (path !== "/404" && canonical !== origin + path)
    failures.push(`Wrong canonical on ${path}`);
  pages.set(path, ids);
}

for (const path of ["/", "/beta", "/privacy", "/social-policy", "/404"]) {
  if (!pages.has(path)) failures.push(`Missing page ${path}`);
}
for (const id of [
  "information-boop-handles",
  "local-storage-and-cryptographic-identity",
  "messages-and-decentralized-delivery",
  "voice-and-video-calls",
  "device-permissions",
  "third-party-services-and-sharing",
  "security-and-encryption",
  "retention-and-deletion",
  "childrens-privacy",
  "changes-to-this-policy",
  "contact",
  "identity-and-local-data",
  "messages-media-and-calls",
  "optional-social-feature",
  "permissions-and-optional-processing",
  "privacy-contact",
])
  links.set("/privacy#" + id, "legacy bookmark");

for (const [href, from] of links) {
  const [path, hash] = href.split("#");
  const ids = pages.get(path);
  if (!ids && !files.has(path))
    failures.push(`Broken link from ${from} to ${href}`);
  if (ids && hash && !ids.has(decodeURIComponent(hash)))
    failures.push(`Missing anchor in ${href}`);
}

if (failures.length) throw new Error(failures.join("\n"));
console.log(`Verified ${pages.size} pages and ${links.size} local URLs.`);
