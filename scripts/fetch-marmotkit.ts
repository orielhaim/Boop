import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import pin from "../modules/boop-marmot/mdk.json";
import {
  cargoBuildInputs,
  isCurrent,
  ndkRoot,
  parseAbis,
  targets,
  writeProvenance,
} from "../packages/boop-social/scripts/native-artifacts";

const moduleRoot = resolve(import.meta.dir, "../modules/boop-marmot");
const patch = join(moduleRoot, `mdk-${pin.version}.patch`);
const sdk = join(moduleRoot, "sdk");
const platform = process.argv[2];
if (platform !== "android" && platform !== "ios")
  throw new Error(
    "Usage: bun scripts/fetch-marmotkit.ts android|ios [Android ABIs]",
  );
if (platform === "ios" && process.platform !== "darwin")
  throw new Error("MarmotKit for iOS requires macOS and Xcode");

const windows = process.platform === "win32";
const requested = process.argv[3] ?? [...targets.keys()].join(",");
const abis = platform === "android" ? parseAbis(requested) : [];
const abiSet = createHash("sha256")
  .update(requested)
  .digest("hex")
  .slice(0, 12);
const dest =
  platform === "android"
    ? join(moduleRoot, "android", "build", "generated", "marmotKit", abiSet)
    : join(sdk, "marmotkit-ios");
const ndk =
  platform === "android"
    ? (await ndkRoot(process.env.BOOP_MDK_NDK_VERSION)).replaceAll("\\", "/")
    : undefined;
const artifacts =
  platform === "ios"
    ? ["MarmotKit.xcframework", "MarmotKit.swift", "PrivacyInfo.xcprivacy"]
    : ["kotlin", "jniLibs"];
const tree = join(sdk, `mdk-${pin.tree.slice(0, 16)}`);
const crate = join(tree, "crates", "marmot-uniffi");

async function fingerprint() {
  const inputs = await cargoBuildInputs(tree, env, {
    pin,
    platform,
    abis,
    ndk,
  });
  const compiler = Bun.file(odin);
  inputs.update(JSON.stringify([odin, compiler.size, compiler.lastModified]));
  for (const file of [
    import.meta.path,
    resolve(
      import.meta.dir,
      "../packages/boop-social/scripts/native-artifacts.ts",
    ),
    patch,
  ])
    inputs.update(await readFile(file));
  if (ndk) inputs.update(await readFile(join(ndk, "source.properties")));
  return inputs.digest("hex");
}
function run(
  cmd: string[],
  cwd = tree,
  env: NodeJS.ProcessEnv = process.env,
  capture = false,
) {
  const result = Bun.spawnSync(cmd, {
    cwd,
    env,
    stdout: capture ? "pipe" : "inherit",
    stderr: "inherit",
  });
  if (!result.success) throw new Error(`${cmd[0]} failed (${result.exitCode})`);
  return result.stdout?.toString().trim();
}

function verifySource(dir: string) {
  const git = (...args: string[]) =>
    run(["git", ...args], dir, process.env, true);
  if (
    git("rev-parse", "HEAD") !== pin.commit ||
    git("write-tree") !== pin.tree ||
    git("ls-files", "--others", "--exclude-standard")
  )
    throw new Error(
      "Unexpected MarmotKit source or patch. Check the pinned commit and patched tree.",
    );
  git("diff", "--quiet");
}

