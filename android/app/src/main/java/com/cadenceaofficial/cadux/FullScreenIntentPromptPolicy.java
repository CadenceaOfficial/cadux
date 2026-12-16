package com.cadenceaofficial.cadux;

/** Pure policy for when the native first-run full-screen call access prompt is shown. */
final class FullScreenIntentPromptPolicy {

    private FullScreenIntentPromptPolicy() {
    }

    static boolean shouldShow(
        boolean permissionSupported,
        boolean permissionGranted,
        boolean activeCall,
        int appVersionCode,
        int lastPromptedVersionCode
    ) {
        return permissionSupported
            && !permissionGranted
            && !activeCall
            && appVersionCode > 0
            && lastPromptedVersionCode != appVersionCode;
    }
}
