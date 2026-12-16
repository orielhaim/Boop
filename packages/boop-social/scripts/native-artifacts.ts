import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const androidApi = "26";
export const targets = new Map([
  ["x86", ["i686-linux-android", "i686-linux-android"]],
  ["x86_64", ["x86_64-linux-android", "x86_64-linux-android"]],
  ["arm64-v8a", ["aarch64-linux-android", "aarch64-linux-android"]],
  ["armeabi-v7a", ["armv7-linux-androideabi", "armv7a-linux-androideabi"]],
]);

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

// Hash the effective toolchain in the crate's own directory: MDK carries
// a rustup override, whereas Social follows the project's active toolchain.
export async function cargoBuildInputs(
  root: string,
  env: NodeJS.ProcessEnv,
  configuration: unknown,
) {
  function version(command: string[]) {
    const result = Bun.spawnSync(command, {
      cwd: root,
      env,
      stdin: "ignore",
      stderr: "inherit",
      stdout: "pipe",
    });
    if (!result.success) throw new Error(`Could not identify ${command[0]}`);
    return result.stdout.toString().trim();
  }
  const hash = createHash("sha256");
  const environment = Object.entries(env)
    .filter(([name]) =>
      /^(?:CARGO_(?:BUILD_(?!JOBS$)|PROFILE|TARGET_(?!DIR$)|ENCODED_RUSTFLAGS$)|RUSTFLAGS|RUSTDOCFLAGS|RUSTUP_TOOLCHAIN$|RUSTC(?:_|$)|CC(?:_|$)|CXX(?:_|$)|CFLAGS(?:_|$)|CXXFLAGS(?:_|$)|AR(?:_|$)|RANLIB(?:_|$)|PKG_CONFIG(?:_|$)|MAKEFLAGS$|OPENSSL_|SODIUM_|BOOP_MSYS2_BIN$|PATH$|SDKROOT$|IPHONEOS_DEPLOYMENT_TARGET$|ODIN$)/i.test(
        name,
      ),
    )
    .sort(([a], [b]) => a.localeCompare(b));
  hash.update(
    JSON.stringify({
      configuration,
      rustc: version(["rustc", "-vV"]),
      cargo: version(["cargo", "-V"]),
      bun: Bun.version,
      environment,
    }),
  );
  const directories = new Set([
    resolve(root, env.CARGO_HOME ?? join(homedir(), ".cargo")),
  ]);
  for (let directory = root; ; directory = dirname(directory)) {
    directories.add(join(directory, ".cargo"));
    if (dirname(directory) === directory) break;
  }
  for (const directory of directories) {
    for (const name of ["config", "config.toml"]) {
      const path = join(directory, name);
      if (!(await Bun.file(path).exists())) continue;
      const bytes = await readFile(path);
      hash.update(JSON.stringify([path, bytes.length]));
      hash.update(bytes);
    }
  }
  return hash;
}

type ArtifactStamps = Record<string, string>;
async function artifactStamps(
  path: string,
  artifacts: string[],
): Promise<ArtifactStamps> {
  const files = [];
  for (const artifact of artifacts) {
    const file = join(path, artifact);
    if ((await Bun.file(file).stat()).isDirectory()) {
      const tree = new Bun.Glob("**/*");
      for await (const child of tree.scan({
        cwd: file,
        dot: true,
        onlyFiles: true,
      })) {
        files.push(join(artifact, child));
      }
    } else {
      files.push(artifact);
    }
  }
  const hashes: ArtifactStamps = {};
  for (const file of files.sort()) {
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(join(path, file)))
      hash.update(bytes);
    hashes[file.replaceAll("\\", "/")] = hash.digest("hex");
  }
  return hashes;
}

export async function isCurrent(path: string, input: string, files: string[]) {
  try {
    const stamp: unknown = await Bun.file(join(path, "provenance.json")).json();
    return (
      object(stamp) &&
      stamp.input === input &&
      JSON.stringify(stamp.artifacts) ===
        JSON.stringify(await artifactStamps(path, files))
    );
  } catch {
    return false;
  }
}

export async function writeProvenance(
  path: string,
  input: string,
  files: string[],
) {
  const artifacts = await artifactStamps(path, files);
  await writeFile(
    join(path, "provenance.json"),
    JSON.stringify({ input, artifacts }, null, 2) + "\n",
  );
}

export async function ndkRoot(version?: string) {
  const env = process.env;
  const explicit = env.ANDROID_NDK_HOME ?? env.ANDROID_NDK_ROOT;
  if (explicit) return resolve(explicit);
  const sdk = env.ANDROID_SDK_ROOT ?? env.ANDROID_HOME;
  if (!sdk) throw new Error("Set ANDROID_NDK_HOME or ANDROID_HOME");
  const directory = join(sdk, "ndk");
  if (version) return join(directory, version);
  const versions = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((first, second) =>
      second.localeCompare(first, "en", { numeric: true }),
    );
  if (!versions[0]) throw new Error("No installed Android NDK found");
  return join(directory, versions[0]);
}

export function parseAbis(value?: string) {
  const names = value?.split(",").map((name) => name.trim()) ?? [
    ...targets.keys(),
  ];
  return [...new Set(names)].map((name) => {
    const entry = targets.get(name);
    if (!entry) throw new Error(`Unsupported Android ABI: ${name}`);
    const [rustTarget, clangTarget] = entry;
    if (!rustTarget || !clangTarget)
      throw new Error(`Invalid target mapping: ${name}`);
    return { name, rustTarget, clangTarget: clangTarget + androidApi };
  });
}
