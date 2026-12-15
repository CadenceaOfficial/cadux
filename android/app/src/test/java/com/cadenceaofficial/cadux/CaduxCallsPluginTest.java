package com.cadenceaofficial.cadux;

import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CaduxCallsPluginTest {

    @Test
    public void derivesBoundedCallNotificationIdsDistinctFromMessages() {
        int a = CaduxCallsPlugin.callNotificationIdFor("call-abc-123");
        int b = CaduxCallsPlugin.callNotificationIdFor("");
        int c = CaduxCallsPlugin.callNotificationIdFor("polygenelubricants");
        int msgId = CaduxNotificationsPlugin.notificationIdFor("call-abc-123");

        assertTrue(a >= 210000 && a < 310000);
        assertTrue(b >= 210000 && b < 310000);
        assertTrue(c >= 210000 && c < 310000);
        assertNotEquals(a, msgId);
    }
}
