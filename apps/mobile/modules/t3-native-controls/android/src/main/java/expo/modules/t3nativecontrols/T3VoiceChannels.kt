package expo.modules.t3nativecontrols

import com.google.crypto.tink.subtle.Ed25519Verify
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * A fresh, authenticated key for each live call or recording. Only the Mac's
 * public identity is shipped in the app. See apps/server/scripts/mac-voice/channel.mjs.
 * Android 13+ supplies XDH. Use Tink for the raw Ed25519 verification key
 * so a missing platform Ed25519 provider never disables or weakens the check.
 */
internal class T3VoiceChannels(pin: String) {
  private class Channel(val key: ByteArray, var sent: Long = 0, var received: Long = 0)

  private val identity = runCatching {
    Ed25519Verify(decode(pin, 32))
  }.getOrNull()
  private val channels = mutableMapOf<String, Channel>()
  private val random = SecureRandom()

  val available: Boolean get() = identity != null

  @Synchronized
  fun begin(challenge: String, key: String, proof: String): String? {
    val signer = identity ?: return null
    if (!CHALLENGE.matches(challenge) || channels.size >= 4 || channels.containsKey(challenge)) return null
    return runCatching {
      val peer = decode(key, 32)
      val signature = decode(proof, 64)
      signer.verify(signature, "T3Voice/1/$challenge/".toByteArray() + peer)
      val remote = KeyFactory.getInstance("XDH").generatePublic(X509EncodedKeySpec(X25519 + peer))
      val local = KeyPairGenerator.getInstance("XDH").generateKeyPair()
      val encoded = local.public.encoded
      require(encoded.size == X25519.size + 32 && encoded.copyOf(X25519.size).contentEquals(X25519))
      val response = Base64.getEncoder().encodeToString(encoded.copyOfRange(X25519.size, encoded.size))
      val shared = KeyAgreement.getInstance("XDH").run {
        init(local.private)
        doPhase(remote, true)
        generateSecret()
      }
      try {
        require(shared.size == 32 && shared.any { it != 0.toByte() })
        // HKDF-SHA256 with a 32-byte output needs exactly one expansion block.
        val extracted = hmac(challenge.toByteArray(), shared)
        try {
          channels[challenge] = Channel(hmac(extracted, "T3 Code Voice v1".toByteArray() + 1.toByte()))
        } finally {
          extracted.fill(0)
        }
      } finally {
        shared.fill(0)
      }
      response
    }.getOrNull()
  }

  @Synchronized
  fun seal(challenge: String, clear: ByteArray): String? {
    val session = channels[challenge] ?: return null
    if (clear.size !in 1..48_000) return null
    return runCatching {
      val iv = ByteArray(12).also(random::nextBytes)
      val data = Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.ENCRYPT_MODE, SecretKeySpec(session.key, "AES"), GCMParameterSpec(128, iv))
        updateAAD("phone/${session.sent}".toByteArray())
        doFinal(clear)
      }
      val packet = Base64.getEncoder().encodeToString(iv + data)
      session.sent++
      packet
    }.getOrNull()
  }

  @Synchronized
  fun open(challenge: String, packet: String): String? {
    val session = channels[challenge] ?: return null
    if (packet.length !in 40..131_072) return null
    return runCatching {
      val data = Base64.getDecoder().decode(packet)
      require(data.size in 29..96_028)
      val clear = Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.DECRYPT_MODE, SecretKeySpec(session.key, "AES"), GCMParameterSpec(128, data, 0, 12))
        updateAAD("mac/${session.received}".toByteArray())
        doFinal(data, 12, data.size - 12)
      }
      try {
        val text = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(clear)).toString()
        session.received++
        text
      } finally {
        clear.fill(0)
      }
    }.getOrNull()
  }

  @Synchronized
  fun end(challenge: String) {
    channels.remove(challenge)?.key?.fill(0)
  }

  @Synchronized
  fun close() {
    channels.values.forEach { it.key.fill(0) }
    channels.clear()
  }

  private companion object {
    val CHALLENGE = Regex("[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

    // RFC 8410 SubjectPublicKeyInfo prefix for a 32-byte X25519 public key.
    val X25519 = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0)

    fun decode(encoded: String, size: Int): ByteArray {
      require(encoded.length == ((size + 2) / 3) * 4)
      return Base64.getDecoder().decode(encoded).also { require(it.size == size) }
    }

    fun hmac(key: ByteArray, data: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
      init(SecretKeySpec(key, "HmacSHA256"))
      doFinal(data)
    }
  }
}
