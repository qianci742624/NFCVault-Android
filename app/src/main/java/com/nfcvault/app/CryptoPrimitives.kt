package com.nfcvault.app

import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Shared pure-JVM cryptographic primitives (AES-256-GCM & PBKDF2-HMAC-SHA256)
 * consolidated across [VaultStore], [VaultArchive], and [WebDavSyncManager].
 */
internal object CryptoPrimitives {

    private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
    private const val PBKDF2_SHA256_ALGORITHM = "PBKDF2WithHmacSHA256"
    internal const val GCM_TAG_BITS = 128
    internal const val GCM_TAG_BYTES = 16

    fun randomBytes(length: Int): ByteArray = ByteArray(length).also { SecureRandom().nextBytes(it) }

    fun derivePbkdf2Sha256(
        password: CharArray,
        salt: ByteArray,
        iterations: Int,
        keyBits: Int = 256,
    ): ByteArray {
        val spec = PBEKeySpec(password, salt, iterations, keyBits)
        return try {
            SecretKeyFactory.getInstance(PBKDF2_SHA256_ALGORITHM).generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
    }

    fun aesGcmEncrypt(
        plain: ByteArray,
        key: SecretKey,
        explicitIv: ByteArray? = null,
        aad: ByteArray? = null,
        aadBuilder: ((ByteArray) -> ByteArray?)? = null,
    ): Pair<ByteArray, ByteArray> {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        if (explicitIv != null) {
            cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, explicitIv))
        } else {
            cipher.init(Cipher.ENCRYPT_MODE, key)
        }
        val iv = cipher.iv
        require(iv != null && iv.size in 12..32) { "Invalid GCM IV length" }
        val resolvedAad = aadBuilder?.invoke(iv) ?: aad
        if (resolvedAad != null && resolvedAad.isNotEmpty()) {
            cipher.updateAAD(resolvedAad)
        }
        return iv to cipher.doFinal(plain)
    }

    fun aesGcmEncryptWithRawKey(
        plain: ByteArray,
        rawKeyBytes: ByteArray,
        iv: ByteArray,
        aad: ByteArray? = null,
    ): ByteArray {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(rawKeyBytes, "AES"), GCMParameterSpec(GCM_TAG_BITS, iv))
        if (aad != null && aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return cipher.doFinal(plain)
    }

    fun aesGcmDecrypt(
        ciphertext: ByteArray,
        offset: Int,
        length: Int,
        key: SecretKey,
        iv: ByteArray,
        aad: ByteArray? = null,
    ): ByteArray {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        if (aad != null && aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return cipher.doFinal(ciphertext, offset, length)
    }

    fun aesGcmDecryptWithRawKey(
        ciphertext: ByteArray,
        offset: Int,
        length: Int,
        rawKeyBytes: ByteArray,
        iv: ByteArray,
        aad: ByteArray? = null,
    ): ByteArray = aesGcmDecrypt(
        ciphertext = ciphertext,
        offset = offset,
        length = length,
        key = SecretKeySpec(rawKeyBytes, "AES"),
        iv = iv,
        aad = aad,
    )
}
