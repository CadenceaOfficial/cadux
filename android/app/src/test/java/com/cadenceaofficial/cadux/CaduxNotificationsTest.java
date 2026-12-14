package com.cadenceaofficial.cadux;

import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CaduxNotificationsTest {

    @Test
    public void derivesPositiveBoundedNotificationIds() {
        int a = CaduxNotificationsPlugin.notificationIdFor("dm_123456");
        int b = CaduxNotificationsPlugin.notificationIdFor("");
        int c = CaduxNotificationsPlugin.notificationIdFor(null);
        // Hash code "polygenelubricants" == Integer.MIN_VALUE
        int minHashId = CaduxNotificationsPlugin.notificationIdFor("polygenelubricants");

        assertTrue(a >= 10000 && a < 110000);
        assertTrue(b >= 10000 && b < 110000);
        assertTrue(c >= 10000 && c < 110000);
        assertTrue(minHashId >= 10000 && minHashId < 110000);
    }
}
