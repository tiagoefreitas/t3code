package expo.modules.t3nativecontrols

import java.security.KeyPairGenerator
import java.security.Signature
import java.util.Base64
import java.util.UUID
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class T3VoiceChannelsTest {
  private val encoder = Base64.getEncoder()
  private val signer = KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
  private val peer = KeyPairGenerator.getInstance("X25519").generateKeyPair()
  private val raw = peer.public.encoded.takeLast(32).toByteArray()
  private val pin = encoder.encodeToString(signer.public.encoded.takeLast(32).toByteArray())
  private val key = encoder.encodeToString(raw)

  private fun proof(challenge: String): String = Signature.getInstance("Ed25519").run {
    initSign(signer.private)
    update("T3Voice/1/$challenge/".toByteArray() + raw)
    encoder.encodeToString(sign())
  }

  @Test
  fun acceptsOnlyThePinnedMacAndAnUnusedChallenge() {
    val channels = T3VoiceChannels(pin)
    val id = UUID.randomUUID().toString()
    val signature = proof(id)
    assertTrue(channels.available)
    assertFalse(T3VoiceChannels("").available)
    assertNull(T3VoiceChannels(key).begin(id, key, signature))
    assertNull(channels.begin(UUID.randomUUID().toString(), key, signature))
    assertNull(channels.begin(id, pin, signature))
    assertNull(channels.begin(id, key, "malformed"))
    assertNotNull(channels.begin(id, key, signature))
    assertNull(channels.begin(id, key, signature))
    assertNotNull(channels.seal(id, "olá".toByteArray()))
    assertNull(channels.seal(id, ByteArray(48_001)))
    assertNull(channels.open(id, "malformed"))
    channels.end(id)
    assertNull(channels.seal(id, byteArrayOf(1)))
  }

  @Test
  fun limitsLiveKeysAndReleasesThemOnShutdown() {
    val channels = T3VoiceChannels(pin)
    val ids = List(5) { UUID.randomUUID().toString() }
    ids.take(4).forEach { assertNotNull(channels.begin(it, key, proof(it))) }
    assertNull(channels.begin(ids.last(), key, proof(ids.last())))
    channels.close()
    ids.forEach { assertNull(channels.seal(it, byteArrayOf(1))) }
    assertNotNull(channels.begin(ids.last(), key, proof(ids.last())))
    channels.close()
  }
}
