package app.boop.marmot

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SocialWindowRegistryTest {
  @Test fun retiredWindowsAndOldGenerationsCannotReenter() {
    val registry = SocialWindowRegistry<String>()
    assertTrue(registry.activate(7uL).isEmpty())
    val first = requireNotNull(registry.put(7uL, "first"))
    assertEquals("first", registry.get(7uL, first))
    assertNull(registry.get(8uL, first))
    assertEquals(listOf("first"), registry.retire(7uL))
    assertNull(registry.get(7uL, first))
    assertNull(registry.put(7uL, "stale"))
    assertTrue(registry.activate(8uL).isEmpty())
    val second = requireNotNull(registry.put(8uL, "second"))
    assertNull(registry.get(8uL, first))
    assertEquals("second", registry.get(8uL, second))
    assertNull(registry.remove(7uL, second))
    assertEquals("second", registry.remove(8uL, second))
    assertNull(registry.get(8uL, second))
  }
}
