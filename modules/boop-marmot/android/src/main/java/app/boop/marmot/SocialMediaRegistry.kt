package app.boop.marmot

import java.util.UUID

/** Native media leases are scoped to one authorized Social generation. */
internal class SocialMediaRegistry<T>(
  private val release: (T) -> Unit,
) {
  private var active: ULong? = null
  private var epoch = 0L
  private val handles = mutableMapOf<String, Entry<T>>()

  private data class Entry<T>(val generation: ULong, val media: T)

  @Synchronized fun activate(generation: ULong) {
    releaseAll()
    active = generation
    epoch += 1
  }

  @Synchronized fun epoch(generation: ULong): Long? = epoch.takeIf { active == generation }

  @Synchronized fun isCurrent(generation: ULong, expectedEpoch: Long): Boolean =
    active == generation && epoch == expectedEpoch

  @Synchronized fun register(generation: ULong, expectedEpoch: Long, media: T): String? {
    if (active != generation || epoch != expectedEpoch) return null
    val id = UUID.randomUUID().toString()
    handles[id] = Entry(generation, media)
    return id
  }

  @Synchronized fun remove(generation: ULong, id: String): T? {
    if (active != generation || handles[id]?.generation != generation) return null
    return handles.remove(id)?.media
  }

  @Synchronized fun revoke(generation: ULong) {
    if (active != generation) return
    epoch += 1
    releaseAll()
  }

  @Synchronized fun retire(generation: ULong) {
    if (active != generation) return
    active = null
    epoch += 1
    releaseAll()
  }

  private fun releaseAll() {
    val old = handles.values.map { it.media }
    handles.clear()
    old.forEach { runCatching { release(it) } }
  }
}
