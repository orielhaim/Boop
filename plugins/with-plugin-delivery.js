const {
  withAppBuildGradle,
  withMainActivity,
  withMainApplication,
  withSettingsGradle,
  withStringsXml,
} = require("expo/config-plugins");
const {
  mergeContents,
} = require("@expo/config-plugins/build/utils/generateCode");
const registry = require("../extensions/registry.json");

function insert(mod, tag, anchor, newSrc) {
  mod.modResults.contents = mergeContents({
    tag,
    src: mod.modResults.contents,
    anchor,
    newSrc,
    offset: 1,
    comment: "//",
  }).contents;
  return mod;
}

const moduleIds = Object.keys(registry);

module.exports = function withPluginDelivery(config) {
  config = withSettingsGradle(config, (mod) => {
    const projects = moduleIds
      .map(
        (id) =>
          `include ':${id}'\nproject(':${id}').projectDir = new File(rootDir, '../extensions/${id}/android')`,
      )
      .join("\n");
    return insert(mod, "boop-plugin-projects", /^include ':app'/, projects);
  });
  config = withAppBuildGradle(config, (mod) => {
    const features = moduleIds.map((id) => `':${id}'`).join(", ");
    return insert(
      mod,
      "boop-dynamic-features",
      /^android \{/,
      `    dynamicFeatures = [${features}]`,
    );
  });
  config = withMainApplication(config, (mod) =>
    insert(
      mod,
      "boop-split-compat-app",
      /^class MainApplication /,
      `  override fun attachBaseContext(base: android.content.Context) {
    super.attachBaseContext(base)
    com.google.android.play.core.splitcompat.SplitCompat.install(this)
  }`,
    ),
  );
  config = withMainActivity(config, (mod) =>
    insert(
      mod,
      "boop-split-compat-activity",
      /^class MainActivity /,
      `  override fun attachBaseContext(base: android.content.Context) {
    super.attachBaseContext(base)
    com.google.android.play.core.splitcompat.SplitCompat.installActivity(this)
  }`,
    ),
  );
  return withStringsXml(config, (mod) => {
    const strings = (mod.modResults.resources.string ??= []);
    for (const [id, feature] of Object.entries(registry)) {
      const name = `boop_feature_${id}`;
      if (!strings.some((entry) => entry.$.name === name)) {
        strings.push({
          $: { name, translatable: "false" },
          _: feature.title,
        });
      }
    }
    return mod;
  });
};
