package com.cadenceaofficial.cadux;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "CaduxNative")
public class CaduxNativePlugin extends Plugin {

    @PluginMethod
    public void setSystemTheme(PluginCall call) {
        boolean isLight = "light".equals(call.getString("theme", "dark"));
        getBridge().executeOnMainThread(() -> {
            if (getActivity() instanceof MainActivity mainActivity) {
                mainActivity.applySystemTheme(isLight);
            }
            call.resolve();
        });
    }
}
