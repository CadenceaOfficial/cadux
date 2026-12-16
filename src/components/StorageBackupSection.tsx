import { useEffect, useMemo, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { useTheme } from "../context/ThemeContext";
import { Icon } from "./Icon";
import { isAndroidNative, syncAndroidBackupSchedule } from "../native/android";
import { generateBackupRecoveryKey } from "../backup/backupCrypto";
import {
  loadBackupCheckpoint,
  loadBackupScheduleConfig,
  loadLocalBackupStatus,
  saveBackupScheduleConfig,
  saveLocalBackupStatus,
  type LocalBackupStatusSnapshot,
} from "../backup/archiveStore";
import {
  deleteDriveBackupSnapshot,
  listDriveBackupsForUser,
  restoreChatBackup,
  runChatBackup,
} from "../backup/backupEngine";
import {
  computeNextBackupMs,
  detectDeviceTimezone,
  formatBackupTimestamp,
  formatStorageBytes,
} from "../backup/backupScheduler";
import type {
  BackupFrequency,
  BackupHistoryEntry,
  BackupProgressState,
  BackupScheduleConfig,
  DriveConnectionState,
} from "../backup/backupTypes";
import {
  connectGoogleDriveAccount,
  disconnectGoogleDriveAccount,
  getDriveConnectionState,
  getInitialDriveConnectionState,
  saveDriveQuotaSnapshot,
} from "../backup/googleDriveAuth";
import { createDriveTransportForUser } from "../backup/googleDriveClient";

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, "0");
}

