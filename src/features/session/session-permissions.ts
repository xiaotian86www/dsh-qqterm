import type { HostPort, SettingsLike } from '../host-port.ts';
import type { Logger } from '../../types.ts';
import { errorMessage } from '../../errors.ts';
import type { SessionRecord } from './types.ts';
import type {
  PermissionPresetEntry,
  PermissionPresetsLike,
  PermissionSettingsView,
  PermissionSwitchOutcome,
  SettingWriteOptions,
} from './types.ts';

interface PendingPermission {
  permission?: string;
}

export interface PermissionContext {
  sessionKey(): string;
  currentRecord(key: string): SessionRecord | undefined;
  findRecord(sessionId: string): SessionRecord | undefined;
  settings(): SettingsLike;
}

const PERMISSION_SETTINGS_NS = 'permission';

export class SessionPermissions {
  constructor(
    private readonly host: Pick<HostPort, 'permissionPresets'>,
    private readonly logger: Logger,
    private readonly pending: PendingPermission,
    private readonly context: PermissionContext,
  ) {}

  private service(): PermissionPresetsLike {
    return this.host.permissionPresets();
  }

  private namesOf(presets: PermissionPresetsLike): readonly string[] {
    return Array.isArray(presets.names) ? presets.names : [];
  }

  names(): readonly string[] {
    return this.namesOf(this.service());
  }

  setForSession(sessionId: string, preset: string): void {
    this.service().set(sessionId, preset);
  }

  private deploymentDefaultNames(presets: PermissionPresetsLike): readonly string[] {
    try {
      const options = presets.catalog?.().defaultOptions;
      if (options) return options.map((option) => option.value);
    } catch (err) {
      this.logger.debug(`permission catalog unavailable: ${errorMessage(err)}`);
    }
    return this.namesOf(presets).filter((name) => name !== 'auto' && name !== 'custom');
  }

  getView(sessionId?: string): PermissionSettingsView {
    const record = sessionId === undefined
      ? this.context.currentRecord(this.context.sessionKey())
      : this.context.findRecord(sessionId);
    const presets = this.service();
    const defaultPreset = this.defaultPreset(presets);
    return {
      hasSession: record !== undefined,
      current: this.currentOf(presets, record, sessionId === undefined) ?? defaultPreset,
      pendingAuto: sessionId === undefined && record === undefined && this.pending.permission === 'auto',
      default: defaultPreset,
    };
  }

  getPreset(sessionId?: string): string | undefined {
    const presets = this.service();
    const record = sessionId === undefined
      ? this.context.currentRecord(this.context.sessionKey())
      : this.context.findRecord(sessionId);
    return this.currentOf(presets, record, sessionId === undefined) ?? this.defaultPreset(presets);
  }

  private currentOf(
    presets: PermissionPresetsLike,
    record: SessionRecord | undefined,
    allowPending = true,
  ): string | undefined {
    if (record) {
      try {
        return presets.current(record.sessionId);
      } catch (err) {
        this.logger.debug(`permission state unavailable: key=${record.sessionKey} ${errorMessage(err)}`);
      }
      return undefined;
    }
    const pending = allowPending ? this.pending.permission : undefined;
    if (pending !== undefined && this.namesOf(presets).includes(pending)) return pending;
    return undefined;
  }

  /** 读坏时按配置里可作默认的预设无副作用回退；回正写回只在 repairUnreadableDefault 做 */
  private defaultPreset(presets: PermissionPresetsLike = this.service()): string | undefined {
    try {
      return presets.defaultPreset;
    } catch (err) {
      this.logger.debug(`default permission preset unreadable: ${errorMessage(err)}`);
      return this.deploymentDefaultNames(presets)[0];
    }
  }

  /** 建新会话前确认部署默认可读，读坏时回正配置，避免拖住新会话 */
  repairUnreadableDefault(): void {
    let presets: PermissionPresetsLike;
    try {
      presets = this.service();
    } catch (err) {
      this.logger.debug(`permission presets unavailable: ${errorMessage(err)}`);
      return;
    }
    try {
      void presets.defaultPreset;
    } catch (err) {
      const fallback = this.deploymentDefaultNames(presets)[0];
      if (!fallback) return;
      this.logger.warn(`default permission preset unreadable, restoring ${fallback}: ${errorMessage(err)}`);
      this.restoreDefault(fallback);
    }
  }

