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
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.11", "1.10") > 0);
        assertTrue(CaduxUpdaterPlugin.compareVersions("v1.8", "V0.9") > 0);
        assertEquals(0, CaduxUpdaterPlugin.compareVersions("v1.0", "1.0"));
        assertEquals(0, CaduxUpdaterPlugin.compareVersions("V0.5", "v0.5"));
        assertTrue(CaduxUpdaterPlugin.compareVersions("V0.3", "V0.5") < 0);
    }

    @Test
    public void validatesTrustedGitHubReleaseUrlsForBrowserLaunch() {
        assertTrue(CaduxUpdaterPlugin.isAllowedReleasePageUrl("https://github.com/CadenceaOfficial/cadux/releases/latest"));
        assertTrue(CaduxUpdaterPlugin.isAllowedReleasePageUrl("https://github.com/CadenceaOfficial/cadux/releases/tag/v1.11"));
        assertTrue(CaduxUpdaterPlugin.isAllowedReleasePageUrl("https://github.com/CadenceaOfficial/cadux/releases/download/v1.11/Cadux-v1.11.apk"));
        assertFalse(CaduxUpdaterPlugin.isAllowedReleasePageUrl("http://github.com/CadenceaOfficial/cadux/releases/tag/v1.11"));
        assertFalse(CaduxUpdaterPlugin.isAllowedReleasePageUrl("https://github.com/other/repo/releases/latest"));
        assertFalse(CaduxUpdaterPlugin.isAllowedReleasePageUrl("https://evil.example.com/Cadux.apk"));

        assertEquals(
            "https://github.com/CadenceaOfficial/cadux/releases/latest",
            CaduxUpdaterPlugin.resolveReleaseBrowserUrl("")
        );
        assertEquals(
            "https://github.com/CadenceaOfficial/cadux/releases/tag/v1.11",
            CaduxUpdaterPlugin.resolveReleaseBrowserUrl("https://github.com/CadenceaOfficial/cadux/releases/tag/v1.11")
        );
        assertEquals("", CaduxUpdaterPlugin.resolveReleaseBrowserUrl("https://evil.example.com/Cadux.apk"));
    }

    @Test
    public void validatesGitHubMetadataHostsOnly() {
        assertTrue(CaduxUpdaterPlugin.isAllowedMetadataUrl("https://api.github.com/repos/CadenceaOfficial/cadux/releases/latest"));
        assertTrue(CaduxUpdaterPlugin.isAllowedMetadataUrl("https://github.com/CadenceaOfficial/cadux/releases/latest"));
        assertFalse(CaduxUpdaterPlugin.isAllowedMetadataUrl("http://api.github.com/repos/CadenceaOfficial/cadux/releases/latest"));
        assertFalse(CaduxUpdaterPlugin.isAllowedMetadataUrl("https://evil.example.com/latest"));
    }

    @Test
    public void fetchesLiveGitHubReleaseJsonWithoutAlreadyConnectedError() throws Exception {
        String body = CaduxUpdaterPlugin.fetchText("https://api.github.com/repos/CadenceaOfficial/cadux/releases/latest");
        assertTrue(body.contains("\"tag_name\""));
        assertTrue(body.contains("Cadux-"));
    }
}