export function StorageBackupSection() {
  const { user } = useAuth();
  const { theme } = useTheme();
  const uid = user?.uid ?? "";

  const [driveState, setDriveState] = useState<DriveConnectionState>(() => getInitialDriveConnectionState(uid));
  const [schedule, setSchedule] = useState<BackupScheduleConfig>(() => loadBackupScheduleConfig(uid));
  const [localStatus, setLocalStatus] = useState<LocalBackupStatusSnapshot>(() => loadLocalBackupStatus(uid));
  const [hasCheckpoint, setHasCheckpoint] = useState<boolean>(() => Boolean(loadBackupCheckpoint(uid)));
  const [passphrase, setPassphrase] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [restoreTargetId, setRestoreTargetId] = useState<string>("");
  const [busyAction, setBusyAction] = useState<"" | "connect" | "backup" | "restore" | "refresh" | "delete">("");
  const [progress, setProgress] = useState<BackupProgressState | null>(null);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");

  const deviceTimezone = detectDeviceTimezone();
  const effectiveSchedule = useMemo<BackupScheduleConfig>(
    () => ({ ...schedule, timezone: deviceTimezone }),
    [schedule, deviceTimezone],
  );
  const nextScheduledMs = useMemo(
    () => computeNextBackupMs(effectiveSchedule),
    [effectiveSchedule],
  );

  useEffect(() => {
    if (!uid) return;
    setSchedule(loadBackupScheduleConfig(uid));
    setLocalStatus(loadLocalBackupStatus(uid));
    setHasCheckpoint(Boolean(loadBackupCheckpoint(uid)));

    let cancelled = false;
    void getDriveConnectionState(uid).then(async (state) => {
      if (cancelled) return;
      setDriveState(state);
      if (state.connected && !state.needsReauth) {
        try {
          const transport = await createDriveTransportForUser(uid);
          const about = await transport.getAboutInfo().catch(() => null);
          if (!cancelled && about?.quota) {
            saveDriveQuotaSnapshot(uid, about.quota);
            setDriveState((prev) => ({ ...prev, storageQuota: about.quota }));
          }
          const idx = await listDriveBackupsForUser(uid, transport).catch(() => null);
          if (!cancelled && idx) {
            setLocalStatus(loadLocalBackupStatus(uid));
            if (idx.backups[0]?.backupId) {
              setRestoreTargetId((prev) => prev || idx.backups[0].backupId);
            }
          }
        } catch {
          // Non-fatal initial refresh.
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  function updateSchedule(patch: Partial<BackupScheduleConfig>) {
    if (!uid) return;
    const next: BackupScheduleConfig = {
      ...schedule,
      ...patch,
      timezone: detectDeviceTimezone(),
    };
    setSchedule(next);
    saveBackupScheduleConfig(uid, next);
    const nextMs = computeNextBackupMs(next);
    void syncAndroidBackupSchedule({
      ...next,
      nextRunAtMs: nextMs,
      caduxUid: uid,
    });
  }

  async function handleConnectDrive() {
    if (!uid) return;
    setBusyAction("connect");
    setError("");
    setFeedback("");
    try {
      const next = await connectGoogleDriveAccount(uid, {
        emailHint: user?.email ?? null,
        theme,
      });
      setDriveState(next);
      const transport = await createDriveTransportForUser(uid);
      const [about, index] = await Promise.all([
        transport.getAboutInfo().catch(() => null),
        listDriveBackupsForUser(uid, transport).catch(() => null),
      ]);
      if (about?.quota) {
        saveDriveQuotaSnapshot(uid, about.quota);
        setDriveState((prev) => ({ ...prev, storageQuota: about.quota }));
      }
      if (index?.backups[0]?.backupId) {
        setRestoreTargetId(index.backups[0].backupId);
      }
      setLocalStatus(loadLocalBackupStatus(uid));
      setFeedback(`Connected Google Drive as ${next.accountEmail ?? "Google account"}.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not connect Google Drive.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleDisconnectDrive() {
    if (!uid) return;
    setError("");
    setFeedback("");
    const next = await disconnectGoogleDriveAccount(uid);
    setDriveState(next);
    if (schedule.autoArchiveEnabled || schedule.enabled) {
      updateSchedule({ enabled: false, autoArchiveEnabled: false });
    }
    setFeedback("Disconnected Google Drive account from Cadux backup.");
  }

  async function handleBackupNow(incrementalOnly = false) {
    if (!uid) return;
    setBusyAction("backup");
    setError("");
    setFeedback("");
    setProgress({ phase: "scanning", percent: 3, detail: "Preparing text backup…", processedItems: 0, totalItems: 0 });
    try {
      const result = await runChatBackup({
        uid,
        passphrase: passphrase.trim(),
        incrementalOnly,
        autoArchiveEnabled: false,
        onProgress: setProgress,
      });
      setHasCheckpoint(Boolean(loadBackupCheckpoint(uid)));
      setLocalStatus(loadLocalBackupStatus(uid));
      setRestoreTargetId(result.entry.backupId);
      const refreshedState = await getDriveConnectionState(uid);
      setDriveState(refreshedState);
      const kindLabel = result.entry.incremental ? "Incremental backup" : "Text backup";
      setFeedback(
        `${kindLabel} ${result.entry.dateFolder} verified (${result.entry.messageCount} messages saved; Firebase history kept intact).`,
      );
    } catch (caught) {
      setHasCheckpoint(Boolean(loadBackupCheckpoint(uid)));
      setLocalStatus(loadLocalBackupStatus(uid));
      setDriveState(await getDriveConnectionState(uid));
      setError(caught instanceof Error ? caught.message : "Google Drive backup failed.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleRestore(targetBackupId?: string) {
    if (!uid) return;
    const chosenId = targetBackupId || restoreTargetId || localStatus.history[0]?.backupId;
    if (!chosenId) {
      setError("Select or create a backup first before restoring.");
      return;
    }
    setBusyAction("restore");
    setError("");
    setFeedback("");
    setProgress({ phase: "restoring", percent: 10, detail: "Downloading backup from Google Drive…", processedItems: 0, totalItems: 0 });
    try {
      const summary = await restoreChatBackup({
        uid,
        backupId: chosenId,
        passphrase: passphrase.trim(),
        onProgress: setProgress,
      });
      setFeedback(
        `Restored ${summary.messagesLoaded} messages locally into Cadux across ${summary.conversationsRestored} conversations (${summary.newMessagesAdded} new, ${summary.duplicatesSkipped} already present). Shared Firebase threads were not modified.`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not restore backup from Google Drive.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleDeleteSnapshot(entry: BackupHistoryEntry) {
    if (!uid) return;
    if (!window.confirm(`Delete Google Drive backup "${entry.fileName}" (${entry.dateFolder})? Active Firebase messages are not deleted.`)) {
      return;
    }
    setBusyAction("delete");
    setError("");
    try {
      const nextHistory = await deleteDriveBackupSnapshot(uid, entry.backupId);
      setLocalStatus(loadLocalBackupStatus(uid));
      if (restoreTargetId === entry.backupId) {
        setRestoreTargetId(nextHistory[0]?.backupId ?? "");
      }
      setFeedback(`Deleted backup ${entry.dateFolder} from Google Drive.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not delete backup from Google Drive.");
    } finally {
      setBusyAction("");
    }
  }

  function handleGenerateKey() {
    const generated = generateBackupRecoveryKey();
    setPassphrase(generated);
    setShowKey(true);
    if (uid) {
      const current = loadLocalBackupStatus(uid);
      saveLocalBackupStatus(uid, { ...current, hasEncryptionPassphraseConfigured: true });
      setLocalStatus(loadLocalBackupStatus(uid));
    }
    setFeedback("Generated a 256-bit backup recovery key. Save it safely before backing up.");
  }

  const quota = driveState.storageQuota;
  const quotaPct = quota?.limitBytes && quota.usageBytes !== null
    ? Math.min(100, Math.round((quota.usageBytes / quota.limitBytes) * 100))
    : null;
  const timeValue = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;

  return (
    <section className="settings-card storage-backup-section" aria-labelledby="storage-backup-heading">
      <div className="storage-backup-header">
        <div>
          <h2 id="storage-backup-heading">Storage &amp; Backup</h2>
          <p>
            Back up your accessible text chat history, timestamps, and sender identities to your own Google Drive
            folder (<code>CADUX Backups/</code>) with optional AES-256-GCM encryption. Media upload backup is deferred until Cloud Storage is enabled.
          </p>
        </div>
      </div>

      {/* 1. Google Drive Connection */}
      <div className="backup-subpanel">
        <div className="backup-subpanel-head">
          <strong>Google Drive Account</strong>
          <span className={`backup-pill${driveState.connected && !driveState.needsReauth ? " is-ok" : driveState.needsReauth ? " is-warn" : ""}`}>
            {driveState.connected
              ? driveState.needsReauth
                ? "Reconnect required"
                : driveState.mode === "emulator-sandbox"
                  ? "Connected · Emulator Sandbox"
                  : "Connected"
              : "Not connected"}
          </span>
        </div>

        <p className="small-note">
          {driveState.connected
            ? `Connected Google account: ${driveState.accountEmail ?? "Authorized Drive account"} (drive.file scope only — separate from Cadux sign-in).`
            : driveState.mode === "unconfigured"
              ? "Configure VITE_GOOGLE_DRIVE_CLIENT_ID (Web) / VITE_GOOGLE_DRIVE_ANDROID_CLIENT_ID (Android) to authorize user Google Drive backups (drive.file scope only)."
              : "No Google Drive account connected yet. Each Cadux user backs up solely to their own personal Drive."}
        </p>

        {driveState.connected && quota && (
          <div className="backup-quota-box">
            <div className="backup-quota-meta">
              <span>Drive Storage</span>
              <span>
                {quota.limitBytes !== null
                  ? `${formatStorageBytes(quota.usageBytes)} used of ${formatStorageBytes(quota.limitBytes)}`
                  : `Used ${formatStorageBytes(quota.usageBytes)} (quota limit unavailable)`}
              </span>
            </div>
            {quotaPct !== null && (
              <div className="android-update-progress-track" aria-hidden="true">
                <div className="android-update-progress-fill" style={{ width: `${quotaPct}%` }} />
              </div>
            )}
          </div>
        )}

        <div className="account-error-actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => void handleConnectDrive()}
            disabled={busyAction !== "" || (!driveState.connected && driveState.mode === "unconfigured")}
          >
            {busyAction === "connect"
              ? "Connecting…"
              : driveState.needsReauth
                ? "Reconnect Google Account"
                : driveState.connected
                  ? "Switch Google Account"
                  : "Connect Google Account"}
          </button>
          {driveState.connected && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void handleDisconnectDrive()}
              disabled={busyAction !== ""}
            >
              Disconnect Google Account
            </button>
          )}
        </div>
      </div>

      {/* 2. Encryption Passphrase / Recovery Key */}
      <div className="backup-subpanel">
        <div className="backup-subpanel-head">
          <strong>Backup Encryption (AES-256-GCM)</strong>
          <span className="small-note">{passphrase.trim().length >= 8 ? "Ready to encrypt" : "Optional key"}</span>
        </div>
        <p className="small-note">
          Enter a passphrase (8+ characters) or generate a recovery key to encrypt backup manifests before upload.
          <strong> Warning:</strong> Cadux never stores this key on any server — if you lose it, encrypted backups cannot be recovered.
        </p>
        <div className="backup-key-row">
          <input
            type={showKey ? "text" : "password"}
            className="text-input"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            placeholder="Backup passphrase or recovery key (min 8 chars)"
            aria-label="Backup encryption passphrase"
            autoComplete="new-password"
          />
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setShowKey((prev) => !prev)}
          >
            {showKey ? "Hide" : "Show"}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={handleGenerateKey}
          >
            Generate key
          </button>
        </div>
      </div>

      {/* 3. Backup Controls & Schedule */}
      <div className="backup-subpanel">
        <div className="backup-status-grid">
          <div>
            <span className="backup-stat-label">Last Successful Backup</span>
            <strong className="backup-stat-value">{formatBackupTimestamp(localStatus.lastSuccessfulBackupMs, deviceTimezone)}</strong>
          </div>
          <div>
            <span className="backup-stat-label">Next Scheduled Backup</span>
            <strong className="backup-stat-value">
              {schedule.enabled && nextScheduledMs
                ? `${formatBackupTimestamp(nextScheduledMs, deviceTimezone)} (${deviceTimezone})`
                : "Off"}
            </strong>
          </div>
          <div>
            <span className="backup-stat-label">Backup Status</span>
            <strong className="backup-stat-value">
              {busyAction === "backup"
                ? (progress?.detail || "Backing up…")
                : hasCheckpoint
                  ? "Interrupted upload ready to resume"
                  : localStatus.lastBackupStatus === "verified"
                    ? "Verified & up to date"
                    : localStatus.lastBackupStatus === "failed"
                      ? `Failed: ${localStatus.lastBackupError || "Check connection"}`
                      : "Ready"}
            </strong>
          </div>
        </div>

        {progress && (busyAction === "backup" || busyAction === "restore") && (
          <div className="android-update-progress" role="status">
            <div className="android-update-progress-track">
              <div className="android-update-progress-fill" style={{ width: `${progress.percent}%` }} />
            </div>
            <span className="small-note">{progress.detail} ({progress.percent}%)</span>
          </div>
        )}

        <div className="details-row">
          <span className="details-row-label"><Icon name="lock" />Automatic Backup</span>
          <button
            type="button"
            role="switch"
            aria-checked={schedule.enabled}
            aria-label="Enable automatic backups"
            className={`cadux-switch${schedule.enabled ? " is-on" : ""}`}
            onClick={() => updateSchedule({ enabled: !schedule.enabled })}
          />
        </div>

        {schedule.enabled && (
          <div className="backup-schedule-controls" role="group" aria-label="Automatic backup schedule">
            <div className="backup-field">
              <label htmlFor="backup-frequency">Frequency</label>
              <select
                id="backup-frequency"
                className="text-input"
                value={schedule.frequency}
                onChange={(event) => updateSchedule({ frequency: event.target.value as BackupFrequency })}
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>

            {schedule.frequency === "weekly" && (
              <div className="backup-field">
                <label htmlFor="backup-weekday">Day of week</label>
                <select
                  id="backup-weekday"
                  className="text-input"
                  value={schedule.weekday}
                  onChange={(event) => updateSchedule({ weekday: Number(event.target.value) })}
                >
                  {WEEKDAY_NAMES.map((dayName, idx) => (
                    <option key={dayName} value={idx}>{dayName}</option>
                  ))}
                </select>
              </div>
            )}

            {schedule.frequency === "yearly" && (
              <div className="backup-field">
                <label htmlFor="backup-month">Month</label>
                <select
                  id="backup-month"
                  className="text-input"
                  value={schedule.month}
                  onChange={(event) => updateSchedule({ month: Number(event.target.value) })}
                >
                  {MONTH_NAMES.map((monthName, idx) => (
                    <option key={monthName} value={idx + 1}>{monthName}</option>
                  ))}
                </select>
              </div>
            )}

            {(schedule.frequency === "monthly" || schedule.frequency === "yearly") && (
              <div className="backup-field">
                <label htmlFor="backup-dom">Day of month</label>
                <select
                  id="backup-dom"
                  className="text-input"
                  value={schedule.dayOfMonth}
                  onChange={(event) => updateSchedule({ dayOfMonth: Number(event.target.value) })}
                >
                  {Array.from({ length: 31 }, (_, i) => i + 1).map((dayNum) => (
                    <option key={dayNum} value={dayNum}>{dayNum}</option>
                  ))}
                </select>
              </div>
            )}

            <div className="backup-field">
              <label htmlFor="backup-time">Time ({deviceTimezone})</label>
              <input
                id="backup-time"
                type="time"
                className="text-input"
                value={timeValue}
                onChange={(event) => {
                  const [hh, mm] = event.target.value.split(":").map(Number);
                  if (Number.isFinite(hh) && Number.isFinite(mm)) {
                    updateSchedule({ hour: hh, minute: mm });
                  }
                }}
              />
            </div>

            <p className="small-note backup-schedule-note">
              {isAndroidNative()
                ? "Scheduled via Android WorkManager across app restarts and timezone changes (note: explicitly Force Stopping Cadux pauses background jobs until reopened)."
                : "Web browsers cannot run background timers when closed. Scheduled web backups require reopening Cadux while signed in because no paid backend scheduler is configured."}
            </p>
          </div>
        )}

        <p className="inline-notice" role="note">
          Shared Firebase messages are never deleted by backups, and Restore Backup saves recovered history locally into Cadux without reinserting into shared Firebase conversations.
        </p>

        <div className="account-error-actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={!driveState.connected || driveState.needsReauth || busyAction !== ""}
            onClick={() => void handleBackupNow(false)}
          >
            {busyAction === "backup" ? "Backing up…" : hasCheckpoint ? "Resume Backup Now" : "Back Up Now"}
          </button>
          {localStatus.lastSuccessfulBackupMs && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={!driveState.connected || driveState.needsReauth || busyAction !== ""}
              onClick={() => void handleBackupNow(true)}
            >
              Back Up New Only
            </button>
          )}
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={!driveState.connected || driveState.needsReauth || busyAction !== "" || localStatus.history.length === 0}
            onClick={() => void handleRestore()}
          >
            {busyAction === "restore" ? "Restoring…" : "Restore Backup"}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setManageOpen((prev) => !prev)}
          >
            {manageOpen ? "Hide Backups" : `Manage Backups (${localStatus.history.length})`}
          </button>
        </div>
      </div>

      {manageOpen && (
        <div className="backup-manage-list" role="region" aria-label="Manage Google Drive backups">
          {localStatus.history.length === 0 ? (
            <p className="small-note">No verified Google Drive backups recorded yet.</p>
          ) : (
            localStatus.history.map((item) => (
              <div key={item.backupId} className="backup-history-row">
                <div className="backup-history-meta">
                  <strong>
                    {item.dateFolder} · {item.messageCount} messages · {item.incremental ? "Incremental" : "Full"}
                  </strong>
                  <span>
                    {formatBackupTimestamp(item.createdAtMs, deviceTimezone)} · {formatStorageBytes(item.sizeBytes)} ·{" "}
                    {item.encrypted ? "AES-256-GCM" : "Verified JSON"}
                  </span>
                </div>
                <div className="backup-history-actions">
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={busyAction !== "" || !driveState.connected || driveState.needsReauth}
                    onClick={() => void handleRestore(item.backupId)}
                  >
                    Restore
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={busyAction !== "" || !driveState.connected || driveState.needsReauth}
                    onClick={() => void handleDeleteSnapshot(item)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {feedback && <p className="success-message" role="status">{feedback}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}