  /** 会话级 auto 与派生的 custom 不能当部署默认 */
  private isDeploymentDefault(presets: PermissionPresetsLike, preset: string): boolean {
    return this.deploymentDefaultNames(presets).includes(preset);
  }

  private restoreDefault(preset: string): void {
    try {
      void this.context
        .settings()
        .update(PERMISSION_SETTINGS_NS, { defaultPreset: preset })
        .catch((err: unknown) => {
          this.logger.warn(`default permission restore failed: preset=${preset} ${errorMessage(err)}`);
        });
    } catch (err) {
      this.logger.warn(`default permission restore failed: preset=${preset} ${errorMessage(err)}`);
    }
  }

  list(): PermissionPresetEntry[] {
    const presets = this.service();
    try {
      return this.namesOf(presets).map((name) => {
        const option = presets.optionOf?.(name);
        return { id: name, name: option?.name, description: option?.description };
      });
    } catch (err) {
      this.logger.warn(`list permission presets failed: ${errorMessage(err)}`);
      return [];
    }
  }

  async set(
    preset: string,
    options: SettingWriteOptions = {},
  ): Promise<PermissionSwitchOutcome> {
    const key = this.context.sessionKey();
    const presets = this.service();
    const names = this.namesOf(presets);
    if (!names.includes(preset)) return { ok: false, reason: 'unknown-preset' };

    const writeDefault = options.writeDefault === true;
    const sessionId = options.sessionId;
    const record = sessionId === undefined
      ? this.context.currentRecord(key)
      : this.context.findRecord(sessionId);
    if (sessionId !== undefined && record === undefined) {
      return { ok: false, reason: 'failed', message: '指定会话未连接' };
    }
    const defaultPreset = this.defaultPreset(presets);
    const current = this.currentOf(presets, record) ?? defaultPreset;
    const currentSame = current === preset;
    const defaultSame = defaultPreset === preset;
    const defaultable = this.isDeploymentDefault(presets, preset);
    const viewOf = (
      currentAfter: string | undefined,
      defaultAfter: string | undefined,
    ): PermissionSettingsView => ({
      hasSession: record !== undefined,
      current: currentAfter,
      pendingAuto: sessionId === undefined && record === undefined && this.pending.permission === 'auto',
      default: defaultAfter,
    });

    if (writeDefault && !defaultable) {
      this.logger.debug(`permission switch refused (not defaultable): key=${key} preset=${preset}`);
      return { ok: false, reason: 'not-defaultable' };
    }

    if (currentSame && (!writeDefault || defaultSame)) {
      this.logger.debug(`permission switch skipped (already current): key=${key} preset=${preset}`);
      return {
        ok: true,
        preset,
        unchanged: true,
        ...(preset === 'auto' ? { sessionOnly: true } : {}),
        ...(writeDefault ? { defaultChanged: false } : {}),
        view: viewOf(current, defaultPreset),
      };
    }

    if (!currentSame) {
      if (!record) {
        this.pending.permission = preset;
      } else {
        try {
          presets.set(record.sessionId, preset);
        } catch (err) {
          const message = errorMessage(err);
          this.logger.warn(`permission switch failed: key=${key} preset=${preset} err=${message}`);
          return { ok: false, reason: 'failed', message };
        }
      }
    }

    let defaultChanged = false;
    let defaultError: string | undefined;
    if (writeDefault && !defaultSame) {
      try {
        await this.context.settings().update(PERMISSION_SETTINGS_NS, { defaultPreset: preset });
        defaultChanged = true;
      } catch (err) {
        defaultError = errorMessage(err);
        this.logger.warn(`default permission switch failed: key=${key} preset=${preset} err=${defaultError}`);
      }
    }

    this.logger.info(`permission switched: key=${key} preset=${preset}`);
    return {
      ok: true,
      preset,
      ...(currentSame ? { unchanged: true } : {}),
      ...(defaultChanged ? { defaultChanged: true } : {}),
      ...(defaultError !== undefined ? { defaultError } : {}),
      ...(preset === 'auto' ? { sessionOnly: true } : {}),
      view: viewOf(currentSame ? current : preset, writeDefault && defaultChanged ? preset : defaultPreset),
    };
  }
}
