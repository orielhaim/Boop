const { withStringsXml } = require("expo/config-plugins");

module.exports = function withShareIntoScheme(config) {
  return withStringsXml(config, (mod) => {
    const strings = (mod.modResults.resources.string ??= []);
    const item = strings.find((entry) => entry.$.name === "share_into_scheme");
    if (item) {
      item._ = "boop";
      item.$.translatable = "false";
    } else {
      strings.push({
        $: { name: "share_into_scheme", translatable: "false" },
        _: "boop",
      });
    }
    return mod;
  });
};