await mkdir(sdk, { recursive: true });
if (!(await Bun.file(join(tree, ".git", "HEAD")).exists())) {
  const temp = await mkdtemp(join(sdk, "source-"));
  try {
    run(["git", "init", "--quiet"], temp);
    run(["git", "config", "core.autocrlf", "false"], temp);
    run(
      [
        "git",
        "fetch",
        "--depth=1",
        "https://github.com/marmot-protocol/mdk.git",
        pin.commit,
      ],
      temp,
    );
    run(["git", "checkout", "--quiet", "--detach", pin.commit], temp);
    run(["git", "apply", "--index", "--whitespace=error", patch], temp);
    verifySource(temp);
    await rename(temp, tree);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
verifySource(tree);

const provisioned = join(sdk, "odin-dev-2026-10");
const odin = process.env.ODIN || Bun.which("odin") || join(provisioned, "odin");
if (!(await Bun.file(odin).exists())) {
  if (windows || process.env.ODIN)
    throw new Error(
      "Set ODIN to the pinned Odin dev-2026-10 (84bc3fc) compiler",
    );
  run(["bash", "scripts/install-odin.sh", provisioned]);
}

const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : join(sdk, "target");
const env = { ...process.env, ODIN: odin, CARGO_TARGET_DIR: targetDir };
const input = await fingerprint();
if (await isCurrent(dest, input, artifacts)) {
  console.info(dest);
  process.exit(0);
}
const output =
  platform === "ios" ? join(crate, "output") : join(crate, "output", "android");

async function buildWindowsAndroid(ndk: string, directory: string) {
  const toolchain = `${ndk}/toolchains/llvm/prebuilt/windows-x86_64`;
  const clang = `${toolchain}/bin/clang.exe`;
  if (!(await Bun.file(clang).exists()))
    throw new Error("Android NDK Windows clang is missing");
  const make = Bun.which("make");
  const perl = Bun.which("perl");
  if (!make || !perl)
    throw new Error(
      "Add native Windows Perl and MSYS2 make to PATH for the Android SQLCipher build",
    );
  const msysPerl = join(dirname(make), "perl.exe");
  const androidPerl =
    process.env.OPENSSL_SRC_PERL ??
    ((await Bun.file(msysPerl).exists()) ? msysPerl : perl);
  const kotlin = join(directory, "kotlin");
  // Run MDK's generator against each target before stripping it. Compiling
  // the binding tool alone avoids a second runtime and SQLCipher host build.
  run(
    ["cargo", "build", "--locked", "--release", "-p", "marmot-android-bindgen"],
    tree,
    env,
  );
  const generator = join(targetDir, "release", "marmot-android-bindgen.exe");
  let bindings: Buffer | undefined;
  const androidTarget = join(targetDir, "android");
  for (const { name, rustTarget, clangTarget } of abis) {
    const targetKey = rustTarget.replaceAll("-", "_");
    const cargoKey = targetKey.toUpperCase();
    const alignment =
      name === "arm64-v8a" || name === "x86_64"
        ? [
            "-C",
            "link-arg=-Wl,-z,max-page-size=16384",
            "-C",
            "link-arg=-Wl,-z,common-page-size=16384",
          ]
        : [];
    run(
      [
        "cargo",
        "rustc",
        "--release",
        "--locked",
        "-p",
        "marmot-uniffi",
        "--target",
        rustTarget,
        "--lib",
        "--",
        "-C",
        "strip=none",
        ...alignment,
      ],
      tree,
      {
        ...env,
        CARGO_TARGET_DIR: androidTarget,
        ANDROID_NDK_HOME: ndk,
        ANDROID_NDK_ROOT: ndk,
        ODIN_ANDROID_NDK_TOOLCHAIN: toolchain,
        OPENSSL_SRC_PERL: androidPerl,
        [`CARGO_TARGET_${cargoKey}_LINKER`]: clang,
        [`CARGO_TARGET_${cargoKey}_RUSTFLAGS`]: `-C link-arg=--target=${clangTarget}`,
        [`CC_${targetKey}`]: clang,
        [`CFLAGS_${targetKey}`]: `--target=${clangTarget}`,
        [`AR_${targetKey}`]: `${toolchain}/bin/llvm-ar.exe`,
        [`RANLIB_${targetKey}`]: `${toolchain}/bin/llvm-ranlib.exe`,
        CARGO_PROFILE_RELEASE_STRIP: "symbols",
      },
    );
    const jni = join(directory, "jniLibs", name);
    await mkdir(jni, { recursive: true });
    const library = join(jni, "libmarmot_uniffi.so");
    const unstripped = join(
      androidTarget,
      rustTarget,
      "release",
      "libmarmot_uniffi.so",
    );
    const out = bindings ? join(directory, `bindings-${name}`) : kotlin;
    run(
      [
        generator,
        "generate",
        "--library",
        unstripped,
        "--language",
        "kotlin",
        "--config",
        join(crate, "uniffi.toml"),
        "--no-format",
        "--out-dir",
        out,
      ],
      tree,
      env,
    );
    const next = await readFile(
      join(out, "dev/ipf/marmotkit/marmot_uniffi.kt"),
    );
    if (bindings && !bindings.equals(next))
      throw new Error(`MarmotKit bindings differ for ${name}`);
    if (bindings) await rm(out, { recursive: true, force: true });
    bindings = next;
    run([
      join(toolchain, "bin", "llvm-strip.exe"),
      "--strip-unneeded",
      "-o",
      library,
      unstripped,
    ]);
    run([
      "python",
      join(crate, "validate-android-artifact.py"),
      "library",
      "--abi",
      name,
      library,
    ]);
  }
  await cp(join(crate, "kotlin-support"), kotlin, { recursive: true });
}

await mkdir(dirname(dest), { recursive: true });
const stage = await mkdtemp(join(dirname(dest), ".marmot-"));
try {
  if (platform === "android") {
    run(
      ["rustup", "target", "add", ...abis.map(({ rustTarget }) => rustTarget)],
      tree,
      env,
    );
  }
  if (windows && ndk) {
    await buildWindowsAndroid(ndk, stage);
  } else {
    if (platform === "ios") {
      run(["bash", "crates/marmot-uniffi/xcframework.sh"], tree, env);
    } else {
      run(["bash", "crates/marmot-uniffi/kotlin-bindings.sh"], tree, {
        ...env,
        ANDROID_NDK_HOME: ndk,
        ANDROID_ABIS: abis.map(({ name }) => name).join(" "),
      });
    }
    for (const artifact of artifacts)
      await cp(join(output, artifact), join(stage, artifact), {
        recursive: true,
      });
  }
  const required =
    platform === "android"
      ? [
          "kotlin/dev/ipf/marmotkit/marmot_uniffi.kt",
          "kotlin/dev/ipf/marmotkit/MarmotAndroid.kt",
          "kotlin/io/crates/keyring/Keyring.kt",
          ...abis.map(({ name }) => `jniLibs/${name}/libmarmot_uniffi.so`),
        ]
      : [
          "MarmotKit.xcframework/Info.plist",
          "MarmotKit.swift",
          "PrivacyInfo.xcprivacy",
        ];
  for (const file of required) {
    if (!(await Bun.file(join(stage, file)).exists()))
      throw new Error(`Missing MarmotKit artifact ${file}`);
  }
  verifySource(tree);
  if ((await fingerprint()) !== input)
    throw new Error("MarmotKit inputs changed during the build");
  await writeProvenance(stage, input, artifacts);
  await rm(dest, { recursive: true, force: true });
  await rename(stage, dest);
} finally {
  await rm(stage, { recursive: true, force: true });
}
console.info(dest);
