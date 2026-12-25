const { AndroidConfig } = require("expo/config-plugins");

// Expo Audio, Expo Video and managed data sources must compile against the
// same Media3 interfaces that are packaged in the app.
module.exports =
  AndroidConfig.BuildProperties.createBuildGradlePropsConfigPlugin(
    [
      {
        propName: "boop.media3Version",
        propValueGetter: ({ version }) => version,
      },
    ],
    "withAndroidMedia",
  );
