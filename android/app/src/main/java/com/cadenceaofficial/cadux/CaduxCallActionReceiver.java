package com.cadenceaofficial.cadux;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Handles call notification actions (Decline incoming call, Mute/Unmute, End active call)
 * cleanly with single-execution claims and without unnecessary activity launches.
 */
public class CaduxCallActionReceiver extends BroadcastReceiver {

    static final String ACTION_DECLINE_CALL = "com.cadenceaofficial.cadux.ACTION_DECLINE_CALL";
    static final String ACTION_ACCEPT_CALL = "com.cadenceaofficial.cadux.ACTION_ACCEPT_CALL";
    static final String ACTION_TOGGLE_CALL_MUTE = "com.cadenceaofficial.cadux.ACTION_TOGGLE_CALL_MUTE";
    static final String ACTION_END_ACTIVE_CALL = "com.cadenceaofficial.cadux.ACTION_END_ACTIVE_CALL";
    static final String EXTRA_CALL_ID = "callId";
    static final String EXTRA_CONVERSATION_ID = "conversationId";
    static final String EXTRA_GENERATION = "generation";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        String action = intent.getAction();
        String callId = intent.getStringExtra(EXTRA_CALL_ID);
        String conversationId = intent.getStringExtra(EXTRA_CONVERSATION_ID);
        if (callId == null || callId.trim().isEmpty()) {
            return;
        }
        final String cleanCallId = callId.trim();
        final String cleanConvId = conversationId != null ? conversationId.trim() : "";

        if (ACTION_ACCEPT_CALL.equals(action)) {
            long expiresAtMs = intent.getLongExtra(
                CaduxCallsPlugin.EXTRA_CALL_EXPIRES_AT_MS,
                System.currentTimeMillis() + CaduxCallCoordinator.DEFAULT_CALL_RING_TTL_MS
            );
            if (!cleanCallId.matches("^[A-Za-z0-9_-]{8,96}$")
                || CaduxCallCoordinator.isCallExpired(expiresAtMs, System.currentTimeMillis())
                || CaduxCallCoordinator.wasCallHandled(context, cleanCallId)
                || (CaduxCallCoordinator.hasOngoingCall()
                    && !cleanCallId.equals(CaduxCallCoordinator.getOngoingCallId()))) {
                CaduxCallCoordinator.dismissIncomingCallUi(context, cleanCallId);
                return;
            }
            String handoffToken = CaduxCallCoordinator.tryClaimCallActionForHandoff(context, cleanCallId, "accept");
            if (handoffToken == null || handoffToken.isEmpty()) return;
            String callerName = intent.getStringExtra(IncomingCallActivity.EXTRA_CALLER_NAME);
            String callerAvatarEmoji = intent.getStringExtra(IncomingCallActivity.EXTRA_CALLER_AVATAR_EMOJI);
            String callerAvatarUrl = intent.getStringExtra(IncomingCallActivity.EXTRA_CALLER_AVATAR_URL);
            CaduxCallCoordinator.dismissIncomingCallUi(context, cleanCallId);
            CaduxCallCoordinator.launchMainWithCallAction(
                context,
                cleanCallId,
                cleanConvId,
                "accept",
                handoffToken,
                callerName,
                callerAvatarEmoji,
                callerAvatarUrl
            );
            return;
        }

        if (ACTION_DECLINE_CALL.equals(action)) {
            CaduxCallCoordinator.dismissIncomingCallUi(context, cleanCallId);
            if (!CaduxCallCoordinator.tryClaimCallAction(context, cleanCallId, "reject")) {
                return;
            }
            CaduxCallsPlugin.notifyIncomingActionIfLoaded(cleanCallId, "reject", cleanConvId);

            final PendingResult pendingResult = goAsync();
            final Context appContext = context.getApplicationContext();
            new Thread(() -> {
                try {
                    CaduxCallCoordinator.rejectCallSynchronously(appContext, cleanCallId);
                } finally {
                    pendingResult.finish();
                }
            }).start();
            return;
        }

        if (ACTION_TOGGLE_CALL_MUTE.equals(action)) {
            int generation = intent.getIntExtra(EXTRA_GENERATION, -1);
            if (!CaduxCallCoordinator.tryClaimOngoingMuteAction(context, cleanCallId, generation)) {
                return;
            }
            CaduxCallsPlugin.notifyActiveCallActionIfLoaded(cleanCallId, "toggleMute", cleanConvId);
            return;
        }

        if (ACTION_END_ACTIVE_CALL.equals(action)) {
            if (!CaduxCallCoordinator.tryClaimOngoingEndAction(context, cleanCallId)) {
                return;
            }
            CaduxActiveCallService.stopServiceCleanly(context, cleanCallId);
            if (CaduxCallsPlugin.isPluginLoaded()) {
                CaduxCallsPlugin.notifyActiveCallActionIfLoaded(cleanCallId, "end", cleanConvId);
                return;
            }
            final PendingResult pendingResult = goAsync();
            final Context appContext = context.getApplicationContext();
            new Thread(() -> {
                try {
                    CaduxCallCoordinator.endCallSynchronously(appContext, cleanCallId);
                } finally {
                    pendingResult.finish();
                }
            }).start();
        }
    }
}
