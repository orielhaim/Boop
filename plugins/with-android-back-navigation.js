const { withMainActivity } = require("expo/config-plugins");
const {
  mergeContents,
} = require("@expo/config-plugins/build/utils/generateCode");

module.exports = function withAndroidBackNavigation(config) {
  return withMainActivity(config, (mod) => {
    // Expo SDK 58's template still passes the Fabric flag removed in RN 0.89.
    mod.modResults.contents = mod.modResults.contents
      .replace(
        /^import com\.facebook\.react\.defaults\.DefaultNewArchitectureEntryPoint\.fabricEnabled\r?\n/m,
        "",
      )
      .replace(/^ +\* .*?\[fabricEnabled\]\r?\n/m, "")
      .replace(
        /(DefaultReactActivityDelegate\(\s*this,\s*mainComponentName),\s*fabricEnabled(?=\s*\))/,
        "$1",
      );
    // Expo's template overrides back navigation for Android 11 and earlier.
    mod.modResults.contents = mod.modResults.contents.replace(
      /\r?\n  \/\*\*\r?\n +\* Align the back button behavior with Android S\b[\s\S]*?\r?\n  override fun invokeDefaultOnBackPressed\(\) \{[\s\S]*?\r?\n  \}\r?\n/,
      "\n",
    );
    mod.modResults.contents = mergeContents({
      tag: "boop-predictive-back",
      src: mod.modResults.contents,
      anchor: /^class MainActivity\b/,
      offset: 1,
      comment: "//",
      newSrc: `  // ReactActivity installs its own dispatcher callback on Android 16+.
  // Boop also opts into predictive back on Android 14 and 15.
  private val predictiveBackCallback = object : androidx.activity.OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      isEnabled = false
      try {
        onBackPressed()
      } finally {
        isEnabled = true
      }
    }
  }

  override fun onPostCreate(savedInstanceState: android.os.Bundle?) {
    super.onPostCreate(savedInstanceState)
    if (android.os.Build.VERSION.SDK_INT < 36) {
      onBackPressedDispatcher.addCallback(this, predictiveBackCallback)
    }
  }

  override fun invokeDefaultOnBackPressed() {
    predictiveBackCallback.isEnabled = false
    try {
      super.invokeDefaultOnBackPressed()
    } finally {
      predictiveBackCallback.isEnabled = true
    }
  }
`,
    }).contents;
    return mod;
  });
};
