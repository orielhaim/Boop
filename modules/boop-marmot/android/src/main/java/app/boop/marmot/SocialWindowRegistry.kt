package app.boop.marmot

import java.util.UUID

/** Session-scoped native handles. A retired generation cannot claim a reopened window. */
internal class SocialWindowRegistry<T> {
  private var active: ULong? = null
  private val windows = mutableMapOf<String, Pair<ULong, T>>()

  @Synchronized fun activate(generation: ULong): List<T> {
    val old = windows.values.map { it.second }
    windows.clear()
    active = generation
    return old
  }

  @Synchronized fun put(generation: ULong, window: T): String? {
    if (active != generation) return null
    val id = UUID.randomUUID().toString()
    windows[id] = generation to window
    return id
  }

  @Synchronized fun get(generation: ULong, id: String): T? =
    windows[id]?.takeIf { it.first == generation && active == generation }?.second

  @Synchronized fun remove(generation: ULong, id: String): T? =
    get(generation, id)?.also { windows.remove(id) }

  @Synchronized fun retire(generation: ULong): List<T> {
    if (active != generation) return emptyList()
    active = null
    return windows.values.map { it.second }.also { windows.clear() }
  }
}
