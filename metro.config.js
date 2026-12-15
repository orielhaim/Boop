const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withUnistylesConfig } = require("react-native-unistyles/metro");

const config = getDefaultConfig(__dirname);
config.resolver.sourceExts.push("sql");
if (process.platform === "win32") {
  config.cacheStores = config.cacheStores.map(
    require("./scripts/metro-cache.cjs"),
  );
}

// Keep generated native projects, local exports and the website out of Metro.
const unusedTrees = [
  ".expo/marmot-relay-fixture",
  ".expo/marmotkit",
  "android",
  "dist",
  "extensions/torrents/rust/target",
  "ios",
  "modules/boop-marmot/sdk",
  "packages/boop-social/target",
  "target",
  "web-build",
  "website",
];

config.resolver.blockList = [
  ...config.resolver.blockList,
  /(?:^|[\\/])(?:modules|node_modules|packages)[\\/](?:@[^\\/]+[\\/])?[^\\/]+[\\/]android[\\/](?:build|\.cxx|\.gradle|\.kotlin)(?:[\\/]|$)/,
  /(?:^|[\\/])node_modules[\\/]\.old_modules-[^\\/]+(?:[\\/]|$)/,
  ...unusedTrees.map((directory) => {
    const absolutePath = path
      .resolve(__dirname, directory)
      .split(path.sep)
      .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\\\/]");
    return new RegExp(`^${absolutePath}(?:[\\\\/]|$)`);
  }),
];

module.exports = withUnistylesConfig(config);
