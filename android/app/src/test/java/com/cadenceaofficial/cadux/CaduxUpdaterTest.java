package com.cadenceaofficial.cadux;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CaduxUpdaterTest {

    @Test
    public void comparesSemanticVersionsCorrectly() {
        assertTrue(CaduxUpdaterPlugin.compareVersions("V0.4", "V0.3") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("V0.10", "V0.9") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.0", "V0.9") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.0", "V0.10") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.4", "1.3") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.8", "1.7") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.10", "1.9") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.8", "V0.9") > 0);
        assertEquals(0, CaduxUpdaterPlugin.compareVersions("v1.0", "1.0"));
        assertEquals(0, CaduxUpdaterPlugin.compareVersions("V0.5", "v0.5"));
        assertTrue(CaduxUpdaterPlugin.compareVersions("V0.3", "V0.5") < 0);
    }

    @Test
    public void validatesTrustedGitHubReleaseUrls() {
        assertTrue(CaduxUpdaterPlugin.isAllowedDownloadUrl("https://api.github.com/repos/CadenceaOfficial/cadux/releases/latest"));
        assertTrue(CaduxUpdaterPlugin.isAllowedDownloadUrl("https://github.com/CadenceaOfficial/cadux/releases/download/V0.5/Cadux-V0.5.apk"));
        assertTrue(CaduxUpdaterPlugin.isAllowedDownloadUrl("https://objects.githubusercontent.com/github-production-release-asset-2e65be/example.apk"));
        assertFalse(CaduxUpdaterPlugin.isAllowedDownloadUrl("http://github.com/CadenceaOfficial/cadux/releases/download/V0.5/Cadux-V0.5.apk"));
        assertFalse(CaduxUpdaterPlugin.isAllowedDownloadUrl("https://evil.example.com/Cadux.apk"));
    }

    @Test
    public void fetchesLiveGitHubReleaseJsonWithoutAlreadyConnectedError() throws Exception {
        String body = CaduxUpdaterPlugin.fetchText("https://api.github.com/repos/CadenceaOfficial/cadux/releases/latest");
        assertTrue(body.contains("\"tag_name\""));
        assertTrue(body.contains("Cadux-"));
    }
}
