/**
 * 插件管理与热重载的对外契约（功能层声明，插件层实现）
 */
export type PluginAction = 'install' | 'update' | 'enable' | 'disable';

/** 这一轮的结论；undefined 表示还在跑（只有 startedAt 与 notify） */
export type PluginOpPhase = 'done' | 'failed';

/** 结果通知：唯一绑定用户是固定目标，这里只标记「需要补发结果」 */
export type PluginOpNotice = true;

export interface PluginOpState {
  startedAt: number;
  phase?: PluginOpPhase;
  action: PluginAction;
  /** install 的 spec 或 update 的包名：既用于展示，也用于重试按钮 */
  target: string;
  /** 宿主认定的包名（install 完成后才知道；展示优先用它） */
  name?: string;
  notify?: PluginOpNotice;
  /** 装上的版本 */
  version?: string;
  /** 更新前后的版本 */
  from?: string;
  to?: string;
  /** 宿主的 application（applied / restart-required / overridden） */
  application?: string;
  /** 失败原因码（宿主 ManagementError.code 或本模块自造的 pending-builds/timeout） */
  code?: string;
  /** 失败详情（已截断） */
  error?: string;
  /** 被构建脚本策略拦下的包名，需用户显式批准 */
  pendingBuilds?: string[];
  /** 更新失败后是否已装回旧版本 */
  rolledBack?: boolean;
  /** registry 上没有更新的版本 */
  upToDate?: boolean;
}

/** 后台检查出来的可更新版本：包名 → 新版本号 */
export interface PluginUpdateCache {
  checkedAt: number;
  versions: Record<string, string>;
}

/** 一次更新检查的结果：手上没有就能回执（手动 /plugins check 用，后台检查忽略返回值） */
export interface PluginUpdateCheck {
  /** 本轮参与检查的包数（registry 安装的第三方插件） */
  checked: number;
  /** 可更新的包 → 新版本；查询失败的包沿用上一轮已知结果 */
  versions: Record<string, string>;
  /** 这一轮没查通的包名 */
  failed: string[];
}

/** `listBundles()` 的一行：只取命令要用到的字段 */
export interface BundleInfoLike {
  name: string;
  official: boolean;
  version?: string;
  installed: boolean;
  enabled: boolean;
  /**
   * 宿主能怎么替换这个包：`registry` 才可由 `listVersions` 查新版本；
   * 本地 tgz / 目录安装不含此字段。宿主 0.2.2-rc.1 起由 `update` 取代 `updatable`。
   */
  update?: 'registry' | 'git';
  removable: boolean;
  source?: string;
  description?: string;
  installTarget?: { spec: string; version: string };
}

/** registry 上的一个版本 */
export interface PluginVersionLike {
  version: string;
  tags: readonly string[];
  prerelease: boolean;
  deprecated?: string;
  bundle: boolean;
  incompatible?: unknown;
}

/** 一次安装 / 更新的请求 */
export interface PluginOpRequest {
  action: PluginAction;
  /** 展示与重试用的原始目标（install 是 spec，update 是包名） */
  target: string;
  /** install 实际提交的 spec（缺省用 target） */
  spec?: string;
  /** update 的目标版本；缺省由 registry 上最新的可用版本决定 */
  version?: string;
  /** 用户显式批准的构建脚本包名 */
  approvedBuilds?: string[];
  notify?: PluginOpNotice;
}

export interface PluginInstaller {
  /** 全部已安装 bundle（含官方；列表渲染只取第三方） */
  list(): Promise<BundleInfoLike[]>;
  find(name: string): Promise<BundleInfoLike | undefined>;
  /** 上一个操作还在跑时返回它的状态（命令据此拒绝新请求，避免覆盖结果） */
  pending(): PluginOpState | undefined;
  /** 写状态并调度一次操作；结论由注入的 notify 补发 */
  run(request: PluginOpRequest): void;
  /** 新 fiber 连上、或下一条命令开始前：补发上一次操作的结果 */
  announce(): Promise<void>;
  /** 上次操作的一句话描述（/status 用） */
  /** 上一轮操作的状态事实（展示文案由功能层渲染） */
  state(): PluginOpState | undefined;
  /** 后台检查的结果（没有检查记录时 undefined）；列表据此标新版本 */
  updates(): PluginUpdateCache | undefined;
  /** 查一遍 registry，把可更新的版本写进缓存；失败按包跳过，不抛错 */
  checkUpdates(): Promise<PluginUpdateCheck>;
}

/** 重载结果的通知：唯一绑定用户是固定目标，这里只标记「需要补发结果」 */
export type ReloadNotice = true;

export type ReloadPhase = 'done' | 'failed';

export interface ReloadState {
  /** 这一轮的结论；undefined 表示还没跑完（只有 startedAt 与 notify） */
  phase?: ReloadPhase;
  /** 这一轮重载的发起时间（毫秒） */
  startedAt: number;
  notify?: ReloadNotice;
  /** 这一轮实际被替换的 entry（空数组 = 没有任何变化）；undefined = 判不出来 */
  replaced?: string[];
  /** `reconcileProfile` 返回值里的重启原因：非空表示部分改动要重启才生效 */
  restartReason?: string;
  /** 失败原因（已截断） */
  error?: string;
}

export interface Reloader {
  /** 当前 profile 是否可用热重载（未启用时为 false，命令据此提示） */
  readonly available: boolean;
  /** 写状态并调度一次重载；结论由注入的 notify 补发 */
  run(notice?: ReloadNotice): void;
  /** 上一轮重载的状态事实（展示文案由功能层渲染） */
  state(): ReloadState | undefined;
  /**
   * 新 fiber 连上、或下一条命令开始前：补发上一次重载留下的结果。
   * 结论还没落盘时交给后台轮询，不阻塞调用方。
   */
  announce(): Promise<void>;
}
