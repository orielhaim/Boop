package app.boop.plugins

internal data class FeatureDescriptor(
  val library: String,
  val pendingRemovalKey: String?,
  val factory: () -> FeatureAdapter,
)
