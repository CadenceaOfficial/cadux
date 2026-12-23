package com.cadenceaofficial.cadux;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class CaduxMediaPolicyTest {

    @Rule
    public TemporaryFolder tempFolder = new TemporaryFolder();

    @Test
    public void sanitizeIdentifierRejectsTraversalAndControlChars() {
        assertEquals("dm_user1_user2", CaduxMediaStore.sanitizeIdentifier("dm_user1_user2"));
        assertEquals("m_abcdef1234", CaduxMediaStore.sanitizeIdentifier(" m_abcdef1234 "));
        assertThrows(IllegalArgumentException.class, () -> CaduxMediaStore.sanitizeIdentifier("../etc"));
        assertThrows(IllegalArgumentException.class, () -> CaduxMediaStore.sanitizeIdentifier("user/1"));
        assertThrows(IllegalArgumentException.class, () -> CaduxMediaStore.sanitizeIdentifier("user\\1"));
        assertThrows(IllegalArgumentException.class, () -> CaduxMediaStore.sanitizeIdentifier(""));
    }

    @Test
    public void sanitizeFileNameRemovesPathsAndBadChars() {
        assertEquals("photo.png", CaduxMediaStore.sanitizeFileName("/tmp/secret/photo.png"));
        assertEquals("my_report_.pdf", CaduxMediaStore.sanitizeFileName("my:report?.pdf"));
        assertEquals("attachment.bin", CaduxMediaStore.sanitizeFileName("..."));
    }

    @Test
    public void infersCategoriesAndFormatsNotificationsRespectingPrivacy() {
        assertEquals("image", CaduxMediaStore.inferMediaCategory("image/png; charset=utf-8"));
        assertEquals("video", CaduxMediaStore.inferMediaCategory("video/mp4"));
        assertEquals("audio", CaduxMediaStore.inferMediaCategory("audio/ogg"));
        assertEquals("document", CaduxMediaStore.inferMediaCategory("application/pdf"));

        assertEquals("Photo: trip.jpg", CaduxMediaStore.formatMediaNotificationBody("trip.jpg", "image", true));
        assertEquals("Video", CaduxMediaStore.formatMediaNotificationBody("", "video", true));
        assertEquals("New attachment", CaduxMediaStore.formatMediaNotificationBody("secret.pdf", "document", false));
    }

    @Test
    public void saveStreamWithIntegrityVerifiesSha256SizeAndMaxLimit() throws Exception {
        byte[] content = "Cadux media test payload".getBytes(StandardCharsets.UTF_8);
        String expectedSha = CaduxMediaStore.bytesToHex(MessageDigest.getInstance("SHA-256").digest(content));

        File root = tempFolder.newFolder("files");
        File target = CaduxMediaStore.resolveTargetFile(root, "user_1", "dm_1_2", "m_123456");

        CaduxMediaStore.SavedFileResult result = CaduxMediaStore.saveStreamWithIntegrity(
            new ByteArrayInputStream(content),
            target,
            CaduxMediaStore.MAX_MEDIA_BYTES,
            content.length,
            expectedSha,
            content.length,
            null
        );

        assertTrue(target.exists());
        assertEquals(content.length, result.sizeBytes);
        assertEquals(expectedSha, result.sha256);
        assertEquals("Cadux media test payload", new String(Files.readAllBytes(target.toPath()), StandardCharsets.UTF_8));

        File badTarget = CaduxMediaStore.resolveTargetFile(root, "user_1", "dm_1_2", "m_badsha");
        assertThrows(
            IOException.class,
            () -> CaduxMediaStore.saveStreamWithIntegrity(
                new ByteArrayInputStream(content),
                badTarget,
                CaduxMediaStore.MAX_MEDIA_BYTES,
                content.length,
                "0000000000000000000000000000000000000000000000000000000000000000",
                content.length,
                null
            )
        );
        assertFalse(badTarget.exists());
    }
}
