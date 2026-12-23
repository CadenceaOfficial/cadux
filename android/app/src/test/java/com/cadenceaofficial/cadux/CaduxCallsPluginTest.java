package com.cadenceaofficial.cadux;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.NotificationManager;
import android.content.pm.ServiceInfo;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.RingtoneManager;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class CaduxCallsPluginTest {

    @Test
    public void fullScreenIntentPromptIsOnePerInstallOrAppVersionAndNeverDuringCalls() {
        assertTrue(FullScreenIntentPromptPolicy.shouldShow(true, false, false, 13, 0));
        assertFalse(FullScreenIntentPromptPolicy.shouldShow(true, false, false, 13, 13));
        assertTrue(FullScreenIntentPromptPolicy.shouldShow(true, false, false, 14, 13));
        assertFalse(FullScreenIntentPromptPolicy.shouldShow(true, true, false, 13, 0));
        assertFalse(FullScreenIntentPromptPolicy.shouldShow(false, false, false, 13, 0));
        assertFalse(FullScreenIntentPromptPolicy.shouldShow(true, false, true, 13, 0));
    }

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

    @Test
    public void ringtoneRespectsSilentModeAndDoNotDisturbPolicies() {
        // Normal ringer + unrestricted interruption allows ringtone audio & vibration.
        assertTrue(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_ALL,
            false
        ));
        assertTrue(CaduxRingtonePlayer.shouldVibrateForIncomingCall(
            AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_ALL,
            false
        ));

        // Silent & Vibrate modes never play ringtone audio; Silent also suppresses vibration.
        assertFalse(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_SILENT,
            NotificationManager.INTERRUPTION_FILTER_ALL,
            true
        ));
        assertFalse(CaduxRingtonePlayer.shouldVibrateForIncomingCall(
            AudioManager.RINGER_MODE_SILENT,
            NotificationManager.INTERRUPTION_FILTER_ALL,
            true
        ));
        assertFalse(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_VIBRATE,
            NotificationManager.INTERRUPTION_FILTER_ALL,
            true
        ));
        assertTrue(CaduxRingtonePlayer.shouldVibrateForIncomingCall(
            AudioManager.RINGER_MODE_VIBRATE,
            NotificationManager.INTERRUPTION_FILTER_ALL,
            true
        ));

        // DND Total Silence / Alarms suppress incoming call ringtone; Priority honors calls category.
        assertFalse(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_NONE,
            true
        ));
        assertFalse(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_ALARMS,
            true
        ));
        assertFalse(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_PRIORITY,
            false
        ));
        assertTrue(CaduxRingtonePlayer.shouldPlayRingtoneAudio(
            AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_PRIORITY,
            true
        ));
    }

    @Test
    public void validatesCallExpiryAndCallerAvatarUrlSanitization() {
        assertFalse(CaduxCallCoordinator.isCallExpired(10_000L, 9_999L));
        assertTrue(CaduxCallCoordinator.isCallExpired(10_000L, 10_000L));
        assertFalse(CaduxCallCoordinator.isCallExpired(0L, 999_999L));

        assertEquals(
            "https://lh3.googleusercontent.com/a/avatar-123=s96-c",
            CaduxCallCoordinator.sanitizeCallerAvatarUrl("https://lh3.googleusercontent.com/a/avatar-123=s96-c")
        );
        assertEquals("", CaduxCallCoordinator.sanitizeCallerAvatarUrl("http://lh3.googleusercontent.com/insecure"));
        assertEquals("", CaduxCallCoordinator.sanitizeCallerAvatarUrl("https://evil.example/avatar.png"));
        assertEquals("", CaduxCallCoordinator.sanitizeCallerAvatarUrl("javascript:alert(1)"));
    }

    @Test
    public void claimsIncomingCallOnceAndCompletesAcceptAndMessageHandoffs() {
        // First claim from IncomingCallActivity Accept yields a single-use handoff token.
        CaduxCallCoordinator.ClaimMutationResult acceptClaim = CaduxCallCoordinator.applyClaimToStateString(
            "",
            "call-accept-01",
            "accept",
            "tok-accept-secret",
            10_000L
        );
        assertTrue(acceptClaim.claimed);
        assertEquals("tok-accept-secret", acceptClaim.handoffToken);

        // Duplicate claim attempt for same callId (e.g., double-tap or Decline tap race) fails.
        CaduxCallCoordinator.ClaimMutationResult duplicateClaim = CaduxCallCoordinator.applyClaimToStateString(
            acceptClaim.nextJson,
            "call-accept-01",
            "reject",
            "tok-other",
            10_100L
        );
        assertFalse(duplicateClaim.claimed);

        // MainActivity consumes valid IncomingCallActivity handoff exactly once.
        CaduxCallCoordinator.HandoffConsumeResult consumedAccept = CaduxCallCoordinator.consumeIncomingUiHandoffInState(
            acceptClaim.nextJson,
            "call-accept-01",
            "accept",
            "tok-accept-secret"
        );
        assertTrue(consumedAccept.accepted);

        CaduxCallCoordinator.MainCallDispatchDecision dispatchAccept = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-accept-01",
            "accept",
            true,
            consumedAccept.accepted,
            false,
            false
        );
        assertTrue(dispatchAccept.shouldDispatch);
        assertEquals("accept", dispatchAccept.action);
        assertTrue(dispatchAccept.shouldDismissIncomingUi);
        assertFalse(dispatchAccept.shouldRejectInBackground);

        // Replaying the same Intent after consumption is blocked.
        CaduxCallCoordinator.HandoffConsumeResult replayedAccept = CaduxCallCoordinator.consumeIncomingUiHandoffInState(
            consumedAccept.nextJson,
            "call-accept-01",
            "accept",
            "tok-accept-secret"
        );
        assertFalse(replayedAccept.accepted);

        // Message action from IncomingCallActivity follows the same verified single-use handoff
        // without duplicate background rejection in MainActivity.
        CaduxCallCoordinator.ClaimMutationResult msgClaim = CaduxCallCoordinator.applyClaimToStateString(
            consumedAccept.nextJson,
            "call-msg-01",
            "message",
            "tok-msg-secret",
            11_000L
        );
        assertTrue(msgClaim.claimed);
        CaduxCallCoordinator.HandoffConsumeResult wrongAction = CaduxCallCoordinator.consumeIncomingUiHandoffInState(
            msgClaim.nextJson,
            "call-msg-01",
            "accept",
            "tok-msg-secret"
        );
        assertFalse(wrongAction.accepted);
        CaduxCallCoordinator.HandoffConsumeResult consumedMessage = CaduxCallCoordinator.consumeIncomingUiHandoffInState(
            msgClaim.nextJson,
            "call-msg-01",
            "message",
            "tok-msg-secret"
        );
        assertTrue(consumedMessage.accepted);
        CaduxCallCoordinator.MainCallDispatchDecision dispatchMessage = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-msg-01",
            "message",
            true,
            consumedMessage.accepted,
            false,
            false
        );
        assertTrue(dispatchMessage.shouldDispatch);
        assertEquals("message", dispatchMessage.action);
        assertTrue(dispatchMessage.shouldDismissIncomingUi);
        assertFalse(dispatchMessage.shouldRejectInBackground);
    }

    @Test
    public void blocksExternalOrForgedCallActionIntentsWhilePermittingNotificationActions() {
        // External forged intent claiming fromIncomingUi=true without handoff token must be blocked.
        CaduxCallCoordinator.MainCallDispatchDecision forgedIncoming = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-ext-01",
            "accept",
            true,
            false,
            false,
            false
        );
        assertFalse(forgedIncoming.shouldDispatch);

        // External browsable deep link attempting action=accept without internal secret must be blocked.
        CaduxCallCoordinator.MainCallDispatchDecision externalAccept = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-ext-02",
            "accept",
            false,
            false,
            false,
            true
        );
        assertFalse(externalAccept.shouldDispatch);

        // Internal heads-up notification PendingIntent with valid secret & fresh claim succeeds.
        CaduxCallCoordinator.MainCallDispatchDecision notifMessage = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-notif-01",
            "message",
            false,
            false,
            true,
            true
        );
        assertTrue(notifMessage.shouldDispatch);
        assertEquals("message", notifMessage.action);
        assertTrue(notifMessage.shouldDismissIncomingUi);
        assertTrue(notifMessage.shouldRejectInBackground);
    }

    @Test
    public void classifiesAudioDeviceTypesAcrossEarpieceSpeakerBluetoothAndWired() {
        assertEquals("earpiece", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE));
        assertEquals("speaker", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER));
        assertEquals("bluetooth", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_SCO));
        assertEquals("bluetooth", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_BLE_HEADSET));
        assertEquals("bluetooth", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_BLE_SPEAKER));
        assertEquals("bluetooth", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_HEARING_AID));
        assertEquals("wired", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADSET));
        assertEquals("wired", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADPHONES));
        assertEquals("wired", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_USB_HEADSET));
        assertEquals("wired", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_USB_DEVICE));
        assertEquals("", CaduxCallsPlugin.routeKindForDeviceType(AudioDeviceInfo.TYPE_TELEPHONY));
    }

    @Test
    public void picksPreferredRouteAndHandlesHeadsetHotplugFallbacksHonestly() {
        // Auto selection prioritizes external Bluetooth > wired > speaker(video)/earpiece(voice).
        assertEquals("earpiece", CaduxCallsPlugin.pickPreferredAudioRoute(
            Arrays.asList("speaker", "earpiece"),
            "auto",
            "audio"
        ));
        assertEquals("speaker", CaduxCallsPlugin.pickPreferredAudioRoute(
            Arrays.asList("speaker", "earpiece"),
            "auto",
            "video"
        ));
        assertEquals("bluetooth", CaduxCallsPlugin.pickPreferredAudioRoute(
            Arrays.asList("bluetooth", "wired", "speaker", "earpiece"),
            null,
            "audio"
        ));
        assertEquals("wired", CaduxCallsPlugin.pickPreferredAudioRoute(
            Arrays.asList("wired", "speaker", "earpiece"),
            null,
            "video"
        ));

        // Explicit unavailable route must fall back honestly instead of returning the missing route.
        assertEquals("earpiece", CaduxCallsPlugin.pickPreferredAudioRoute(
            Arrays.asList("earpiece", "speaker"),
            "bluetooth",
            "audio"
        ));

        // Hotplug: non-explicit mode promotes newly attached headset; explicit speaker stays on speaker.
        assertEquals("wired", CaduxCallsPlugin.resolveFallbackOnDeviceChange(
            Arrays.asList("wired", "earpiece", "speaker"),
            "earpiece",
            false,
            "audio"
        ));
        assertEquals("speaker", CaduxCallsPlugin.resolveFallbackOnDeviceChange(
            Arrays.asList("wired", "earpiece", "speaker"),
            "speaker",
            true,
            "audio"
        ));

        // Disconnecting active Bluetooth falls back cleanly to remaining wired/earpiece routes.
        assertEquals("wired", CaduxCallsPlugin.resolveFallbackOnDeviceChange(
            Arrays.asList("wired", "earpiece", "speaker"),
            "bluetooth",
            true,
            "audio"
        ));
        assertEquals("earpiece", CaduxCallsPlugin.resolveFallbackOnDeviceChange(
            Arrays.asList("earpiece", "speaker"),
            "wired",
            true,
            "audio"
        ));
        assertEquals("speaker", CaduxCallsPlugin.resolveFallbackOnDeviceChange(
            Collections.emptyList(),
            "bluetooth",
            true,
            "video"
        ));
    }

    @Test
    public void resolvesEligibleForegroundServiceTypesStrictlyByPermissionAndCameraState() {
        // Missing RECORD_AUDIO must never attempt starting an FGS.
        assertEquals(0, CaduxActiveCallService.resolveForegroundServiceTypes("audio", false, false, false, true));
        assertEquals(0, CaduxActiveCallService.resolveForegroundServiceTypes("video", false, true, true, true));

        // Voice calls only request MICROPHONE (never CAMERA or PHONE_CALL).
        int voiceTypes = CaduxActiveCallService.resolveForegroundServiceTypes("audio", true, true, true, true);
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, voiceTypes);
        assertEquals(0, voiceTypes & ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA);

        // Foreground video call with granted camera permission includes MICROPHONE | CAMERA.
        int videoTypes = CaduxActiveCallService.resolveForegroundServiceTypes("video", true, true, true, true);
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE | ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA,
            videoTypes
        );

        // When camera is off, permission denied, or app is backgrounded without PiP, drop CAMERA gracefully.
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            CaduxActiveCallService.resolveForegroundServiceTypes("video", true, true, false, true)
        );
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            CaduxActiveCallService.resolveForegroundServiceTypes("video", true, false, true, true)
        );
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            CaduxActiveCallService.resolveForegroundServiceTypes("video", true, true, true, false)
        );
    }

    @Test
    public void formatsOngoingCallNotificationBodyAndEnforcesSingleExecutionActions() {
        assertEquals(
            "Voice call · Connected",
            CaduxActiveCallService.formatOngoingNotificationBody("audio", true, false, "Connected")
        );
        assertEquals(
            "Video call · Connected · Muted",
            CaduxActiveCallService.formatOngoingNotificationBody("video", true, true, "Connected")
        );

        // Per-generation mute claim blocks duplicate deliveries for generation 1, then permits generation 2.
        CaduxCallCoordinator.ClaimMutationResult muteGen1First = CaduxCallCoordinator.applyOngoingMuteClaimToStateString(
            "",
            "call-mute-01",
            1,
            10_000L
        );
        assertTrue(muteGen1First.claimed);

        CaduxCallCoordinator.ClaimMutationResult muteGen1Dup = CaduxCallCoordinator.applyOngoingMuteClaimToStateString(
            muteGen1First.nextJson,
            "call-mute-01",
            1,
            10_100L
        );
        assertFalse(muteGen1Dup.claimed);

        CaduxCallCoordinator.ClaimMutationResult muteGen2 = CaduxCallCoordinator.applyOngoingMuteClaimToStateString(
            muteGen1First.nextJson,
            "call-mute-01",
            2,
            11_000L
        );
        assertTrue(muteGen2.claimed);

        // Return-to-call focus intent requires valid internal secret and does not reject/claim incoming actions.
        CaduxCallCoordinator.MainCallDispatchDecision externalFocus = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-focus-01",
            "focus",
            false,
            false,
            false,
            false
        );
        assertFalse(externalFocus.shouldDispatch);

        CaduxCallCoordinator.MainCallDispatchDecision internalFocus = CaduxCallCoordinator.resolveMainCallDispatch(
            "call-focus-01",
            "focus",
            false,
            false,
            true,
            false
        );
        assertTrue(internalFocus.shouldDispatch);
        assertEquals("focus", internalFocus.action);
        assertFalse(internalFocus.shouldRejectInBackground);
    }

    @Test
    public void preventsSimultaneousSecondCallOrDuplicateIntentsFromResettingIncomingUiActionState() {
        // Fresh call accepted when no call displayed and no ongoing call.
        assertTrue(IncomingCallActivity.shouldAcceptIncomingUiIntent("", false, "call-a", false, ""));

        // Repeated intent for the same call must not reset or stomp current UI state.
        assertFalse(IncomingCallActivity.shouldAcceptIncomingUiIntent("call-a", true, "call-a", false, ""));
        assertFalse(IncomingCallActivity.shouldAcceptIncomingUiIntent("call-a", false, "call-a", false, ""));

        // Simultaneous second incoming call must not reset or overwrite currently shown call-a.
        assertFalse(IncomingCallActivity.shouldAcceptIncomingUiIntent("call-a", false, "call-b", false, ""));

        // Second incoming call must not interrupt an already ongoing call.
        assertFalse(IncomingCallActivity.shouldAcceptIncomingUiIntent("", false, "call-b", true, "call-active-01"));
    }

    @Test
    public void verifiesCallDocumentFieldsOwnershipAndStatusForFcmPush() {
        CaduxCallCoordinator.CallVerificationResult ok =
            CaduxCallCoordinator.verifyCallDocumentFields("uid-callee", "ringing", "uid-callee", "uid-callee");
        assertEquals(CaduxCallCoordinator.CallVerificationOutcome.RINGING, ok.outcome);
        assertFalse(ok.shouldSuppressNotification());
        assertFalse(ok.shouldDismissUi());

        // Cross-account push must be suppressed even if Firestore doc says ringing.
        CaduxCallCoordinator.CallVerificationResult wrongAccount =
            CaduxCallCoordinator.verifyCallDocumentFields("uid-callee", "ringing", "uid-other", "uid-callee");
        assertEquals(CaduxCallCoordinator.CallVerificationOutcome.WRONG_ACCOUNT, wrongAccount.outcome);
        assertTrue(wrongAccount.shouldSuppressNotification());
        assertFalse(wrongAccount.shouldDismissUi());

        // Cancelled / already answered calls must suppress ringing AND dismiss UI.
        CaduxCallCoordinator.CallVerificationResult cancelled =
            CaduxCallCoordinator.verifyCallDocumentFields("uid-callee", "cancelled", "uid-callee", "uid-callee");
        assertEquals(CaduxCallCoordinator.CallVerificationOutcome.TERMINAL, cancelled.outcome);
        assertTrue(cancelled.shouldSuppressNotification());
        assertTrue(cancelled.shouldDismissUi());
    }

    @Test
    public void buildsAtomicFcmRotationPlanAndDeduplicatesIncomingNotification() throws Exception {
        CaduxCallCoordinator.TokenSyncPlan single = CaduxCallCoordinator.buildFcmTokenSyncPlan(
            "cadux-22a5d",
            "uid-123",
            "fcm-token-current-0001",
            ""
        );
        assertTrue(single.upsertDocPath.contains("users/uid-123/notificationTokens/"));
        assertNull(single.deleteDocPath);

        CaduxCallCoordinator.TokenSyncPlan rotation = CaduxCallCoordinator.buildFcmTokenSyncPlan(
            "cadux-22a5d",
            "uid-123",
            "fcm-token-new-0002",
            "fcm-token-old-0001"
        );
        assertTrue(rotation.upsertDocPath.contains("users/uid-123/notificationTokens/"));
        assertTrue(rotation.deleteDocPath != null && rotation.deleteDocPath.contains("users/uid-123/notificationTokens/"));
        assertNotEquals(rotation.upsertDocPath, rotation.deleteDocPath);

        CaduxCallsPlugin.clearPostedIncomingCall("");
        assertTrue(CaduxCallsPlugin.tryReserveIncomingNotification("call-fcm-dedup-1"));
        assertFalse(CaduxCallsPlugin.tryReserveIncomingNotification("call-fcm-dedup-1"));
        CaduxCallsPlugin.clearPostedIncomingCall("call-fcm-dedup-1");
        assertTrue(CaduxCallsPlugin.tryReserveIncomingNotification("call-fcm-dedup-1"));
        CaduxCallsPlugin.clearPostedIncomingCall("call-fcm-dedup-1");
    }

    @Test
    public void keepsRingingAcrossTransientFocusDipsAndChecksRingVolumeAndChannelImportance() {
        // Transient focus dips or ducking must NOT permanently kill active call ringtone/vibration.
        assertFalse(CaduxRingtonePlayer.shouldStopForAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT));
        assertFalse(CaduxRingtonePlayer.shouldStopForAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK));
        assertTrue(CaduxRingtonePlayer.shouldStopForAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS));

        // Ringtone URI candidate types preserve ringtone -> notification -> alarm priority order.
        List<Integer> types = CaduxRingtonePlayer.candidateRingtoneTypes();
        assertEquals(
            Arrays.asList(RingtoneManager.TYPE_RINGTONE, RingtoneManager.TYPE_NOTIFICATION, RingtoneManager.TYPE_ALARM),
            types
        );

        // Stream volume and call notification channel importance diagnostics.
        assertTrue(CaduxRingtonePlayer.hasAudibleRingStream(AudioManager.RINGER_MODE_NORMAL, 5, 7));
        assertFalse(CaduxRingtonePlayer.hasAudibleRingStream(AudioManager.RINGER_MODE_NORMAL, 0, 7));
        assertFalse(CaduxRingtonePlayer.hasAudibleRingStream(AudioManager.RINGER_MODE_VIBRATE, 5, 7));
        assertTrue(CaduxCallsPlugin.isCallChannelImportanceAlertable(NotificationManager.IMPORTANCE_HIGH));
        assertFalse(CaduxCallsPlugin.isCallChannelImportanceAlertable(NotificationManager.IMPORTANCE_DEFAULT));
        assertFalse(CaduxCallsPlugin.isCallChannelImportanceAlertable(NotificationManager.IMPORTANCE_LOW));
    }

    @Test
    public void extractsDynamicPalettesForBlackWhiteGrayscaleAndChromaticAvatars() {
        int[] black = makeArgbPixels(0xFF07080A, 16);
        CaduxCallPaletteExtractor.Palette blackPalette = CaduxCallPaletteExtractor.extractFromArgbPixels(black, 4, 4, "black");
        assertFalse(blackPalette.isLight);
        assertEquals(0xFFFFFFFF, blackPalette.textPrimary);

        int[] white = makeArgbPixels(0xFFFAFAFC, 16);
        CaduxCallPaletteExtractor.Palette whitePalette = CaduxCallPaletteExtractor.extractFromArgbPixels(white, 4, 4, "white");
        assertTrue(whitePalette.isLight);
        assertEquals(0xFF14171C, whitePalette.textPrimary);

        int[] gray = makeArgbPixels(0xFF848484, 16);
        CaduxCallPaletteExtractor.Palette grayPalette = CaduxCallPaletteExtractor.extractFromArgbPixels(gray, 4, 4, "gray");
        assertFalse(grayPalette.isLight);
        assertEquals(0xFFFFFFFF, grayPalette.textPrimary);

        int[] pink = makeArgbPixels(0xFFEC78A4, 16);
        CaduxCallPaletteExtractor.Palette pinkPalette = CaduxCallPaletteExtractor.extractFromArgbPixels(pink, 4, 4, "pink");
        double[] pinkHsl = CaduxCallPaletteExtractor.rgbToHsl(
            (pinkPalette.accentRgb >> 16) & 0xFF,
            (pinkPalette.accentRgb >> 8) & 0xFF,
            pinkPalette.accentRgb & 0xFF
        );
        assertFalse(pinkPalette.isLight);
        assertTrue(pinkHsl[0] >= 310.0);

        int[] blue = makeArgbPixels(0xFF2878E0, 16);
        CaduxCallPaletteExtractor.Palette bluePalette = CaduxCallPaletteExtractor.extractFromArgbPixels(blue, 4, 4, "blue");
        double[] blueHsl = CaduxCallPaletteExtractor.rgbToHsl(
            (bluePalette.accentRgb >> 16) & 0xFF,
            (bluePalette.accentRgb >> 8) & 0xFF,
            bluePalette.accentRgb & 0xFF
        );
        assertFalse(bluePalette.isLight);
        assertTrue(blueHsl[0] >= 195.0 && blueHsl[0] <= 240.0);

        CaduxCallPaletteExtractor.Palette emptyFallback = CaduxCallPaletteExtractor.extractFromArgbPixels(new int[0], 0, 0, "deleted");
        assertFalse(emptyFallback.isLight);
        assertEquals(0xFFFFFFFF, emptyFallback.textPrimary);
    }

    private static int[] makeArgbPixels(int argb, int count) {
        int[] out = new int[count];
        Arrays.fill(out, argb);
        return out;
    }
}
